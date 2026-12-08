/**
 * <codec-viewer>: explore and play a cochlea codec document. A vanilla
 * custom element in the style of https://github.com/JohnVinyard/web-components.
 *
 * Attributes:
 *   src         URL of a document to load
 *   max-depth   tree levels expanded initially (default 2); deeper nodes start collapsed
 *   zoom        how many times the timeline is magnified, for each document it loads
 *   timeline-height   the timeline's height in px when it has many lanes (default 160);
 *               lanes grow with it (14px each by default) when there are few
 *               (default 1: the whole document)
 *   wasm-src    the decoder (default /codec/cochlea_codec.wasm)
 *   base-url    for relative URIs in the document (default: `src`, else the page)
 *
 * Properties:
 *   document    a document (object or JSON string), instead of `src`. Setting it resets the view.
 *   maxDepth    reflects `max-depth`
 *   marked      instance paths of nodes to pick out (e.g. the results of a search), or null
 *   selection   the selected span of time, { start_seconds, end_seconds } or null
 *   zoom        how many times the timeline is magnified now (the attribute isn't updated)
 *   visibleRange the span of time the timeline shows, { start_seconds, end_seconds }
 *
 * Methods:
 *   play(path?, fromSeconds?, untilSeconds?), playSelection(), stop()
 *   showRange(startSeconds, endSeconds)   zooms and scrolls the timeline to a span
 *   update(document)   replaces the document but keeps the view (expanded nodes, the
 *                      selection, playback), e.g. for a document that grows as it's recorded
 *
 * Events:
 *   codec-loaded              detail: { description, modules }
 *   codec-error               detail: { path, message }
 *   codec-node-selected       detail: { path }
 *   codec-selection-changed   detail: { selection }  (as the user drags, and when it's set)
 *   codec-view-changed        detail: { start_seconds, end_seconds }  (zoomed or scrolled)
 *
 * The timeline draws every leaf node (sampler, gammatone, ...) at the time it
 * plays; click a bar to find its node, or empty space to play from there.
 * Drag across it to select a span of time (drag an edge of the selection to
 * adjust it); the toolbar plays, clears, or zooms to it. Zoom with the toolbar's
 * −/+ or ctrl/⌘ + wheel, and scroll sideways to move along; while playing,
 * the timeline follows the playhead.
 * Events are colored by their type's strategy (./codec-event-styles.ts: a
 * sampler's by sample, a gammatone's by frequency); click a legend entry to
 * pick out its events.
 * Every node in the tree can be played on its own, in context. Selecting a
 * node that came from a `$ref` highlights everywhere its definition plays.
 */
import { cssColor, THEME_CHANGE } from './cssColor';
import { categoricalColor, eventStrategy, RAMP_CSS, rampColor, type EventContext } from './codec-event-styles';
import {
    CodecFailure,
    CodecRuntime,
    DEFAULT_WASM_URL,
    type NodeLayout,
    type OpenDocument,
    type Playback,
} from '../codec/runtime';

/** [min, max] (without spreading: documents can have a great many events) */
const extent = (values: number[]): [number, number] =>
    values.length ? values.reduce<[number, number]>(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]) : [0, 0];

type LegendEntry =
    | { kind: 'type'; type: string }
    | { kind: 'ramp'; type: string; from: string; to: string }
    | { kind: 'groups'; type: string; noun?: string; groups: { id: string; label: string; color: string; count: number }[] };

/** A span of document time */
export interface Selection {
    start_seconds: number;
    end_seconds: number;
}

const COMMON_KEYS = new Set(['type', 'label', 'meta']);
const CHILDREN_PAGE = 200;
const MAX_LANES = 48;
/** Legend entries per type, before "+N more" */
const MAX_LEGEND_GROUPS = 12;
/** The most the timeline can be zoomed: down to this many seconds across */
const MIN_VISIBLE_SECONDS = 0.01;
const MAX_ZOOM = 16384;
const DEFAULT_TIMELINE_HEIGHT = 160;
const TYPE_COLORS: Record<string, string> = { sequencer: '#8f8778', sampler: '#2a7fae', 'org.cochlea.gammatone': '#e4482a', excite: '#2f8f5e' };
const EXTRA_COLORS = ['#2f8f5e', '#c9930f', '#a04470', '#db7896', '#6562cf'];

const escape = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const colorFor = (type: string): string => {
    if (TYPE_COLORS[type]) return TYPE_COLORS[type];
    let hash = 0;
    for (const c of type) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
    return EXTRA_COLORS[hash % EXTRA_COLORS.length]!;
};

const seconds = (s: number) => (s < 60 ? `${s.toFixed(2)}s` : `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`);

/** RFC 6901 */
const resolvePointer = (doc: unknown, pointer: string): unknown =>
    pointer
        .split('/')
        .slice(1)
        .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce<unknown>((v, key) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined), doc);

/** Orders JSON Pointers by document position (numeric segments numerically) */
const comparePaths = (a: string, b: string): number => {
    const x = a.split('/');
    const y = b.split('/');
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (x[i] === y[i]) continue;
        const [m, n] = [Number(x[i]), Number(y[i])];
        return Number.isNaN(m) || Number.isNaN(n) ? x[i]!.localeCompare(y[i]!) : m - n;
    }
    return x.length - y.length;
};

