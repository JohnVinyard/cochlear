/**
 * <sprs-view>: an experimental viewer for cochlea codec (`.sprs`) documents
 * that draws their nested structure. A vanilla custom element, with no
 * framework, in the style of https://github.com/JohnVinyard/web-components;
 * `yarn build-sprs-view` bundles it (with the decoder's AudioWorklet) into
 * one script that other pages can load (see codec/web-component/README.md).
 *
 * Two modes:
 *   treemap   each pattern is a box spanning its time, with its children
 *             packed inside it, so nesting reads as boxes within boxes
 *   graph     a layered graph: the focused node at the top, each level of
 *             patterns a row below it, leaves (events) toward the bottom,
 *             edges from each node to its children
 *
 * In both, x is time. Click a pattern to focus on it: the view zooms to its
 * span and shows one more level beneath it (`max-depth` counts from the
 * focused node; patterns past it are drawn collapsed). The breadcrumb, or
 * Escape, goes back up. Click a pattern's ▶, or any leaf, to play it in
 * context. Hovering a node that's defined once (in `defs`) outlines every
 * other place it plays. Scroll sideways along longer pieces; zoom with the
 * toolbar or ctrl/⌘ + wheel.
 *
 * Attributes:
 *   src                URL of a document to load
 *   mode               treemap (default) or graph
 *   max-depth          levels shown below the focused node (default 2)
 *   height             the most the view grows to, in px (default 420)
 *   pixels-per-second  the least horizontal scale (default 24): longer pieces scroll
 *   wasm-src           the decoder (default: beside the bundle, or /codec/cochlea_codec.wasm in the app)
 *   base-url           for relative URIs in the document (default: `src`, else the page)
 *
 * Properties:
 *   document   a document (object or JSON string), instead of `src`
 *   mode, maxDepth   reflect their attributes
 *   marked     instance paths of nodes to outline (e.g. the results of a search), or null
 *   focusPath  the focused node's instance path (e.g. /root/events/1/node); null for the root
 *
 * Methods:
 *   play(path?, fromSeconds?, untilSeconds?)   one node in context, or everything from a time
 *   stop()
 *
 * Events:
 *   sprs-loaded          detail: { description, modules }
 *   sprs-error           detail: { path, message }
 *   sprs-focus-changed   detail: { path }
 *   sprs-played          detail: { path, fromSeconds }
 *   sprs-depth-changed   detail: { maxDepth }   (from the toolbar)
 *   sprs-mode-changed    detail: { mode }       (from the toolbar)
 */
import { CodecFailure, CodecRuntime, type ModuleInfo, type OpenDocument, type Playback } from '../codec/runtime';
import { categoricalColor, eventStrategy, RAMP_CSS, rampColor, type EventContext } from './codec-event-styles';
import { cssColor, THEME_CHANGE } from './cssColor';
import {
    ancestry,
    buildTree,
    GRAPH,
    graphLayout,
    leavesOf,
    TREEMAP,
    treemapLayout,
    type Box,
    type Layout,
    type TreeNode,
} from './sprs-view-layout';

export type SprsViewMode = 'treemap' | 'graph';

const RULER = 20;
const PAD_X = 10;
const PAD_Y = 8;
const MIN_HEIGHT = 140;
const DEFAULT_HEIGHT = 420;
const DEFAULT_PPS = 24;
const MAX_PPS = 40000;
const ANIMATION_MS = 280;
const MAX_LEGEND_GROUPS = 12;
const NEUTRAL = '#8f8778';
const FONT = '11px Archivo, system-ui, -apple-system, sans-serif';

const escape = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const seconds = (s: number) => (s < 60 ? `${s.toFixed(2)}s` : `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`);

/** RFC 6901 */
const resolvePointer = (doc: unknown, pointer: string): unknown =>
    pointer
        .split('/')
        .slice(1)
        .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce<unknown>((v, key) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined), doc);

/** `#/defs/four-kicks` -> `four-kicks` */
const refName = (ref: string) => ref.replace(/^#\/defs\//, '');

const nameOf = (n: TreeNode) => n.layout.label ?? (n.layout.reference ? refName(n.layout.reference) : n.layout.type);

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** A step for ruler ticks at least `minPx` apart */
const tickStep = (pps: number, minPx = 80): number => {
    for (const s of [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]) {
        if (s * pps >= minPx) return s;
    }
    return 1200;
};

type LegendEntry =
    | { kind: 'type'; type: string; color: string }
    | { kind: 'ramp'; type: string; from: string; to: string }
    | { kind: 'groups'; type: string; noun?: string; groups: { label: string; color: string }[] };

/** Where things are on the canvas */
interface View {
    /** The document time at the left edge (after PAD_X) */
    t0: number;
    /** Pixels per second */
    pps: number;
}

interface Palette {
    fg: string;
    muted: string;
    accent: string;
    panel: string;
    border: string;
    danger: string;
}

const STYLE = `
:host { display: block; font: inherit; color: inherit; }
[hidden] { display: none !important; }
.toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
button { font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid var(--fg, #d0d4db); border-radius: var(--radius, 6px);
         background: var(--panel, #f6f7f9); color: inherit; padding: 4px 12px; }
button:focus-visible { outline: var(--focus-ring, 2px solid currentColor); outline-offset: 2px; }
button:hover:not(:disabled) { border-color: var(--accent, #3b6fe0); }
button:disabled { opacity: 0.5; cursor: default; }
.group { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; }
.group .label { color: var(--muted, #6b7280); }
.group button { padding: 0 8px; line-height: 20px; }
.segmented { display: inline-flex; }
.segmented button { border-radius: 0; margin-left: -1px; }
.segmented button:first-child { border-radius: var(--radius, 6px) 0 0 var(--radius, 6px); margin-left: 0; }
.segmented button:last-child { border-radius: 0 var(--radius, 6px) var(--radius, 6px) 0; }
.segmented button.on { background: var(--accent, #3b6fe0); border-color: var(--accent, #3b6fe0); color: var(--on-accent, #fff); }
.value { min-width: 2.2em; text-align: center; font-variant-numeric: tabular-nums; }
.status { color: var(--muted, #6b7280); font-size: 12px; }
.error { color: var(--danger, #d13b3b); white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px;
         border: 1px solid currentColor; border-radius: var(--radius, 6px); padding: 8px; margin: 8px 0; }
.crumbs { display: flex; flex-wrap: wrap; gap: 2px; align-items: center; font-size: 13px; margin-bottom: 4px; min-height: 22px; }
.crumbs .crumb { border: none; background: none; padding: 1px 4px; color: var(--accent, #3b6fe0); }
.crumbs .crumb:hover { text-decoration: underline; }
.crumbs .crumb.current { color: inherit; font-weight: 600; cursor: default; text-decoration: none; }
.crumbs .sep { color: var(--muted, #6b7280); }
.crumbs .span { color: var(--muted, #6b7280); font-size: 12px; margin-left: 6px; font-variant-numeric: tabular-nums; }
.viewport { position: relative; border: 1px solid var(--border, #d0d4db); border-radius: var(--radius, 6px); overflow: hidden;
            background: var(--bg, transparent); outline: none; }
.viewport:focus-visible { border-color: var(--accent, #3b6fe0); }
canvas { position: absolute; left: 0; top: 0; pointer-events: none; }
.scroller { position: absolute; inset: 0; overflow: auto; }
.spacer { width: 1px; height: 1px; }
.info { display: flex; gap: 8px; align-items: center; font-size: 12px; min-height: 24px; margin-top: 4px; flex-wrap: wrap; }
.info .type { font-weight: 600; }
.info .ref { color: var(--muted, #6b7280); border: 1px solid var(--border, #d0d4db); border-radius: var(--radius, 4px); padding: 0 4px; }
.info .muted, .hint { color: var(--muted, #6b7280); }
.info button { padding: 0 8px; line-height: 18px; font-size: 12px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; vertical-align: -1px; margin-right: 3px; }
.legend { display: flex; gap: 4px 10px; flex-wrap: wrap; align-items: center; font-size: 12px; margin-top: 4px; }
.legend:empty { display: none; }
.legend .type { font-weight: 600; }
.legend .more { color: var(--muted, #6b7280); }
.ramp { display: inline-block; width: 64px; height: 8px; border-radius: 2px; vertical-align: 0; background: ${RAMP_CSS}; }
`;

export class SprsView extends HTMLElement {
    private _marked: ReadonlySet<string> | null = null;
    private markedInside = new Set<string>();

    static get observedAttributes() {
        return ['src', 'mode', 'max-depth', 'height', 'pixels-per-second', 'wasm-src', 'base-url'];
    }

    private _document: unknown = null;
    private parsed: unknown = null;
    private open: OpenDocument | null = null;
    private modules: ModuleInfo[] = [];
    private error: string | null = null;
    private status = '';
    private loadToken = 0;

    private root: TreeNode | null = null;
    private byPath = new Map<string, TreeNode>();
    private focusNode: TreeNode | null = null;
    private layout: Layout = { boxes: [], height: 0 };

    /** Each leaf's color, from its type's strategy */
    private colorOf = new Map<string, string>();
    /** Each definition's color: every use of a pattern looks alike */
    private sourceColor = new Map<string, string>();
    private legend: LegendEntry[] = [];
    private leafCache = new Map<string, TreeNode[]>();

    private pps = DEFAULT_PPS;
    /** Until the user zooms, the view fits the focused node to the width (and refits on resize) */
    private fitted = true;
    private animation: { from: View; to: View; started: number; done: () => void } | null = null;
    private hovered: Box | null = null;
    /** What the info bar describes: the last node hovered */
    private current: TreeNode | null = null;
    private hoverPlay = false;

    private playback: Playback | null = null;
    private playingPath: string | null = null;
    private stopAt: number | null = null;

    private frame: number | null = null;
    private palette: Palette | null = null;
    private resizeObserver = new ResizeObserver(() => this.onResize());
    private colorScheme = window.matchMedia?.('(prefers-color-scheme: dark)');

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this.shadowRoot!.innerHTML = `<style>${STYLE}</style>
            <div class="toolbar">
                <button data-action="play-focus" title="Play what's in view">▶ Play</button>
                <span class="segmented" role="group" aria-label="View">
                    <button data-action="mode" data-mode="treemap" title="Nested boxes">Treemap</button>
                    <button data-action="mode" data-mode="graph" title="A layered graph, roots at the top">Graph</button>
                </span>
                <span class="group" title="Levels shown below the focused node">
                    <span class="label">Depth</span>
                    <button data-action="depth-down">−</button><span class="value depth"></span><button data-action="depth-up">+</button>
                </span>
                <span class="group">
                    <span class="label">Zoom</span>
                    <button data-action="zoom-out" title="Zoom out">−</button>
                    <button data-action="zoom-fit" title="Fit the focused node to the width">Fit</button>
                    <button data-action="zoom-in" title="Zoom in (or ctrl/⌘ + wheel)">+</button>
                </span>
                <span class="status"></span>
            </div>
            <div class="error" hidden></div>
            <nav class="crumbs" aria-label="Focus"></nav>
            <div class="viewport" tabindex="0" hidden>
                <canvas></canvas>
                <div class="scroller"><div class="spacer"></div></div>
            </div>
            <div class="info"></div>
            <div class="legend"></div>`;
        const root = this.shadowRoot!;
        root.addEventListener('click', (e) => this.onClick(e as MouseEvent));
        const scroller = this.scroller;
        scroller.addEventListener('scroll', () => this.draw());
        scroller.addEventListener('pointermove', (e) => this.onPointerMove(e));
        scroller.addEventListener('pointerleave', () => this.setHovered(null, false));
        scroller.addEventListener('click', (e) => this.onCanvasClick(e));
        scroller.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
        root.querySelector('.viewport')!.addEventListener('keydown', (e) => this.onKey(e as KeyboardEvent));
    }

    // -- lifecycle & attributes ------------------------------------------------------

    private onThemeChange = () => {
        this.palette = null;
        this.draw();
    };

    connectedCallback() {
        window.addEventListener(THEME_CHANGE, this.onThemeChange);
        this.colorScheme?.addEventListener?.('change', this.onThemeChange);
        this.resizeObserver.observe(this);
        this.palette = null;
        if (this.getAttribute('src') && this._document === null && !this.open) this.load();
        this.renderAll();
    }

    disconnectedCallback() {
        window.removeEventListener(THEME_CHANGE, this.onThemeChange);
        this.colorScheme?.removeEventListener?.('change', this.onThemeChange);
        this.resizeObserver.disconnect();
        this.stop();
    }

    attributeChangedCallback(name: string, old: string | null, value: string | null) {
        if (old === value) return;
        if (name === 'src') {
            if (value && this.isConnected) {
                this._document = null;
                this.load();
            }
        } else if (name === 'mode' || name === 'max-depth') {
            this.relayout();
            this.renderToolbar();
        } else if (name === 'pixels-per-second') {
            if (this.fitted) this.fit(false);
        } else if (name === 'height') {
            this.draw();
        }
    }

    get mode(): SprsViewMode {
        return this.getAttribute('mode') === 'graph' ? 'graph' : 'treemap';
    }

    set mode(m: SprsViewMode) {
        this.setAttribute('mode', m);
    }

    get maxDepth(): number {
        const n = Number(this.getAttribute('max-depth') ?? 2);
        return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2;
    }

    set maxDepth(n: number) {
        this.setAttribute('max-depth', String(Math.max(0, Math.floor(n))));
    }

    get document(): unknown {
        return this._document;
    }

    set document(doc: unknown) {
        this._document = doc;
        this.load();
    }

    get marked(): string[] | null {
        return this._marked && [...this._marked];
    }

    set marked(paths: Iterable<string> | null) {
        this._marked = paths && new Set(paths);
        // a collapsed pattern stands for what's in it, so it's outlined too
        this.markedInside.clear();
        for (const path of this._marked ?? []) {
            for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) this.markedInside.add(path.slice(0, i));
        }
        this.draw();
    }

    get focusPath(): string | null {
        return this.focusNode?.path ?? null;
    }

    set focusPath(path: string | null) {
        const node = path ? this.byPath.get(path) : this.root;
        if (node) this.focusOn(node, false);
    }

    private get minPps(): number {
        const n = Number(this.getAttribute('pixels-per-second'));
        return Number.isFinite(n) && n > 0 ? n : DEFAULT_PPS;
    }

    private get maxHeight(): number {
        const n = Number(this.getAttribute('height'));
        return Number.isFinite(n) && n > 0 ? n : DEFAULT_HEIGHT;
    }

    private get scroller(): HTMLElement {
        return this.shadowRoot!.querySelector<HTMLElement>('.scroller')!;
    }

    private get runtime() {
        return CodecRuntime.shared(this.getAttribute('wasm-src') ?? undefined);
    }

    // -- loading ------------------------------------------------------------------------

    private async load() {
        const token = ++this.loadToken;
        this.stop();
        this.error = null;
        this.open = null;
        this.root = null;
        this.focusNode = null;
        this.current = null;
        this.hovered = null;
        this.layout = { boxes: [], height: 0 };
        this.setStatus('Loading…');
        this.renderAll();
        try {
            let doc = this._document;
            const src = this.getAttribute('src');
            if (doc === null && src) {
                const resp = await fetch(src);
                if (!resp.ok) throw new Error(`${src}: HTTP ${resp.status}`);
                doc = await resp.text();
            }
            if (doc === null) return this.setStatus('');
            this.parsed = typeof doc === 'string' ? JSON.parse(doc) : doc;
            const baseUrl = this.getAttribute('base-url') ?? (src ? new URL(src, location.href).href : location.href);
            const open = await this.runtime.open(this.parsed, {
                baseUrl,
                onProgress: (loaded, total) => {
                    if (token === this.loadToken && total) this.setStatus(`Loading audio: ${loaded} of ${total}…`);
                },
            });
            if (token !== this.loadToken) return;
            this.open = open;
            this.modules = open.modules;
            const { root, byPath } = buildTree(open.description.nodes);
            this.root = root;
            this.byPath = byPath;
            this.leafCache.clear();
            this.styleNodes();
            this.focusNode = root;
            this.current = root;
            const d = open.description;
            this.setStatus(`${seconds(d.duration_seconds)} · ${d.nodes.length} nodes · ${this.modules.map((m) => `${m.type}@${m.version}`).join(', ')}`);
            this.renderAll();
            this.relayout();
            this.fit(false);
            this.dispatchEvent(new CustomEvent('sprs-loaded', { detail: { description: d, modules: open.modules } }));
        } catch (e) {
            if (token !== this.loadToken) return;
            const error = e instanceof CodecFailure ? e.error : { path: '', message: (e as Error).message };
            this.error = error.path ? `${error.path}\n${error.message}` : error.message;
            this.setStatus('');
            this.renderAll();
            this.dispatchEvent(new CustomEvent('sprs-error', { detail: error }));
        }
    }

    /** Leaves by their type's strategy (as <codec-viewer> does); patterns by their definition */
    private styleNodes() {
        this.colorOf.clear();
        this.sourceColor.clear();
        this.legend = [];
        const all = [...this.byPath.values()];
        let hue = 0;
        for (const n of all) {
            if (!n.children.length || !n.layout.source.startsWith('/defs/') || this.sourceColor.has(n.layout.source)) continue;
            this.sourceColor.set(n.layout.source, `hsl(${Math.round((hue++ * 137.508 + 200) % 360)} 38% 52%)`);
        }
        const resolve = (value: unknown): unknown => {
            for (let i = 0; i < 16; i++) {
                const ref = (value as { $ref?: unknown } | null)?.$ref;
                if (typeof ref !== 'string' || !ref.startsWith('#')) return value;
                value = resolvePointer(this.parsed, ref.slice(1));
            }
            return value;
        };
        const byType = new Map<string, TreeNode[]>();
        for (const n of all) {
            if (n.children.length) continue;
            const list = byType.get(n.layout.type);
            if (list) list.push(n);
            else byType.set(n.layout.type, [n]);
        }
        let colors = 0;
        const typeColor = (type: string) => (type === 'sequencer' ? NEUTRAL : categoricalColor(colors++));
        for (const [type, nodes] of byType) {
            const strategy = eventStrategy(type);
            const context = (n: TreeNode): EventContext => ({
                node: n.layout,
                json: (resolvePointer(this.parsed, n.layout.source) ?? {}) as Record<string, unknown>,
                resolve,
            });
            if (strategy?.kind === 'categorical') {
                const groups = new Map<string, { label: string; color: string }>();
                const fallback = typeColor(type);
                for (const n of nodes) {
                    const ctx = context(n);
                    const key = strategy.key(ctx);
                    if (key === null) {
                        this.colorOf.set(n.path, fallback);
                        continue;
                    }
                    let group = groups.get(key);
                    if (!group) groups.set(key, (group = { label: strategy.describe?.(key, ctx) ?? key, color: categoricalColor(colors++) }));
                    this.colorOf.set(n.path, group.color);
                }
                this.legend.push({ kind: 'groups', type, noun: strategy.noun, groups: [...groups.values()] });
            } else if (strategy?.kind === 'continuous') {
                const log = strategy.scale === 'log';
                const values = nodes.map((n) => strategy.value(context(n)));
                const scaled = values.map((v) => (v === null ? null : log ? Math.log(Math.max(v, 1e-12)) : v));
                let [lo, hi] = [Infinity, -Infinity];
                for (const v of scaled) if (v !== null) [lo, hi] = [Math.min(lo, v), Math.max(hi, v)];
                const fallback = typeColor(type);
                nodes.forEach((n, i) => {
                    const v = scaled[i];
                    this.colorOf.set(n.path, v === null || v === undefined ? fallback : rampColor(hi > lo ? (v - lo) / (hi - lo) : 0.5));
                });
                const raw = values.filter((v): v is number => v !== null);
                const [min, max] = raw.reduce(([a, b], v) => [Math.min(a, v), Math.max(b, v)], [Infinity, -Infinity]);
                this.legend.push({ kind: 'ramp', type, from: raw.length ? strategy.format(min) : '', to: raw.length ? strategy.format(max) : '' });
            } else {
                const color = typeColor(type);
                for (const n of nodes) this.colorOf.set(n.path, color);
                this.legend.push({ kind: 'type', type, color });
            }
        }
    }

    private colorFor(n: TreeNode): string {
        if (!n.children.length) return this.colorOf.get(n.path) ?? NEUTRAL;
        return this.sourceColor.get(n.layout.source) ?? NEUTRAL;
    }

    private leaves(n: TreeNode): TreeNode[] {
        let list = this.leafCache.get(n.path);
        if (!list) this.leafCache.set(n.path, (list = leavesOf(n)));
        return list;
    }

    private relayout() {
        const focus = this.focusNode;
        this.layout = !focus ? { boxes: [], height: 0 } : this.mode === 'graph' ? graphLayout(focus, this.maxDepth) : treemapLayout(focus, this.maxDepth);
        this.hovered = null;
        this.sizeSpacer();
        this.draw();
    }

    // -- the view -------------------------------------------------------------------------

    private get viewportWidth(): number {
        return this.scroller.clientWidth || this.clientWidth || 600;
    }

    private get span(): number {
        const f = this.focusNode;
        return f ? Math.max(f.end - f.start, 1e-3) : 1;
    }

    private fitPps(): number {
        return Math.max((this.viewportWidth - 2 * PAD_X) / this.span, 1e-6);
    }

    /** The view the scroller shows (or the animation, while there is one) */
    private view(now = performance.now()): View {
        const a = this.animation;
        if (a) {
            const t = easeInOut(Math.min((now - a.started) / ANIMATION_MS, 1));
            const pps = Math.exp(Math.log(a.from.pps) + (Math.log(a.to.pps) - Math.log(a.from.pps)) * t);
            // move the edges, so a zoom looks like one
            const left = a.from.t0 + (a.to.t0 - a.from.t0) * t;
            return { t0: left, pps };
        }
        const start = this.focusNode?.start ?? 0;
        return { t0: start + this.scroller.scrollLeft / this.pps, pps: this.pps };
    }

    private sizeSpacer() {
        const spacer = this.shadowRoot!.querySelector<HTMLElement>('.spacer')!;
        spacer.style.width = `${Math.ceil(this.span * this.pps + 2 * PAD_X)}px`;
        spacer.style.height = `${Math.ceil(RULER + 2 * PAD_Y + this.layout.height)}px`;
        const viewport = this.shadowRoot!.querySelector<HTMLElement>('.viewport')!;
        const wanted = RULER + 2 * PAD_Y + this.layout.height + 16;
        viewport.style.height = `${Math.round(Math.max(MIN_HEIGHT, Math.min(this.maxHeight, wanted)))}px`;
    }

    /** Sets the scale and scrolls so document time `at` is `x` px from the left */
    private setScale(pps: number, at: number, x: number) {
        const lo = Math.min(this.fitPps(), this.minPps);
        this.pps = Math.min(Math.max(pps, lo), MAX_PPS);
        this.sizeSpacer();
        const start = this.focusNode?.start ?? 0;
        this.scroller.scrollLeft = (at - start) * this.pps + PAD_X - x;
        this.renderToolbar();
        this.draw();
    }

    /** Fits the focused node to the width (or the least scale, which scrolls) */
    private fit(animate = true) {
        this.fitted = true;
        const target = Math.max(this.fitPps(), this.minPps);
        const start = this.focusNode?.start ?? 0;
        if (animate) this.animateFrom(this.view(), { t0: start, pps: target });
        else this.setScale(target, start, PAD_X);
    }

    private zoomBy(factor: number, fraction = 0.5) {
        const v = this.view();
        const x = fraction * this.viewportWidth;
        const at = v.t0 + (x - PAD_X) / v.pps;
        this.fitted = false;
        this.setScale(this.pps * factor, at, x);
    }

    private onResize() {
        this.palette = null;
        if (this.fitted && this.open && !this.animation) this.fit(false);
        else this.draw();
    }

    /** Focuses on a node: the view zooms to its span, and shows `max-depth` levels under it */
    private focusOn(node: TreeNode, animate = true) {
        if (node === this.focusNode) return;
        const from = this.view();
        this.focusNode = node;
        this.relayout();
        const pps = Math.max(this.fitPps(), this.minPps);
        this.fitted = true;
        if (animate) {
            // from where the old view was, in document time, so it reads as a zoom
            this.animateFrom(from, { t0: node.start, pps });
        } else {
            this.setScale(pps, node.start, PAD_X);
        }
        this.renderCrumbs();
        this.dispatchEvent(new CustomEvent('sprs-focus-changed', { detail: { path: node.path } }));
    }

    private animateFrom(from: View, to: View) {
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const finish = () => {
            this.animation = null;
            this.setScale(to.pps, to.t0, PAD_X);
        };
        if (reduce || !this.isConnected) return finish();
        this.animation = { from, to, started: performance.now(), done: finish };
        this.schedule();
    }

    // -- playback ---------------------------------------------------------------------------

    /** Plays one node in context, or everything from `fromSeconds` (until `untilSeconds`, if given) */
    async play(path?: string, fromSeconds = 0, untilSeconds?: number) {
        if (!this.open) return;
        this.stop();
        try {
            const playback = await this.open.play({ path: path ?? '', fromSeconds });
            this.playback = playback;
            this.playingPath = path ?? null;
            this.stopAt = untilSeconds ?? null;
            this.renderToolbar();
            this.renderInfo();
            this.schedule();
            this.dispatchEvent(new CustomEvent('sprs-played', { detail: { path: path ?? null, fromSeconds } }));
            playback.ended
                .catch((e) => {
                    this.error = e instanceof CodecFailure ? e.message : String(e);
                    this.renderAll();
                })
                .finally(() => {
                    if (this.playback === playback) this.stop();
                });
        } catch (e) {
            this.error = (e as Error).message;
            this.renderAll();
        }
    }

    stop() {
        const p = this.playback;
        this.playback = null;
        this.playingPath = null;
        this.stopAt = null;
        p?.stop();
        this.renderToolbar();
        this.renderInfo();
        this.draw();
    }

    /** Plays a node: the whole document for the root (from the start) */
    private playNode(n: TreeNode) {
        if (this.playingPath === n.path || (n === this.root && this.playback && this.playingPath === null)) return this.stop();
        return n === this.root ? this.play() : this.play(n.path);
    }

    // -- input ----------------------------------------------------------------------------------

    private onClick(e: MouseEvent) {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
        if (!el) return;
        const node = el.dataset.path ? this.byPath.get(el.dataset.path) : undefined;
        switch (el.dataset.action) {
            case 'play-focus':
                if (this.playback) return this.stop();
                return this.focusNode && this.playNode(this.focusNode);
            case 'mode':
                if (el.dataset.mode && el.dataset.mode !== this.mode) {
                    this.mode = el.dataset.mode as SprsViewMode;
                    this.dispatchEvent(new CustomEvent('sprs-mode-changed', { detail: { mode: this.mode } }));
                }
                return;
            case 'depth-down':
            case 'depth-up':
                this.maxDepth = Math.max(0, this.maxDepth + (el.dataset.action === 'depth-up' ? 1 : -1));
                this.dispatchEvent(new CustomEvent('sprs-depth-changed', { detail: { maxDepth: this.maxDepth } }));
                return;
            case 'zoom-in':
                return this.zoomBy(2);
            case 'zoom-out':
                return this.zoomBy(0.5);
            case 'zoom-fit':
                return this.fit();
            case 'focus':
                return node && this.focusOn(node);
            case 'play':
                return node && this.playNode(node);
        }
    }

    /** Pointer position in canvas pixels */
    private pointer(e: MouseEvent): { x: number; y: number } {
        const rect = this.scroller.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    private onPointerMove(e: PointerEvent) {
        if (this.animation) return;
        const { x, y } = this.pointer(e);
        const hit = this.hitTest(x, y);
        this.setHovered(hit?.box ?? null, hit?.play ?? false);
    }

    private setHovered(box: Box | null, play: boolean) {
        if (box === this.hovered && play === this.hoverPlay) return;
        this.hovered = box;
        this.hoverPlay = play;
        this.scroller.style.cursor = box ? 'pointer' : '';
        if (box && box.node !== this.current) {
            this.current = box.node;
            this.renderInfo();
        }
        this.draw();
    }

    private onCanvasClick(e: MouseEvent) {
        if (this.animation) return;
        const { x, y } = this.pointer(e);
        const hit = this.hitTest(x, y);
        if (!hit) return;
        const { box, play } = hit;
        // a leaf plays; a pattern focuses (the one already focused, or its ▶, plays)
        if (play || box.kind === 'leaf' || box.node === this.focusNode) return this.playNode(box.node);
        this.focusOn(box.node);
    }

    private onWheel(e: WheelEvent) {
        if (!this.open || !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const { x } = this.pointer(e);
        const delta = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY;
        this.zoomBy(Math.exp(-delta * 0.003), x / this.viewportWidth);
    }

    private onKey(e: KeyboardEvent) {
        const focus = this.focusNode;
        if (e.key === 'Escape' && focus?.parent) {
            e.preventDefault();
            this.focusOn(focus.parent);
        } else if (e.key === ' ' && focus) {
            e.preventDefault();
            if (this.playback) this.stop();
            else this.playNode(this.current ?? focus);
        }
    }

    // -- geometry ----------------------------------------------------------------------------------

    /** A box's rectangle on the canvas */
    private rect(box: Box, v: View, scrollTop: number): { x0: number; x1: number; y0: number; y1: number } {
        const n = box.node;
        let x0 = PAD_X + (n.start - v.t0) * v.pps;
        let x1 = PAD_X + (n.end - v.t0) * v.pps;
        const y0 = RULER + PAD_Y + box.y - scrollTop;
        if (this.mode === 'treemap') {
            // nested boxes step in, so their edges show
            const inset = Math.min(box.level * 2, (x1 - x0) / 2 - 1);
            if (inset > 0) [x0, x1] = [x0 + inset, x1 - inset];
            if (x1 - x0 < 2) x1 = x0 + 2;
        } else {
            const min = box.kind === 'leaf' ? 6 : 10;
            if (x1 - x0 < min) {
                const mid = box.kind === 'leaf' ? x0 + min / 2 : (x0 + x1) / 2;
                [x0, x1] = [mid - min / 2, mid + min / 2];
            }
        }
        return { x0, x1, y0, y1: y0 + box.h };
    }

    /** Where a pattern's ▶ is, if it's wide enough to have one */
    private playZone(box: Box, r: { x0: number; x1: number; y0: number; y1: number }) {
        if (box.kind === 'leaf' || r.x1 - r.x0 < 34) return null;
        const h = this.mode === 'treemap' ? TREEMAP.header : r.y1 - r.y0;
        const x0 = Math.max(r.x0, 0);
        if (x0 + 34 > r.x1) return null;
        return { x0, x1: x0 + 16, y0: r.y0, y1: r.y0 + h };
    }

    private hitTest(x: number, y: number): { box: Box; play: boolean } | null {
        if (y < RULER) return null;
        const v = this.view();
        const top = this.scroller.scrollTop;
        const slop = this.mode === 'graph' ? 3 : 0;
        const boxes = this.layout.boxes;
        // children are after their parents: the last hit is the innermost
        for (let i = boxes.length - 1; i >= 0; i--) {
            const box = boxes[i]!;
            const r = this.rect(box, v, top);
            if (x < r.x0 - slop || x > r.x1 + slop || y < r.y0 - slop || y > r.y1 + slop) continue;
            const zone = this.playZone(box, r);
            return { box, play: !!zone && x >= zone.x0 && x <= zone.x1 && y >= zone.y0 && y <= zone.y1 };
        }
        return null;
    }

    // -- drawing -------------------------------------------------------------------------------------

    private schedule() {
        if (this.frame === null) this.frame = requestAnimationFrame(() => this.tick());
    }

    private tick() {
        this.frame = null;
        const now = performance.now();
        if (this.animation && now - this.animation.started >= ANIMATION_MS) this.animation.done();
        if (this.playback && this.stopAt !== null && this.playback.position() >= this.stopAt) return this.stop();
        if (this.playback && !this.animation) this.follow(this.playback.position());
        this.draw(now);
        if (this.animation || this.playback) this.schedule();
    }

    /** Turns the page when the playhead leaves the view */
    private follow(position: number) {
        const v = this.view();
        const visible = (this.viewportWidth - 2 * PAD_X) / v.pps;
        const f = this.focusNode;
        if (!f || position < f.start || position > f.end) return;
        if (position < v.t0 || position > v.t0 + visible) {
            this.scroller.scrollLeft = (position - f.start) * this.pps - visible * 0.1 * this.pps;
        }
    }

    private get colors(): Palette {
        return (this.palette ??= {
            fg: cssColor(this, '--fg', '#1b1d21'),
            muted: cssColor(this, '--muted', '#6b7280'),
            accent: cssColor(this, '--accent', '#3b6fe0'),
            panel: cssColor(this, '--panel', '#f6f7f9'),
            border: cssColor(this, '--border', '#d0d4db'),
            danger: cssColor(this, '--danger', '#d13b3b'),
        });
    }

    private draw(now = performance.now()) {
        const canvas = this.shadowRoot!.querySelector('canvas')!;
        if (!this.open || !this.focusNode) return;
        const scroller = this.scroller;
        const width = scroller.clientWidth || this.viewportWidth;
        const height = scroller.clientHeight || MIN_HEIGHT;
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        }
        const g = canvas.getContext('2d')!;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, width, height);
        g.font = FONT;
        g.textBaseline = 'middle';
        const v = this.view(now);
        const top = scroller.scrollTop;
        const position = this.playback?.position() ?? null;

        // what's related to the hovered node: everywhere its definition plays
        const hovered = this.hovered?.node ?? null;
        const shared = hovered?.layout.source.startsWith('/defs/') ? hovered.layout.source : null;

        const visible = (r: { x0: number; x1: number; y0: number; y1: number }) =>
            r.x1 >= 0 && r.x0 <= width && r.y1 >= RULER && r.y0 <= height;

        if (this.mode === 'graph') this.drawEdges(g, v, top, width, height);
        for (const box of this.layout.boxes) {
            const r = this.rect(box, v, top);
            if (!visible(r)) continue;
            const n = box.node;
            const color = this.colorFor(n);
            const playing =
                this.playingPath !== null && (n.path === this.playingPath || (box.kind === 'collapsed' && this.playingPath.startsWith(`${n.path}/`)));
            const sounding = position !== null && box.kind === 'leaf' && position >= n.start && position < n.end && this.isPlayingUnder(n);
            if (box.kind === 'leaf') this.drawLeaf(g, box, r, color, sounding);
            else this.drawPattern(g, box, r, color, v);
            const marked = this._marked?.has(n.path) || (box.kind === 'collapsed' && this.markedInside.has(n.path));
            if (marked) {
                g.save();
                g.strokeStyle = this.colors.accent;
                g.lineWidth = 3;
                this.roundRect(g, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0, this.mode === 'graph' ? (r.y1 - r.y0) / 2 : 3);
                g.stroke();
                g.restore();
            }
            const outline =
                box === this.hovered ? 2 : playing ? 2 : shared && n !== hovered && n.layout.source === shared ? 1.5 : 0;
            if (outline) {
                g.save();
                g.strokeStyle = playing && box !== this.hovered ? this.colors.danger : this.colors.accent;
                g.lineWidth = outline;
                if (box !== this.hovered && !playing) g.setLineDash([4, 3]);
                this.roundRect(g, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0, this.mode === 'graph' ? (r.y1 - r.y0) / 2 : 3);
                g.stroke();
                g.restore();
            }
        }
        if (position !== null) {
            const x = PAD_X + (position - v.t0) * v.pps;
            g.fillStyle = this.colors.danger;
            g.fillRect(x - 0.75, RULER, 1.5, height - RULER);
        }
        this.drawRuler(g, v, width);
    }

    /** Whether a leaf is part of what's playing */
    private isPlayingUnder(n: TreeNode): boolean {
        const p = this.playingPath;
        return p === null || n.path === p || n.path.startsWith(`${p}/`);
    }

    private roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
        g.beginPath();
        const radius = Math.max(0, Math.min(r, w / 2, h / 2));
        if (g.roundRect) g.roundRect(x, y, w, h, radius);
        else g.rect(x, y, w, h);
    }

    /** Text that fits in `max` px, with an ellipsis if it's cut */
    private fitText(g: CanvasRenderingContext2D, text: string, max: number): string {
        if (max < 14) return '';
        if (g.measureText(text).width <= max) return text;
        let lo = 0;
        let hi = text.length;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (g.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid;
            else hi = mid - 1;
        }
        return lo > 0 ? `${text.slice(0, lo)}…` : '';
    }

    private drawLeaf(g: CanvasRenderingContext2D, box: Box, r: { x0: number; x1: number; y0: number; y1: number }, color: string, sounding: boolean) {
        const w = r.x1 - r.x0;
        const h = r.y1 - r.y0;
        g.globalAlpha = sounding ? 1 : this.playback ? 0.55 : 0.85;
        g.fillStyle = color;
        this.roundRect(g, r.x0, r.y0, w, h, this.mode === 'graph' ? h / 2 : 2);
        g.fill();
        g.globalAlpha = 1;
        if (sounding) {
            g.strokeStyle = this.colors.fg;
            g.lineWidth = 1.5;
            g.stroke();
        }
        // only a name worth reading: an unlabelled event would just repeat its type
        const name = box.node.layout.label ?? (box.node.layout.reference ? refName(box.node.layout.reference) : null);
        const left = Math.max(r.x0, 0);
        if (this.mode === 'treemap' && name && r.x1 - left > 40) {
            const text = this.fitText(g, name, r.x1 - left - 8);
            if (text) {
                g.fillStyle = '#fff';
                g.fillText(text, left + 4, r.y0 + h / 2 + 0.5);
            }
        }
    }

    private drawPattern(
        g: CanvasRenderingContext2D,
        box: Box,
        r: { x0: number; x1: number; y0: number; y1: number },
        color: string,
        v: View
    ) {
        const c = this.colors;
        const w = r.x1 - r.x0;
        const h = r.y1 - r.y0;
        const n = box.node;
        const graph = this.mode === 'graph';
        const radius = graph ? h / 2 : 3;
        if (graph && box.kind === 'collapsed') {
            // a stack: there's more beneath
            g.globalAlpha = 0.5;
            g.strokeStyle = color;
            g.lineWidth = 1;
            this.roundRect(g, r.x0 + 3, r.y0 + 3, w, h, radius);
            g.stroke();
        }
        g.globalAlpha = graph ? 0.28 : box.kind === 'collapsed' ? 0.18 : 0.1;
        g.fillStyle = color;
        this.roundRect(g, r.x0, r.y0, w, h, radius);
        g.fill();
        g.globalAlpha = 0.85;
        g.strokeStyle = color;
        g.lineWidth = 1;
        g.stroke();
        g.globalAlpha = 1;

        const textY = graph ? r.y0 + h / 2 + 0.5 : r.y0 + TREEMAP.header / 2 + 0.5;
        // keep the header in view as the box scrolls past
        let x = Math.max(r.x0, 0) + 5;
        const right = r.x1 - 4;
        const zone = this.playZone(box, r);
        if (zone) {
            const playing = this.playingPath === n.path || (n === this.root && this.playback && this.playingPath === null);
            g.fillStyle = this.hovered === box && this.hoverPlay ? c.accent : c.muted;
            g.fillText(playing ? '■' : '▶', zone.x0 + 4, textY);
            x = zone.x1 + 2;
        }
        const count = box.kind === 'collapsed' ? ` +${n.leafCount}` : '';
        const text = this.fitText(g, `${nameOf(n)}${count}`, right - x);
        if (text) {
            g.fillStyle = c.fg;
            g.fillText(text, x, textY);
        }

        if (!graph && box.kind === 'collapsed') {
            // one tick per leaf, so what's folded away still shows its rhythm
            const y = r.y0 + TREEMAP.header;
            const width = this.scroller.clientWidth;
            for (const leaf of this.leaves(n)) {
                const lx = PAD_X + (leaf.start - v.t0) * v.pps;
                if (lx > width || lx > r.x1) break;
                const lw = Math.max(1.5, (leaf.end - leaf.start) * v.pps);
                if (lx + lw < Math.max(0, r.x0)) continue;
                g.globalAlpha = 0.8;
                g.fillStyle = this.colorOf.get(leaf.path) ?? NEUTRAL;
                g.fillRect(Math.max(lx, r.x0 + 1), y, Math.min(lw, r.x1 - 1 - Math.max(lx, r.x0 + 1)), TREEMAP.preview);
            }
            g.globalAlpha = 1;
        }
    }

    private drawEdges(g: CanvasRenderingContext2D, v: View, top: number, width: number, height: number) {
        const c = this.colors;
        const hovered = this.hovered;
        g.lineWidth = 1;
        for (const box of this.layout.boxes) {
            if (!box.parent) continue;
            const p = this.rect(box.parent, v, top);
            const r = this.rect(box, v, top);
            // from the parent's middle (kept on screen), fanning out to its children
            const x0 = Math.min(Math.max((p.x0 + p.x1) / 2, Math.max(p.x0, 0) + 8), Math.min(p.x1, width) - 8);
            const x1 = (r.x0 + r.x1) / 2;
            if ((x0 < 0 && x1 < 0) || (x0 > width && x1 > width) || r.y0 < RULER || p.y1 > height) continue;
            const related = hovered && (box === hovered || box.parent === hovered);
            g.strokeStyle = related ? c.accent : c.muted;
            g.globalAlpha = related ? 0.9 : 0.3;
            const mid = (p.y1 + r.y0) / 2;
            g.beginPath();
            g.moveTo(x0, p.y1);
            g.bezierCurveTo(x0, mid, x1, mid, x1, r.y0);
            g.stroke();
        }
        g.globalAlpha = 1;
    }

    private drawRuler(g: CanvasRenderingContext2D, v: View, width: number) {
        const c = this.colors;
        g.fillStyle = c.panel;
        g.fillRect(0, 0, width, RULER);
        g.fillStyle = c.border;
        g.fillRect(0, RULER - 1, width, 1);
        const step = tickStep(v.pps);
        const first = Math.floor(v.t0 / step) * step;
        g.fillStyle = c.muted;
        g.textBaseline = 'middle';
        for (let t = first; ; t += step) {
            const x = PAD_X + (t - v.t0) * v.pps;
            if (x > width) break;
            if (x < 0) continue;
            g.fillRect(x, RULER - 6, 1, 5);
            g.fillText(step < 0.01 ? `${(t * 1000).toFixed(0)}ms` : seconds(t), x + 3, RULER / 2 - 1);
        }
    }

    // -- HTML ----------------------------------------------------------------------------------------

    private setStatus(s: string) {
        this.status = s;
        const el = this.shadowRoot!.querySelector('.status');
        if (el) el.textContent = s;
    }

    private renderAll() {
        const root = this.shadowRoot!;
        const error = root.querySelector<HTMLElement>('.error')!;
        error.hidden = !this.error;
        error.textContent = this.error ?? '';
        root.querySelector<HTMLElement>('.viewport')!.hidden = !this.open;
        this.setStatus(this.status);
        this.renderToolbar();
        this.renderCrumbs();
        this.renderInfo();
        this.renderLegend();
        this.draw();
    }

    private renderToolbar() {
        const root = this.shadowRoot!;
        const loaded = !!this.open;
        const play = root.querySelector<HTMLButtonElement>('[data-action="play-focus"]')!;
        play.disabled = !loaded;
        play.textContent = this.playback ? '■ Stop' : '▶ Play';
        root.querySelectorAll<HTMLButtonElement>('[data-action="mode"]').forEach((b) => {
            b.classList.toggle('on', b.dataset.mode === this.mode);
            b.setAttribute('aria-pressed', String(b.dataset.mode === this.mode));
        });
        root.querySelector('.depth')!.textContent = String(this.maxDepth);
        root.querySelector<HTMLButtonElement>('[data-action="depth-down"]')!.disabled = this.maxDepth <= 0;
        for (const a of ['zoom-in', 'zoom-out', 'zoom-fit']) root.querySelector<HTMLButtonElement>(`[data-action="${a}"]`)!.disabled = !loaded;
    }

    private renderCrumbs() {
        const el = this.shadowRoot!.querySelector('.crumbs')!;
        const focus = this.focusNode;
        if (!focus) {
            el.innerHTML = '';
            return;
        }
        const trail = ancestry(focus)
            .map((n) =>
                n === focus
                    ? `<span class="crumb current">${escape(nameOf(n))}</span>`
                    : `<button class="crumb" data-action="focus" data-path="${escape(n.path)}">${escape(nameOf(n))}</button>`
            )
            .join('<span class="sep">›</span>');
        const hint = focus.parent ? ' · Esc to go up' : '';
        el.innerHTML = `${trail}<span class="span">${seconds(focus.start)}–${seconds(focus.end)}${hint}</span>`;
    }

    private renderInfo() {
        const el = this.shadowRoot!.querySelector('.info')!;
        const n = this.current;
        if (!this.open || !n) {
            el.innerHTML = '';
            return;
        }
        const leaf = !n.children.length;
        const playing = this.playingPath === n.path || (n === this.root && this.playback && this.playingPath === null);
        const swatch = `<span class="swatch" style="background:${this.colorFor(n)}"></span>`;
        const ref = n.layout.reference ? `<span class="ref" title="defined at ${escape(n.layout.source)}">↪ ${escape(refName(n.layout.reference))}</span>` : '';
        const label = n.layout.label ? `<span>${escape(n.layout.label)}</span>` : '';
        const counts = leaf ? '' : `<span class="muted">${n.children.length} children · ${n.leafCount} events</span>`;
        const zoom = !leaf && n !== this.focusNode ? `<button data-action="focus" data-path="${escape(n.path)}">Zoom in</button>` : '';
        el.innerHTML = `${swatch}<span class="type">${escape(n.layout.type)}</span>${label}${ref}
            <span class="muted">${seconds(n.start)}–${seconds(n.end)}</span>${counts}
            <button data-action="play" data-path="${escape(n.path)}">${playing ? '■ Stop' : '▶ Play'}</button>${zoom}
            <span class="hint">${leaf ? 'click to play' : 'click to zoom in · ▶ to play'}</span>`;
    }

    private renderLegend() {
        const el = this.shadowRoot!.querySelector('.legend')!;
        if (!this.open) {
            el.innerHTML = '';
            return;
        }
        const swatch = (color: string) => `<span class="swatch" style="background:${color}"></span>`;
        el.innerHTML = this.legend
            .map((entry) => {
                if (entry.kind === 'type') return `<span>${swatch(entry.color)}${escape(entry.type)}</span>`;
                if (entry.kind === 'ramp') {
                    return `<span><span class="type">${escape(entry.type)}</span> ${escape(entry.from)} <span class="ramp"></span> ${escape(entry.to)}</span>`;
                }
                const shown = entry.groups.slice(0, MAX_LEGEND_GROUPS);
                const hidden = entry.groups.length - shown.length;
                return `<span class="type">${escape(entry.type)}</span>${shown
                    .map((g) => `<span>${swatch(g.color)}${escape(g.label)}</span>`)
                    .join('')}${hidden > 0 ? `<span class="more">+${hidden} more ${escape(entry.noun ?? 'groups')}</span>` : ''}`;
            })
            .join('');
    }
}

if (!customElements.get('sprs-view')) customElements.define('sprs-view', SprsView);