const describeUri = (uri: string): string => {
    if (uri.startsWith('data:')) {
        const mime = uri.slice(5, uri.indexOf(/[;,]/.exec(uri)?.[0] ?? ',')) || 'data';
        return `data:${mime} · ${(uri.length / 1024).toFixed(1)} KB`;
    }
    try {
        const u = new URL(uri, location.href);
        return decodeURIComponent(u.pathname.split('/').pop() || u.host);
    } catch {
        return uri;
    }
};

/** `#/defs/four-kicks` -> `four-kicks` */
const refName = (ref: string) => ref.replace(/^#\/defs\//, '');

const formatValue = (key: string, v: unknown, depth = 0): string => {
    if (v && typeof v === 'object' && typeof (v as { $ref?: unknown }).$ref === 'string') {
        return `↪ ${refName((v as { $ref: string }).$ref)}`;
    }
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(4)));
    if (typeof v === 'string') return key === 'url' || v.startsWith('data:') ? describeUri(v) : JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.length}]`;
    if (v && typeof v === 'object') {
        if (depth > 0) return '{…}';
        return `{ ${Object.entries(v)
            .map(([k, x]) => `${k}: ${formatValue(k, x, depth + 1)}`)
            .join(', ')} }`;
    }
    return String(v);
};

const STYLE = `
:host { display: block; font: inherit; color: inherit; }
[hidden] { display: none !important; }
.toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
button { font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid var(--fg, #d0d4db); border-radius: var(--radius, 6px);
         background: var(--panel, #f6f7f9); color: inherit; padding: 4px 12px; }
button:focus-visible { outline: var(--focus-ring, 2px solid currentColor); outline-offset: 2px; }
button:hover { border-color: var(--accent, #3b6fe0); }
.status { color: var(--muted, #6b7280); font-size: 13px; }
.error { color: var(--danger, #d13b3b); white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px;
         border: 1px solid currentColor; border-radius: var(--radius, 6px); padding: 8px; margin: 8px 0; }
.timeline { position: relative; border: 1px solid var(--border, #d0d4db); border-radius: var(--radius, 6px); overflow: hidden;
            background: var(--panel, #f6f7f9); margin-bottom: 10px; }
.scroller { overflow-x: auto; overflow-y: hidden; }
canvas { display: block; position: sticky; left: 0; cursor: crosshair; touch-action: pan-x pan-y; }
.spacer { height: 1px; }
.zoom { display: inline-flex; gap: 4px; align-items: center; }
.zoom button { padding: 0 8px; line-height: 20px; }
.zoom .level { font-size: 12px; color: var(--muted, #6b7280); font-variant-numeric: tabular-nums; min-width: 2.5em; }
.ruler { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted, #6b7280); padding: 0 4px; }
.tree { font-size: 13px; }
.row { display: flex; gap: 6px; align-items: baseline; padding: 1px 4px; border-radius: var(--radius, 4px); cursor: default;
       white-space: nowrap; }
.row:hover { background: var(--panel, #f6f7f9); }
.row.marked { background: color-mix(in srgb, var(--accent, #3b6fe0) 22%, transparent); }
.row.selected { outline: 1px solid var(--accent, #3b6fe0); }
.toggle { width: 14px; display: inline-block; text-align: center; cursor: pointer; color: var(--muted, #6b7280); }
.type { font-weight: 600; }
.label { font-style: italic; }
.ref { font-size: 0.85em; color: var(--muted, #6b7280); border: 1px solid var(--border, #d0d4db);
       border-radius: var(--radius, 4px); padding: 0 4px; white-space: nowrap; }
.params { color: var(--muted, #6b7280); overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 1; }
.time { color: var(--muted, #6b7280); font-variant-numeric: tabular-nums; font-size: 12px; }
.play { padding: 0 6px; font-size: 11px; line-height: 16px; }
.children { margin-left: 16px; border-left: 1px solid var(--border, #d0d4db); padding-left: 4px; }
.collapsed { color: var(--muted, #6b7280); cursor: pointer; font-size: 12px; }
.legend { display: flex; gap: 4px 10px; flex-wrap: wrap; align-items: center; font-size: 12px; margin-bottom: 6px; }
.legend:empty { display: none; }
.legend .type { font-weight: 600; }
.legend .group { cursor: pointer; border-radius: var(--radius, 4px); padding: 0 3px; }
.legend .group:hover { background: var(--panel, #f6f7f9); }
.legend .group.on { outline: 1px solid var(--accent, #3b6fe0); }
.legend .more { color: var(--muted, #6b7280); }
.ramp { display: inline-block; width: 64px; height: 8px; border-radius: 2px; vertical-align: 0; background: ${RAMP_CSS}; }
.selection { display: inline-flex; gap: 6px; align-items: center; font-size: 12px; font-variant-numeric: tabular-nums; }
.selection .hint { color: var(--muted, #6b7280); }
button.clear { padding: 0 6px; line-height: 18px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 3px; vertical-align: -1px; }
`;

export class CodecViewer extends HTMLElement {
    static get observedAttributes() {
        return ['src', 'max-depth', 'wasm-src', 'base-url', 'zoom', 'timeline-height'];
    }

    private _document: unknown = null;
    private parsed: unknown = null;
    private open: OpenDocument | null = null;
    private error: string | null = null;
    private status = '';
    private selected: string | null = null;
    private expanded = new Map<string, boolean>();
    private shownChildren = new Map<string, number>();
    private parentOf = new Map<string, string | null>();
    private childrenOf = new Map<string, string[]>();
    private depthOf = new Map<string, number>();
    private lanes: NodeLayout[][] = [];
    private playback: Playback | null = null;
    private playingPath: string | null = null;
    private frame: number | null = null;
    private loadToken = 0;
    private resizeObserver = new ResizeObserver(() => this.drawTimeline());
    private _selection: Selection | null = null;
    /** While dragging on the timeline: the fixed end of the selection */
    private drag: { anchor: number; x0: number; moved: boolean } | null = null;
    /** A drag ends with a click, which mustn't also play or select a node */
    private suppressClick = false;
    /** When playing up to a time (the selection), where to stop */
    private stopAt: number | null = null;
    private _zoom = 1;
    /** The last visible range reported by codec-view-changed */
    private reportedView = '';
    /** Each leaf's color, from its type's strategy */
    private colorOf = new Map<string, string>();
    /** Each leaf's group id, for a categorical strategy */
    private groupOf = new Map<string, string>();
    /** Per leaf type, what the legend shows */
    private legend: LegendEntry[] = [];
    /** A group picked in the legend: only its events stand out */
    private highlight: string | null = null;
    private _marked: ReadonlySet<string> | null = null;
    /** How many marked nodes are somewhere inside each node */
    private markedInside = new Map<string, number>();

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this.shadowRoot!.innerHTML = `<style>${STYLE}</style>
            <div class="toolbar">
                <button data-action="play-all">▶ Play</button>
                <span class="selection">
                    <span class="hint">drag on the timeline to select</span>
                    <span class="range" hidden></span>
                    <button data-action="play-selection" hidden>▶ Play selection</button>
                    <button class="clear" data-action="clear-selection" title="Clear the selection" hidden>✕</button>
                </span>
                <span class="zoom" hidden>
                    <button data-action="zoom-out" title="Zoom out">−</button>
                    <span class="level"></span>
                    <button data-action="zoom-in" title="Zoom in (or ctrl/⌘ + wheel)">+</button>
                    <button data-action="zoom-fit" title="Show the whole document">Fit</button>
                    <button data-action="zoom-selection" title="Zoom to the selection" hidden>Zoom to selection</button>
                </span>
                <span class="status"></span>
            </div>
            <div class="legend"></div>
            <div class="error" hidden></div>
            <div class="timeline" hidden><div class="scroller"><canvas></canvas><div class="spacer"></div></div><div class="ruler"></div></div>
            <div class="tree"></div>`;
        this.shadowRoot!.addEventListener('click', (e) => this.onClick(e as MouseEvent));
        const canvas = this.shadowRoot!.querySelector('canvas')!;
        canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e, canvas));
        canvas.addEventListener('pointermove', (e) => this.onPointerMove(e, canvas));
        canvas.addEventListener('pointerup', (e) => this.onPointerUp(e, canvas));
        canvas.addEventListener('pointercancel', () => (this.drag = null));
        const scroller = this.shadowRoot!.querySelector<HTMLElement>('.scroller')!;
        scroller.addEventListener('scroll', () => this.drawTimeline());
        scroller.addEventListener('wheel', (e) => this.onWheel(e, canvas), { passive: false });
    }

    private onThemeChange = () => this.drawTimeline();

    connectedCallback() {
        window.addEventListener(THEME_CHANGE, this.onThemeChange);
        this.resizeObserver.observe(this);
        if (this.getAttribute('src') && this._document === null) this.load();
    }

    disconnectedCallback() {
        window.removeEventListener(THEME_CHANGE, this.onThemeChange);
        this.resizeObserver.disconnect();
        this.stop();
    }

    attributeChangedCallback(name: string, old: string | null, value: string | null) {
        if (old === value) return;
        if (name === 'timeline-height') {
            this.drawTimeline();
        } else if (name === 'max-depth') {
            this.expanded.clear();
            this.renderTree();
        } else if (name === 'src' && value && this.isConnected) {
            this._document = null;
            this.load();
        } else if (name === 'zoom') {
            const z = Number(value ?? 1);
            if (z !== this._zoom) this.setZoom(Number.isFinite(z) ? z : 1);
        }
    }

    get zoom(): number {
        return this._zoom;
    }

    set zoom(z: number) {
        this.setZoom(z);
    }

    get visibleRange(): Selection {
        const { start, span } = this.view();
        return { start_seconds: start, end_seconds: start + span };
    }

    /** Zooms and scrolls the timeline so it shows [start, end) */
    showRange(startSeconds: number, endSeconds: number) {
        const duration = this.duration;
        const span = Math.max(endSeconds - startSeconds, MIN_VISIBLE_SECONDS);
        this.setZoom(duration / span, startSeconds, 0);
    }

    get maxDepth(): number {
        const n = Number(this.getAttribute('max-depth') ?? 2);
        return Number.isFinite(n) && n >= 0 ? n : 2;
    }

    set maxDepth(n: number) {
        this.setAttribute('max-depth', String(n));
    }

    get document(): unknown {
        return this._document;
    }

    set document(doc: unknown) {
        this._document = doc;
        this._selection = null;
        this.load();
    }

    update(doc: unknown) {
        this._document = doc;
        // nothing to keep the first time
        this.load(this.open !== null);
    }

    get marked(): string[] | null {
        return this._marked && [...this._marked];
    }

    set marked(paths: Iterable<string> | null) {
        this._marked = paths && new Set(paths);
        this.countMarked();
        this.renderTree();
        this.drawTimeline();
    }

    private countMarked() {
        this.markedInside.clear();
        for (const path of this._marked ?? []) {
            for (let p = this.parentOf.get(path); p; p = this.parentOf.get(p)) {
                this.markedInside.set(p, (this.markedInside.get(p) ?? 0) + 1);
            }
        }
    }

    /** Whether a node, or a pattern it's in, is marked */
    private isMarked(path: string): boolean {
        for (let p: string | null | undefined = path; p; p = this.parentOf.get(p)) if (this._marked?.has(p)) return true;
        return false;
    }

    get selection(): Selection | null {
        return this._selection ? { ...this._selection } : null;
    }

    set selection(s: Selection | null) {
        this.setSelection(s && s.end_seconds > s.start_seconds ? { ...s } : null);
    }

    private get duration(): number {
        return Math.max(this.open?.description.duration_seconds ?? 0, 1e-6);
    }

    private get scroller(): HTMLElement {
        return this.shadowRoot!.querySelector<HTMLElement>('.scroller')!;
    }

    /** The span of document time the timeline shows */
    private view(): { start: number; span: number } {
        const duration = this.duration;
        const span = duration / this._zoom;
        const scroller = this.scroller;
        const full = scroller.clientWidth * this._zoom;
        const start = full > 0 ? (scroller.scrollLeft / full) * duration : 0;
        return { start: Math.min(Math.max(start, 0), duration - span), span };
    }

    private get maxZoom(): number {
        return Math.max(1, Math.min(MAX_ZOOM, this.duration / MIN_VISIBLE_SECONDS));
    }

    /**
     * Magnifies the timeline `zoom` times, keeping document time `at`
     * (default: the middle of the view) at `fraction` of the way across it
     */
    private setZoom(zoom: number, at?: number, fraction = 0.5) {
        const z = Math.min(Math.max(zoom, 1), this.open ? this.maxZoom : MAX_ZOOM);
        const { start, span } = this.view();
        const anchor = at ?? start + span * fraction;
        this._zoom = z;
        const scroller = this.scroller;
        const width = scroller.clientWidth;
        this.shadowRoot!.querySelector<HTMLElement>('.spacer')!.style.width = `${width * z}px`;
        scroller.scrollLeft = (anchor / this.duration) * width * z - fraction * width;
        this.renderZoom();
        this.drawTimeline();
    }

    private onWheel(e: WheelEvent, canvas: HTMLCanvasElement) {
        if (!this.open || !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const fraction = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
        const { start, span } = this.view();
        const delta = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY;
        this.setZoom(this._zoom * Math.exp(-delta * 0.003), start + span * fraction, fraction);
    }

    private get runtime() {
        return CodecRuntime.shared(this.getAttribute('wasm-src') ?? DEFAULT_WASM_URL);
    }

    private async load(keepView = false) {
        const token = ++this.loadToken;
        this.error = null;
        if (!keepView) {
            this.stop();
            this.open = null;
            this.selected = null;
            this.expanded.clear();
            this.shownChildren.clear();
            this.setStatus('Loading…');
            this.renderAll();
        }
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
            const fresh = this.open === null;
            this.open = open;
            this.index(open);
            this.renderAll();
            // a new document starts at its beginning, at the zoom asked for
            if (fresh) this.setZoom(Number(this.getAttribute('zoom') ?? 1) || 1, 0, 0);
            const d = open.description;
            if (this.selected && !open.node(this.selected)) this.selected = null;
            // a selection beyond the (new) end is clamped, or dropped
            const sel = this._selection;
            if (sel && (sel.start_seconds >= d.duration_seconds || sel.end_seconds > d.duration_seconds)) {
                this.setSelection(
                    sel.start_seconds >= d.duration_seconds ? null : { ...sel, end_seconds: d.duration_seconds }
                );
            }
            this.setStatus(
                `${seconds(d.duration_seconds)} · ${d.nodes.length} nodes · ${open.resources.length} resources · ` +
                    open.modules.map((m) => `${m.type}@${m.version}`).join(', ')
            );
            this.dispatchEvent(new CustomEvent('codec-loaded', { detail: { description: d, modules: open.modules } }));
        } catch (e) {
            if (token !== this.loadToken) return;
            const error = e instanceof CodecFailure ? e.error : { path: '', message: (e as Error).message };
            this.error = error.path ? `${error.path}\n${error.message}` : error.message;
            this.setStatus('');
            this.dispatchEvent(new CustomEvent('codec-error', { detail: error }));
        }
        this.renderAll();
    }

    private index(open: OpenDocument) {
        const nodes = open.description.nodes;
        const paths = new Set(nodes.map((n) => n.path));
        this.parentOf.clear();
        this.childrenOf.clear();
        this.depthOf.clear();
        for (const n of nodes) {
            let p = n.path;
            let parent: string | null = null;
            while (p.lastIndexOf('/') > 0) {
                p = p.slice(0, p.lastIndexOf('/'));
                if (paths.has(p)) {
                    parent = p;
                    break;
                }
            }
            this.parentOf.set(n.path, parent);
            if (parent) {
                const list = this.childrenOf.get(parent) ?? [];
                list.push(n.path);
                this.childrenOf.set(parent, list);
            }
        }
        for (const list of this.childrenOf.values()) list.sort(comparePaths);
        const depth = (path: string): number => {
            const known = this.depthOf.get(path);
            if (known !== undefined) return known;
            const parent = this.parentOf.get(path);
            const d = parent ? depth(parent) + 1 : 0;
            this.depthOf.set(path, d);
            return d;
        };
        nodes.forEach((n) => depth(n.path));
        this.countMarked();

        // greedy lanes for leaves: each goes in the first lane that's free
        const leaves = nodes.filter((n) => !this.childrenOf.has(n.path)).sort((a, b) => a.start_seconds - b.start_seconds);
        const ends: number[] = [];
        this.lanes = [];
        for (const leaf of leaves) {
            let lane = ends.findIndex((end) => end <= leaf.start_seconds);
            if (lane === -1) lane = ends.length < MAX_LANES ? ends.length : ends.indexOf(Math.min(...ends));
            ends[lane] = leaf.start_seconds + leaf.duration_seconds;
            (this.lanes[lane] ??= []).push(leaf);
        }
        this.styleEvents(leaves);
    }

    /** Colors each leaf by its type's strategy, and gathers the legend */
    private styleEvents(leaves: NodeLayout[]) {
        this.colorOf.clear();
        this.groupOf.clear();
        this.legend = [];
        const resolve = (value: unknown): unknown => {
            for (let i = 0; i < 16; i++) {
                const ref = (value as { $ref?: unknown } | null)?.$ref;
                if (typeof ref !== 'string' || !ref.startsWith('#')) return value;
                value = resolvePointer(this.parsed, ref.slice(1));
            }
            return value;
        };
        const byType = new Map<string, NodeLayout[]>();
        for (const n of leaves) {
            const list = byType.get(n.type);
            if (list) list.push(n);
            else byType.set(n.type, [n]);
        }
        let colors = 0;
        for (const [type, nodes] of byType) {
            const strategy = eventStrategy(type);
            const context = (node: NodeLayout): EventContext => ({
                node,
                json: (resolvePointer(this.parsed, node.source) ?? {}) as Record<string, unknown>,
                resolve,
            });
            if (strategy?.kind === 'categorical') {
                const groups = new Map<string, { id: string; label: string; color: string; count: number }>();
                for (const n of nodes) {
                    const ctx = context(n);
                    const key = strategy.key(ctx);
                    if (key === null) {
                        this.colorOf.set(n.path, colorFor(type));
                        continue;
                    }
                    let group = groups.get(key);
                    if (!group) {
                        group = {
                            id: `g${colors}`,
                            label: strategy.describe?.(key, ctx) ?? key,
                            color: categoricalColor(colors++),
                            count: 0,
                        };
                        groups.set(key, group);
                    }
                    group.count++;
                    this.colorOf.set(n.path, group.color);
                    this.groupOf.set(n.path, group.id);
                }
                this.legend.push({ kind: 'groups', type, noun: strategy.noun, groups: [...groups.values()] });
            } else if (strategy?.kind === 'continuous') {
                const values = nodes.map((n) => strategy.value(context(n)));
                const log = strategy.scale === 'log';
                const scaled = values.map((v) => (v === null ? null : log ? Math.log(Math.max(v, 1e-12)) : v));
                const known = scaled.filter((v): v is number => v !== null);
                const [lo, hi] = extent(known);
                nodes.forEach((n, i) => {
                    const v = scaled[i];
                    this.colorOf.set(n.path, v === null || v === undefined ? colorFor(type) : rampColor(hi > lo ? (v - lo) / (hi - lo) : 0.5));
                });
                const raw = values.filter((v): v is number => v !== null);
                const [min, max] = extent(raw);
                this.legend.push({
                    kind: 'ramp',
                    type,
                    from: raw.length ? strategy.format(min) : '',
                    to: raw.length ? strategy.format(max) : '',
                });
            } else {
                for (const n of nodes) this.colorOf.set(n.path, colorFor(type));
                this.legend.push({ kind: 'type', type });
            }
        }
        if (this.highlight && ![...this.groupOf.values()].includes(this.highlight)) this.highlight = null;
    }

    // -- playback -------------------------------------------------------------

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
            this.tick();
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

    playSelection() {
        const s = this._selection;
        if (s) return this.play(undefined, s.start_seconds, s.end_seconds);
    }

    stop() {
        const p = this.playback;
        this.playback = null;
        this.playingPath = null;
        this.stopAt = null;
        p?.stop();
        if (this.frame !== null) cancelAnimationFrame(this.frame);
        this.frame = null;
        this.renderToolbar();
        this.drawTimeline();
    }

    private tick() {
        if (this.playback && this.stopAt !== null && this.playback.position() >= this.stopAt) return this.stop();
        // zoomed in, the view turns the page when the playhead reaches its edge
        if (this.playback && this._zoom > 1) {
            const position = this.playback.position();
            const { start, span } = this.view();
            if (position < start || position >= start + span) {
                this.scroller.scrollLeft = (position / this.duration) * this.scroller.clientWidth * this._zoom;
            }
        }
        this.drawTimeline();
        if (this.playback) this.frame = requestAnimationFrame(() => this.tick());
    }

    // -- events -----------------------------------------------------------------

    private onClick(e: MouseEvent) {
        const target = e.target as HTMLElement;
        if (target instanceof HTMLCanvasElement) return this.onTimelineClick(e, target);
        const el = target.closest<HTMLElement>('[data-action]');
        if (!el) return;
        const path = el.dataset.path ?? '';
        switch (el.dataset.action) {
            case 'play-all':
                return this.playback ? this.stop() : this.play();
            case 'play-selection':
                return this.playback && this.stopAt !== null ? this.stop() : this.playSelection();
            case 'clear-selection':
                return this.setSelection(null);
            case 'zoom-in':
                return this.setZoom(this._zoom * 2);
            case 'zoom-out':
                return this.setZoom(this._zoom / 2);
            case 'zoom-fit':
                return this.setZoom(1);
            case 'zoom-selection':
                return this._selection && this.showRange(this._selection.start_seconds, this._selection.end_seconds);
            case 'highlight':
                this.highlight = el.dataset.group === this.highlight ? null : (el.dataset.group ?? null);
                this.renderLegend();
                return this.drawTimeline();
            case 'play':
                return this.playingPath === path ? this.stop() : this.play(path);
            case 'toggle':
                this.expanded.set(path, !this.isExpanded(path));
                return this.renderTree();
            case 'more':
                this.shownChildren.set(path, (this.shownChildren.get(path) ?? CHILDREN_PAGE) + CHILDREN_PAGE * 5);
                return this.renderTree();
            case 'select':
                return this.select(path === this.selected ? null : path);
        }
    }

    /** The document time under the pointer, within the document */
    private timeAt(e: MouseEvent, canvas: HTMLCanvasElement): number {
        const rect = canvas.getBoundingClientRect();
        const { start, span } = this.view();
        const duration = this.open?.description.duration_seconds ?? 0;
        return Math.min(Math.max(start + ((e.clientX - rect.left) / rect.width) * span, 0), duration);
    }

    /** Which edge of the selection (if any) is within a few pixels of the pointer */
    private edgeAt(e: MouseEvent, canvas: HTMLCanvasElement): 'start' | 'end' | null {
        const s = this._selection;
        if (!s || !this.open) return null;
        const rect = canvas.getBoundingClientRect();
        const { start, span } = this.view();
        const x = (t: number) => rect.left + ((t - start) / span) * rect.width;
        if (Math.abs(e.clientX - x(s.start_seconds)) <= 5) return 'start';
        if (Math.abs(e.clientX - x(s.end_seconds)) <= 5) return 'end';
        return null;
    }

    private onPointerDown(e: PointerEvent, canvas: HTMLCanvasElement) {
        if (!this.open || e.button !== 0) return;
        const edge = this.edgeAt(e, canvas);
        const s = this._selection;
        // grabbing an edge moves it: the other one stays put
        const anchor = edge && s ? (edge === 'start' ? s.end_seconds : s.start_seconds) : this.timeAt(e, canvas);
        this.drag = { anchor, x0: e.clientX, moved: edge !== null };
        canvas.setPointerCapture(e.pointerId);
    }

    private onPointerMove(e: PointerEvent, canvas: HTMLCanvasElement) {
        if (!this.drag) {
            canvas.style.cursor = this.edgeAt(e, canvas) ? 'ew-resize' : '';
            return;
        }
        if (!this.drag.moved && Math.abs(e.clientX - this.drag.x0) < 4) return;
        this.drag.moved = true;
        const t = this.timeAt(e, canvas);
        const { anchor } = this.drag;
        this.setSelection({ start_seconds: Math.min(anchor, t), end_seconds: Math.max(anchor, t) });
    }

    private onPointerUp(e: PointerEvent, canvas: HTMLCanvasElement) {
        const drag = this.drag;
        this.drag = null;
        if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
        if (!drag?.moved) return;
        this.suppressClick = true;
        const s = this._selection;
        if (s && s.end_seconds - s.start_seconds < 1e-3) this.setSelection(null);
    }

    private setSelection(s: Selection | null, notify = true) {
        const old = this._selection;
        if (old?.start_seconds === s?.start_seconds && old?.end_seconds === s?.end_seconds) return;
        this._selection = s;
        // a selection that's playing stops where the selection now ends
        if (this.playback && this.stopAt !== null) this.stopAt = s?.end_seconds ?? null;
        this.renderSelection();
        this.drawTimeline();
        if (notify) this.dispatchEvent(new CustomEvent('codec-selection-changed', { detail: { selection: this.selection } }));
    }

    private onTimelineClick(e: MouseEvent, canvas: HTMLCanvasElement) {
        if (this.suppressClick) {
            this.suppressClick = false;
            return;
        }
        if (!this.open) return;
        const rect = canvas.getBoundingClientRect();
        const t = this.timeAt(e, canvas);
        const laneHeight = rect.height / Math.max(this.lanes.length, 1);
        const lane = this.lanes[Math.floor((e.clientY - rect.top) / laneHeight)] ?? [];
        const slop = (4 / rect.width) * this.view().span;
        const hit = lane.find((n) => t >= n.start_seconds - slop && t <= n.start_seconds + n.duration_seconds + slop);
        if (hit) this.select(hit.path, true);
        else this.play(undefined, t);
    }

    private select(path: string | null, reveal = false) {
        this.selected = path;
        if (path && reveal) {
            for (let p = this.parentOf.get(path); p; p = this.parentOf.get(p)) this.expanded.set(p, true);
        }
        this.renderTree();
        this.drawTimeline();
        if (path && reveal) {
            this.shadowRoot!.querySelector(`.row[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' });
        }
        this.dispatchEvent(new CustomEvent('codec-node-selected', { detail: { path } }));
    }

    // -- rendering ----------------------------------------------------------------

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
        root.querySelector<HTMLElement>('.timeline')!.hidden = !this.open;
        this.renderLegend();
        this.renderZoom();
        this.setStatus(this.status);
        this.renderToolbar();
        this.renderSelection();
        this.renderTree();
        this.drawTimeline();
    }

    private renderLegend() {
        const swatch = (color: string) => `<span class="swatch" style="background:${color}"></span>`;
        this.shadowRoot!.querySelector('.legend')!.innerHTML = !this.open
            ? ''
            : this.legend
                  .map((entry) => {
                      if (entry.kind === 'type') return `<span>${swatch(colorFor(entry.type))}${escape(entry.type)}</span>`;
                      if (entry.kind === 'ramp') {
                          return `<span><span class="type">${escape(entry.type)}</span> ${escape(entry.from)} <span class="ramp"></span> ${escape(entry.to)}</span>`;
                      }
                      const shown = entry.groups.slice(0, MAX_LEGEND_GROUPS);
                      const hidden = entry.groups.length - shown.length;
                      return `<span class="type">${escape(entry.type)}</span>${shown
                          .map(
                              (g) =>
                                  `<span class="group${g.id === this.highlight ? ' on' : ''}" data-action="highlight" data-group="${escape(g.id)}"
                                      title="${g.count} event${g.count === 1 ? '' : 's'}: click to pick them out">${swatch(g.color)}${escape(g.label)}</span>`
                          )
                          .join('')}${hidden > 0 ? `<span class="more">+${hidden} more ${escape(entry.noun ?? 'groups')}</span>` : ''}`;
                  })
                  .join('');
    }

    private renderZoom() {
        const root = this.shadowRoot!;
        root.querySelector<HTMLElement>('.zoom')!.hidden = !this.open;
        root.querySelector('.zoom .level')!.textContent = `${Number(this._zoom.toPrecision(3))}×`;
        root.querySelector<HTMLButtonElement>('[data-action="zoom-out"]')!.disabled = this._zoom <= 1;
        root.querySelector<HTMLButtonElement>('[data-action="zoom-fit"]')!.disabled = this._zoom <= 1;
        root.querySelector<HTMLButtonElement>('[data-action="zoom-in"]')!.disabled = this._zoom >= this.maxZoom;
    }

    private renderSelection() {
        const root = this.shadowRoot!;
        const s = this._selection;
        root.querySelector<HTMLElement>('.selection')!.hidden = !this.open;
        root.querySelector<HTMLElement>('.selection .hint')!.hidden = !!s;
        const range = root.querySelector<HTMLElement>('.selection .range')!;
        range.hidden = !s;
        range.textContent = s
            ? `${seconds(s.start_seconds)}–${seconds(s.end_seconds)} (${seconds(s.end_seconds - s.start_seconds)})`
            : '';
        root.querySelector<HTMLElement>('[data-action="play-selection"]')!.hidden = !s;
        root.querySelector<HTMLElement>('[data-action="clear-selection"]')!.hidden = !s;
        root.querySelector<HTMLElement>('[data-action="zoom-selection"]')!.hidden = !s;
        this.renderToolbar();
    }

    private renderToolbar() {
        const button = this.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="play-all"]')!;
        button.disabled = !this.open;
        button.textContent = this.playback ? '■ Stop' : '▶ Play';
        const selection = this.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="play-selection"]')!;
        selection.textContent = this.playback && this.stopAt !== null ? '■ Stop' : '▶ Play selection';
        this.shadowRoot!.querySelectorAll<HTMLElement>('[data-action="play"]').forEach((b) => {
            b.textContent = b.dataset.path === this.playingPath ? '■' : '▶';
        });
    }

    private isExpanded(path: string): boolean {
        return this.expanded.get(path) ?? (this.depthOf.get(path) ?? 0) < this.maxDepth;
    }

    private renderTree() {
        const tree = this.shadowRoot!.querySelector('.tree')!;
        if (!this.open) {
            tree.innerHTML = '';
            return;
        }
        tree.innerHTML = this.renderNode('/root');
        this.renderToolbar();
    }

    private renderNode(path: string): string {
        const layout = this.open!.node(path);
        const json = resolvePointer(this.parsed, layout?.source ?? path) as Record<string, unknown> | undefined;
        if (!layout || !json) return '';
        const children = this.childrenOf.get(path) ?? [];
        const expanded = this.isExpanded(path);
        const params = Object.entries(json)
            .filter(([k]) => !COMMON_KEYS.has(k))
            .map(([k, v]) => {
                const prefix = `${path}/${k}`;
                const nested = children.filter((c) => c === prefix || c.startsWith(`${prefix}/`)).length;
                return nested ? `${k}: ${nested}` : `${k}: ${formatValue(k, v)}`;
            })
            .join(' · ');
        const end = layout.start_seconds + layout.duration_seconds;
        const row = `<div class="row${path === this.selected ? ' selected' : ''}${this._marked?.has(path) ? ' marked' : ''}" data-action="select" data-path="${escape(path)}">
            <span class="toggle" ${children.length ? `data-action="toggle" data-path="${escape(path)}"` : ''}>${
                children.length ? (expanded ? '▾' : '▸') : '·'
            }</span>
            <button class="play" data-action="play" data-path="${escape(path)}" title="Play this node in context">▶</button>
            ${children.length ? '' : `<span class="swatch" style="background:${this.colorOf.get(path) ?? colorFor(layout.type)}"></span>`}
            <span class="type" style="color:${colorFor(layout.type)}">${escape(layout.type)}</span>
            ${layout.label ? `<span class="label">${escape(layout.label)}</span>` : ''}
            ${layout.reference ? `<span class="ref" title="${escape(`defined at ${layout.source}`)}">↪ ${escape(refName(layout.reference))}</span>` : ''}
            <span class="time">${seconds(layout.start_seconds)}–${seconds(end)}</span>
            <span class="params" title="${escape(params)}">${escape(params)}</span>
        </div>`;
        if (!children.length) return row;
        if (!expanded) {
            const marked = this.markedInside.get(path);
            return `${row}<div class="children"><span class="collapsed" data-action="toggle" data-path="${escape(path)}">${
                children.length
            } node${children.length === 1 ? '' : 's'}…${marked ? ` (${marked} highlighted inside)` : ''}</span></div>`;
        }
        const limit = this.shownChildren.get(path) ?? CHILDREN_PAGE;
        const shown = children.slice(0, limit).map((c) => this.renderNode(c)).join('');
        const more =
            children.length > limit
                ? `<span class="collapsed" data-action="more" data-path="${escape(path)}">show more (${children.length - limit} hidden)</span>`
                : '';
        return `${row}<div class="children">${shown}${more}</div>`;
    }

    private drawTimeline() {
        const canvas = this.shadowRoot!.querySelector('canvas')!;
        const ruler = this.shadowRoot!.querySelector('.ruler')!;
        if (!this.open) return;
        const scroller = this.scroller;
        const lanes = Math.max(this.lanes.length, 1);
        const budget = Number(this.getAttribute('timeline-height')) || DEFAULT_TIMELINE_HEIGHT;
        const laneHeight = Math.max(3, Math.min((14 * budget) / DEFAULT_TIMELINE_HEIGHT, Math.floor(budget / lanes)));
        const width = scroller.clientWidth || this.clientWidth || 600;
        const spacer = this.shadowRoot!.querySelector<HTMLElement>('.spacer')!;
        if (spacer.style.width !== `${width * this._zoom}px`) spacer.style.width = `${width * this._zoom}px`;
        const { start, span } = this.view();
        const height = lanes * laneHeight;
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        }
        const xOf = (t: number) => ((t - start) / span) * width;
        const g = canvas.getContext('2d')!;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, width, height);
        const within = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
        // selecting something that was defined once (in defs) highlights everywhere it plays
        const source = this.selected ? this.open.node(this.selected)?.source : undefined;
        const shared = source?.startsWith('/defs/') ? source : undefined;
        const inSelection = (n: NodeLayout) =>
            (!this.selected || within(n.path, this.selected) || (shared !== undefined && within(n.source, shared))) &&
            (!this.highlight || this.groupOf.get(n.path) === this.highlight) &&
            (!this._marked?.size || this.isMarked(n.path));
        const end = start + span;
        this.lanes.forEach((lane, i) => {
            for (const n of lane) {
                if (n.start_seconds > end || n.start_seconds + n.duration_seconds < start) continue;
                g.globalAlpha = inSelection(n) ? 0.9 : 0.15;
                g.fillStyle = this.colorOf.get(n.path) ?? colorFor(n.type);
                const x = xOf(n.start_seconds);
                const w = Math.max(1.5, (n.duration_seconds / span) * width);
                g.fillRect(x, i * laneHeight + 1, w, laneHeight - 2);
            }
        });
        g.globalAlpha = 1;
        const sel = this._selection;
        if (sel) {
            const x0 = xOf(sel.start_seconds);
            const x1 = xOf(sel.end_seconds);
            g.fillStyle = cssColor(this, '--accent', '#3b6fe0');
            g.globalAlpha = 0.18;
            g.fillRect(x0, 0, x1 - x0, height);
            g.globalAlpha = 0.9;
            g.fillRect(x0 - 0.75, 0, 1.5, height);
            g.fillRect(x1 - 0.75, 0, 1.5, height);
            g.globalAlpha = 1;
        }
        if (this.playback) {
            const x = xOf(this.playback.position());
            g.fillStyle = cssColor(this, '--danger', '#d13b3b');
            g.fillRect(x, 0, 1.5, height);
        }
        ruler.innerHTML = [0, 0.25, 0.5, 0.75, 1].map((f) => `<span>${seconds(start + f * span)}</span>`).join('');
        const view = `${start}:${span}`;
        if (view !== this.reportedView) {
            this.reportedView = view;
            this.dispatchEvent(new CustomEvent('codec-view-changed', { detail: this.visibleRange }));
        }
    }
}

if (!customElements.get('codec-viewer')) customElements.define('codec-viewer', CodecViewer);
