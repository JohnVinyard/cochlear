/**
 * Select and edit the nodes of a cochlea codec (`.sprs`) document, much as
 * you would a page's DOM:
 *
 *     const doc = new PatternDocument(json);
 *     doc.select((n) => n.def === 'snare').remove();
 *     doc.leaves().stutter({ times: 3, gap: 0.06 });
 *     doc.toJSON();
 *
 * The tree is the document with its references expanded (as the decoder sees
 * it), so every place a pattern plays is a separate node, and can be edited on
 * its own. `toJSON()` puts the references back: a definition whose uses all
 * changed in the same way is rewritten, and one that changed in only some
 * places gets a variant beside it (`bar-2`). What didn't change is written
 * as it was. The original JSON is never modified.
 *
 * This file has no dependencies, and doesn't touch the page: it runs in a
 * Worker, and the code pane gives it to the editor as is, for completion. So
 * the doc comments on public members are what people see as they type.
 */
import type { DefName, InstanceName, Label, NodeType } from './names';

type Json = any;

/** Guards against edits (or references) that multiply out of hand */
const MAX_NODES = 200_000;

/** A node's parameters. Which ones it can have depends on its `type`. */
export interface Params {
    /** sampler: the sound's URL */
    url?: string;
    /** sampler: where in the sound to start */
    start_seconds?: number;
    /** sampler, gammatone: how long it plays for */
    duration_seconds?: number;
    /** sampler, gammatone: linear, 1 by default */
    gain?: number;
    /** sampler */
    envelope?: { type?: 'linear' | 'exponential'; points: { time_seconds: number; gain: number }[] };
    /** sampler: a band-pass filter, in Hz */
    filter?: { type?: 'bandpass'; center_frequency: number; bandwidth: number };
    /** sampler: an impulse response, and how much of it to mix in (0 to 1) */
    convolve?: { url: string; mix: number };
    /** sequencer: scales its timeline, and every one nested in it */
    speed?: number;
    /** gammatone: Hz */
    center_frequency?: number;
    /** gammatone: Hz */
    bandwidth?: number;
    /** gammatone: 1 to 10 */
    order?: number;
    /** gammatone: radians */
    phase?: number;
    /** excite: which of the document's instances to act on */
    instance?: InstanceName;
    /** excite: what to do to it, e.g. `{ type: 'strike', mass: 3, force: 1 }` */
    event?: { type: string; [param: string]: Json };
    [param: string]: Json;
}

/** A node as JSON, as it's written in a document */
export type NodeJson =
    | ({ type: NodeType; label?: string; meta?: object } & Params)
    | { $ref: `#/defs/${DefName}`; label?: string; meta?: object };

export type Predicate = (node: PatternNode) => unknown;

export interface StutterOptions {
    /** How many times each sound plays in all, including the original (default 3) */
    times?: number;
    /** Seconds between repeats, on the timeline of the pattern it's in (default 0.0625) */
    gap?: number;
    /** Each repeat's gain, relative to the one before (default 0.7) */
    decay?: number;
}

/** What a node was, as written. Shared by every node made from the same JSON, and never modified. */
interface Origin {
    /** The JSON where it's used: the node itself, or a reference to it */
    raw: Json;
    /** The definitions that `raw` refers to, in turn (`/defs/snare`); empty if it's written in place */
    pointers: string[];
    /** The node's own JSON, at the end of the references */
    target: Json;
    params: Params;
    label: string | undefined;
    meta: object | undefined;
    children: { time: number; origin: Origin }[];
}

// -- JSON ------------------------------------------------------------------------

const isObject = (v: Json): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRef = (v: Json): boolean => isObject(v) && typeof v.$ref === 'string';
const has = (o: Json, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** (not structuredClone, which would copy every long data: URI) */
const clone = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(clone);
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
    return v;
};

/** Deep equality, where an undefined property is the same as a missing one (as in JSON) */
const equal = (a: Json, b: Json): boolean => {
    if (a === b) return true;
    if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]));
    if (!isObject(a) || !isObject(b)) return false;
    return Object.keys(a).every((k) => equal(a[k], b[k])) && Object.keys(b).every((k) => b[k] === undefined || has(a, k));
};

/** `now` as JSON, keeping the references in `raw` (which expanded to `before`) wherever nothing changed */
const restore = (raw: Json, before: Json, now: Json): Json => {
    if (equal(before, now)) return raw;
    if (isRef(raw)) return clone(now);
    if (isObject(raw) && isObject(now)) {
        return Object.fromEntries(
            Object.entries(now).map(([k, v]) => [k, has(raw, k) ? restore(raw[k], before[k], v) : clone(v)])
        );
    }
    if (Array.isArray(raw) && Array.isArray(now)) {
        return now.map((v, i) => (i < raw.length ? restore(raw[i], before[i], v) : clone(v)));
    }
    return clone(now);
};

const unescapeToken = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');
const escapeToken = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

const checkTime = (t: number): number => {
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) throw new Error(`a time must be a number of seconds, 0 or more (not ${t})`);
    return t;
};

// -- nodes -----------------------------------------------------------------------

/** One sound or pattern, in one of the places it plays */
export class PatternNode {
    /** A name, for people. Not every node has one. */
    label: Label | undefined;
    /** Anything at all: it doesn't affect the sound */
    meta: { [key: string]: Json } | undefined;
    /** Its parameters (`n.params.gain`), with references expanded. Change them freely. */
    params: Params;
    /** The pattern it's in: null for the root, or once it's been removed */
    parent: PatternNode | null = null;
    private _time = 0;
    private _children: PatternNode[] = [];

    /** @internal */
    constructor(
        private readonly doc: PatternDocument,
        private readonly origin: Origin,
        withChildren = true
    ) {
        doc['count']();
        this.label = origin.label;
        this.meta = clone(origin.meta);
        this.params = clone(origin.params);
        if (withChildren) for (const c of origin.children) this.insert(new PatternNode(doc, c.origin), c.time, this._children.length);
    }

    /** `sampler`, `sequencer`, `excite`, or an extension such as `org.cochlea.gammatone` */
    get type(): NodeType {
        return this.origin.target.type;
    }

    /** The name of the definition it came from (in the document's `defs`), or null if it was written in place */
    get def(): DefName | null {
        const pointer = this.origin.pointers[0];
        return pointer === undefined ? null : unescapeToken(pointer.slice('/defs/'.length));
    }

    /** When it plays, in seconds on its parent's timeline (i.e. before the parent's `speed`) */
    get time(): number {
        return this._time;
    }

    set time(t: number) {
        this._time = checkTime(t);
    }

    /** When it plays, in seconds from the start of the document */
    get start(): number {
        return this.parent ? this.parent.start + this._time / this.parent.totalSpeed : 0;
    }

    private get totalSpeed(): number {
        return (this.params.speed ?? 1) * (this.parent?.totalSpeed ?? 1);
    }

    /** The nodes in this pattern. Change them with `add` and `remove`. */
    get children(): readonly PatternNode[] {
        return this._children;
    }

    /** Whether it's a sound, rather than a pattern of other nodes */
    get isLeaf(): boolean {
        return this.type !== 'sequencer';
    }

    /** How many patterns it's inside: 0 for the root */
    get depth(): number {
        return this.parent ? this.parent.depth + 1 : 0;
    }

    /** Its position among its parent's children, from 0 */
    get index(): number {
        return this.parent ? this.parent._children.indexOf(this) : 0;
    }

    /** The nearest pattern around this node (or the node itself) that matches, or null */
    closest(predicate: Predicate): PatternNode | null {
        for (let n: PatternNode | null = this; n; n = n.parent) if (predicate(n)) return n;
        return null;
    }

    /** Every node inside this one, at any depth, that matches */
    select(predicate: Predicate = () => true): Selection {
        const found: PatternNode[] = [];
        const visit = (n: PatternNode) => {
            for (const c of n._children) {
                if (predicate(c)) found.push(c);
                visit(c);
            }
        };
        visit(this);
        return new Selection(this.doc, found);
    }

    /** Changes some parameters, and leaves the rest. `undefined` removes one. */
    set(params: Params): this {
        for (const [k, v] of Object.entries(params)) {
            if (k === 'type' || k === 'label' || k === 'meta' || k === 'events') {
                throw new Error(`"${k}" isn't a parameter that set() can change`);
            }
            if (v === undefined) delete this.params[k];
            else this.params[k] = clone(v);
        }
        return this;
    }

    /** Makes it louder or quieter: `0.5` halves its gain. For a pattern, that's every sound in it. */
    scaleGain(factor: number): this {
        if (!this.isLeaf) {
            for (const c of this._children) c.scaleGain(factor);
        } else if (this.type === 'excite') {
            // how hard it's struck. Other events (damping, say) have no loudness.
            const event = this.params.event;
            if (event && (event.type === 'strike' || typeof event.force === 'number')) event.force = (event.force ?? 1) * factor;
        } else if (this.type === 'sampler' || this.type === 'org.cochlea.gammatone' || typeof this.params.gain === 'number') {
            this.params.gain = (this.params.gain ?? 1) * factor;
        }
        return this;
    }

    /** Adds a node to this pattern, at a time on its timeline: `bar.add(0.5, doc.def('hat'))` */
    add(time: number, node: PatternNode | NodeJson): PatternNode {
        if (this.isLeaf) throw new Error(`a ${this.type} can't contain other nodes: only a sequencer can`);
        const child = this.doc['adopt'](node);
        this.insert(child, checkTime(time), this._children.length);
        return child;
    }

    /** Takes it out of its pattern */
    remove(): void {
        if (this === this.doc.root) throw new Error("the root can't be removed (the predicate may be matching more than you meant)");
        if (!this.parent) return;
        this.parent._children.splice(this.index, 1);
        this.parent = null;
    }

    /** Puts another node in its place, at the same time, and returns it */
    replace(node: PatternNode | NodeJson): PatternNode {
        const other = this.doc['adopt'](node);
        if (this === this.doc.root) {
            this.doc['_root'] = other;
        } else {
            const { parent, index } = this.attached();
            parent._children.splice(index, 1);
            this.parent = null;
            parent.insert(other, this._time, index);
        }
        return other;
    }

    /** A copy of it, and everything in it, that isn't in the document until it's added somewhere */
    copy(): PatternNode {
        // the same origin: it's what toJSON() compares, to share definitions between copies
        const n = new PatternNode(this.doc, this.origin, false);
        n.label = this.label;
        n.meta = clone(this.meta);
        n.params = clone(this.params);
        for (const c of this._children) n.insert(c.copy(), c._time, n._children.length);
        return n;
    }

    /** Plays a copy as well, `offset` seconds later on the parent's timeline. Returns the copy. */
    duplicate(offset: number): PatternNode {
        return this.repeat([offset])[0]!;
    }

    /** Repeats it in quick succession, each time quieter. Returns the repeats. */
    stutter({ times = 3, gap = 0.0625, decay = 0.7 }: StutterOptions = {}): Selection {
        if (!Number.isInteger(times) || times < 1) throw new Error(`times must be a whole number, 1 or more (not ${times})`);
        const repeats = this.repeat(Array.from({ length: times - 1 }, (_, i) => (i + 1) * gap));
        repeats.forEach((n, i) => n.scaleGain(decay ** (i + 1)));
        return new Selection(this.doc, repeats);
    }

    /** Shows it in the viewer when the code has run */
    highlight(): this {
        this.doc['highlights'].add(this);
        return this;
    }

    /** Puts copies straight after this node, each at an offset from its time */
    private repeat(offsets: number[]): PatternNode[] {
        if (this === this.doc.root) this.doc['wrapRoot']();
        const { parent, index } = this.attached();
        const copies = offsets.map((offset) => {
            const n = this.copy();
            n.time = this._time + offset;
            n.parent = parent;
            return n;
        });
        // all at once: there may be a great many
        parent._children = [...parent._children.slice(0, index + 1), ...copies, ...parent._children.slice(index + 1)];
        return copies;
    }

    private attached(): { parent: PatternNode; index: number } {
        if (!this.parent) throw new Error('this node has been removed, or was never added');
        return { parent: this.parent, index: this.index };
    }

    private insert(child: PatternNode, time: number, index: number) {
        child.parent = this;
        child._time = time;
        this._children.splice(index, 0, child);
    }
}

/**
 * Some nodes, in the order they're written. It doesn't change when the document
 * does: `select` again to find new nodes. Loop over it with `for (const n of …)`.
 */
export class Selection implements Iterable<PatternNode> {
    /** @internal */
    constructor(
        private readonly doc: PatternDocument,
        private readonly nodes: readonly PatternNode[]
    ) {}

    get length(): number {
        return this.nodes.length;
    }

    [Symbol.iterator](): Iterator<PatternNode> {
        return this.nodes[Symbol.iterator]();
    }

    /** As an ordinary array */
    toArray(): PatternNode[] {
        return [...this.nodes];
    }

    /** The ones that match. `i` counts from 0: `filter((n, i) => i % 2)` is every other one. */
    filter(predicate: (node: PatternNode, i: number) => unknown): Selection {
        return new Selection(this.doc, this.nodes.filter((n, i) => predicate(n, i)));
    }

    /** Runs some code for each node */
    each(fn: (node: PatternNode, i: number) => void): this {
        this.nodes.forEach((n, i) => fn(n, i));
        return this;
    }

    /** Changes some parameters of each: `set({ gain: 0.5 })`, or `set((n) => ({ gain: Math.random() }))` */
    set(params: Params | ((node: PatternNode, i: number) => Params)): this {
        return this.each((n, i) => n.set(typeof params === 'function' ? params(n, i) : params));
    }

    /** Makes each louder or quieter. A sound that's selected along with the pattern it's in changes twice. */
    scaleGain(factor: number): this {
        return this.each((n) => n.scaleGain(factor));
    }

    /** Takes them all out of the document */
    remove(): void {
        this.each((n) => n.remove());
    }

    /** Puts another node in place of each, and returns the new ones */
    replace(node: NodeJson | PatternNode | ((node: PatternNode, i: number) => PatternNode | NodeJson)): Selection {
        return new Selection(
            this.doc,
            this.nodes.map((n, i) => {
                const other = typeof node === 'function' ? node(n, i) : node;
                // one node can't be in several places
                return n.replace(other instanceof PatternNode && typeof node !== 'function' ? other.copy() : other);
            })
        );
    }

    /** Plays a copy of each as well, `offset` seconds later. Returns the copies. */
    duplicate(offset: number): Selection {
        return new Selection(this.doc, this.innermostFirst().map((n) => n.duplicate(offset)));
    }

    /**
     * Repeats each in quick succession, each time quieter: `stutter({ times: 4, gap: 0.05 })`.
     * Returns the repeats.
     */
    stutter(options: StutterOptions = {}): Selection {
        return new Selection(this.doc, this.innermostFirst().flatMap((n) => n.stutter(options).toArray()));
    }

    /** Shows them in the viewer when the code has run */
    highlight(): this {
        return this.each((n) => n.highlight());
    }

    /** So that copying a pattern copies what was done to the nodes in it */
    private innermostFirst(): PatternNode[] {
        return this.nodes
            .map((n) => ({ n, depth: n.depth }))
            .sort((a, b) => b.depth - a.depth)
            .map(({ n }) => n);
    }
}

// -- documents -------------------------------------------------------------------

/** A definition, as changed in some of the places it's used */
interface Variant {
    /** Its place among the definition's variants, which stands in for its name until that's known */
    id: number;
    body: Json;
    /** The references to it, which get its name once that's known */
    uses: { $ref: string }[];
}

/** A document whose nodes can be selected and edited */
export class PatternDocument {
    private _root: PatternNode;
    private readonly json: Json;
    private readonly highlights = new Set<PatternNode>();
    private readonly origins = new Map<Json, Origin>();
    /** Every definition that something refers to */
    private readonly followed = new Set<string>();
    private nodeCount = 0;

    /** @internal */
    constructor(json: unknown) {
        this.json = json;
        if (!isObject(json) || !isObject((json as Json).root)) throw new Error('not a codec document: it has no root');
        this._root = new PatternNode(this, this.read((json as Json).root, []));
    }

    /** The whole piece */
    get root(): PatternNode {
        return this._root;
    }

    /** Every node, at any depth, that matches: `doc.select((n) => n.def === 'snare')` */
    select(predicate: Predicate = () => true): Selection {
        const root = predicate(this._root) ? [this._root] : [];
        return new Selection(this, [...root, ...this._root.select(predicate)]);
    }

    /** Every sound: the nodes that aren't patterns of others */
    leaves(): Selection {
        return this.select((n) => n.isLeaf);
    }

    /** A new node from one of the document's definitions, to `add` somewhere or `replace` another with */
    def(name: DefName): PatternNode {
        if (!isObject(this.json.defs) || !has(this.json.defs, name)) throw new Error(`there's no definition called "${name}"`);
        return this.create({ $ref: `#/defs/${escapeToken(name)}` });
    }

    /** A new node from JSON, to `add` somewhere or `replace` another with */
    create(json: NodeJson): PatternNode {
        // a copy, as the caller may go on to change theirs
        return new PatternNode(this, this.read(clone(json), []));
    }

    /** The document as JSON, with everything done to it so far */
    toJSON(): object {
        const kept = new Set<string>();
        const variants = new Map<string, Map<string, Variant>>();
        const root = this.write(this._root, kept, variants).json;
        if (!variants.size) return { ...this.json, root };

        const defs: Record<string, Json> = { ...this.json.defs };
        const rename = (v: Variant, name: string) => {
            defs[name] = v.body;
            for (const use of v.uses) use.$ref = `#/defs/${escapeToken(name)}`;
        };
        for (const [pointer, byContent] of variants) {
            const name = unescapeToken(pointer.slice('/defs/'.length));
            // most used first: it takes over the definition, if nothing needs it as it was
            const list = [...byContent.values()].sort((a, b) => b.uses.length - a.uses.length);
            const replaceable =
                !pointer.slice('/defs/'.length).includes('/') &&
                !kept.has(pointer) &&
                ![...this.followed].some((p) => p.startsWith(`${pointer}/`));
            if (replaceable) rename(list.shift()!, name);
            const base = name.split('/').pop()!.replace(/-\d+$/, '');
            let i = 2;
            for (const v of list) {
                while (has(defs, `${base}-${i}`)) i++;
                rename(v, `${base}-${i}`);
            }
        }
        return { ...this.json, defs, root };
    }

    /** Called for every node made */
    private count() {
        if (++this.nodeCount > MAX_NODES) throw new Error(`that makes more than ${MAX_NODES.toLocaleString('en')} nodes`);
    }

    private adopt(node: PatternNode | NodeJson): PatternNode {
        if (!(node instanceof PatternNode)) return this.create(node);
        if (node['doc'] !== this) throw new Error('that node belongs to another document');
        if (node.parent || node === this._root) throw new Error('that node is already in the document: add a copy() of it, or remove() it first');
        return node;
    }

    private wrapRoot() {
        const inner = this._root;
        this._root = this.create({ type: 'sequencer' });
        this._root.add(0, inner);
    }

    // -- reading: JSON to nodes

    private resolve(ref: string): { pointer: string; value: Json } {
        const pointer = ref.startsWith('#') ? ref.slice(1) : '';
        if (!pointer.startsWith('/defs/')) throw new Error(`${ref}: references must point into the document's defs, e.g. "#/defs/kick"`);
        const value = pointer
            .split('/')
            .slice(1)
            .map(unescapeToken)
            .reduce<Json>((v, key) => (v !== null && typeof v === 'object' && has(v, key) ? v[key] : undefined), this.json);
        if (value === undefined) throw new Error(`${ref} doesn't exist`);
        this.followed.add(pointer);
        return { pointer, value };
    }

    /** Follows `raw`'s references, if it is one, to the value they stand for */
    private follow(raw: Json, stack: string[]): { target: Json; pointers: string[]; label: Json; meta: Json; stack: string[] } {
        const pointers: string[] = [];
        let label: Json;
        let meta: Json;
        let target = raw;
        while (isRef(target)) {
            // the outermost label wins
            label ??= target.label;
            meta ??= target.meta;
            const { pointer, value } = this.resolve(target.$ref);
            if (stack.includes(pointer)) throw new Error(`#${pointer} refers to itself`);
            stack = [...stack, pointer];
            pointers.push(pointer);
            target = value;
        }
        return { target, pointers, label, meta, stack };
    }

    /** Any value that isn't a node, with its references expanded */
    private expand(raw: Json, outer: string[]): Json {
        const { target, label, meta, stack } = this.follow(raw, outer);
        if (Array.isArray(target)) return target.map((v) => this.expand(v, stack));
        if (!isObject(target)) return target;
        const out: Json = {};
        // meta is opaque: a "$ref" in it may mean something else
        for (const [k, v] of Object.entries(target)) out[k] = k === 'meta' ? v : this.expand(v, stack);
        if (label !== undefined) out.label = label;
        if (meta !== undefined) out.meta = meta;
        return out;
    }

    private read(raw: Json, outer: string[]): Origin {
        const known = this.origins.get(raw);
        if (known) return known;
        const { target, pointers, label, meta, stack } = this.follow(raw, outer);
        if (!isObject(target) || typeof target.type !== 'string') throw new Error(`not a node (it has no type): ${JSON.stringify(raw)?.slice(0, 100)}`);
        const params: Params = {};
        const children: Origin['children'] = [];
        for (const [k, v] of Object.entries(target)) {
            if (k === 'type' || k === 'label' || k === 'meta') continue;
            if (k === 'events' && target.type === 'sequencer') {
                const events = this.follow(v, stack);
                if (!Array.isArray(events.target)) throw new Error("a sequencer's events must be a list");
                for (const e of events.target) {
                    const event = this.follow(e, events.stack);
                    if (!isObject(event.target)) throw new Error('an event must be { time_seconds, node }');
                    children.push({
                        time: checkTime(this.expand(event.target.time_seconds, event.stack)),
                        origin: this.read(event.target.node, event.stack),
                    });
                }
            } else {
                params[k] = this.expand(v, stack);
            }
        }
        const string = (v: Json) => (v === undefined ? undefined : this.expand(v, stack));
        const origin: Origin = { raw, pointers, target, params, label: label ?? string(target.label), meta: meta ?? target.meta, children };
        this.origins.set(raw, origin);
        return origin;
    }

    // -- writing: nodes to JSON

    private write(
        node: PatternNode,
        kept: Set<string>,
        variants: Map<string, Map<string, Variant>>
    ): { json: Json; changed: boolean } {
        const origin = node['origin'];
        const { raw, pointers, target } = origin;
        // (children first, even if nothing changed: they say which definitions are still needed)
        const children = node.children.map((c) => ({ node: c, ...this.write(c, kept, variants) }));
        const eventsChanged =
            children.length !== origin.children.length ||
            children.some((c, i) => {
                const was = origin.children[i]!;
                return c.changed || c.node['origin'] !== was.origin || c.node.time !== was.time;
            });
        const contentChanged = eventsChanged || !equal(origin.params, node.params);
        const named = equal(origin.label, node.label) && equal(origin.meta, node.meta);
        if (!contentChanged && named) {
            pointers.forEach((p) => kept.add(p));
            return { json: raw, changed: false };
        }

        const body = (label: Json, meta: Json): Json => {
            const out: Json = { type: target.type };
            if (label !== undefined) out.label = label;
            if (meta !== undefined) out.meta = meta;
            for (const [k, v] of Object.entries(node.params)) {
                if (v !== undefined) out[k] = has(target, k) ? restore(target[k], origin.params[k], v) : clone(v);
            }
            if (eventsChanged) out.events = children.map((c) => ({ time_seconds: c.node.time, node: c.json }));
            else if (has(target, 'events')) out.events = target.events;
            return out;
        };
        const pointer = pointers.at(-1);
        if (pointer === undefined) return { json: body(node.label, clone(node.meta)), changed: true };

        // a reference can give the node another label or meta, but can't take them away
        const label = node.label === undefined ? undefined : target.label;
        const meta = node.meta === undefined ? undefined : target.meta;
        const use: Json = { $ref: `#${pointer}` };
        if (!equal(node.label, label)) use.label = node.label;
        if (!equal(node.meta, meta)) use.meta = clone(node.meta);
        if (!contentChanged && label === target.label && meta === target.meta) {
            kept.add(pointer);
            return { json: use, changed: true };
        }
        const content = body(label, meta);
        let byContent = variants.get(pointer);
        if (!byContent) variants.set(pointer, (byContent = new Map()));
        const key = JSON.stringify(content);
        let variant = byContent.get(key);
        if (!variant) byContent.set(key, (variant = { id: byContent.size, body: content, uses: [] }));
        use.$ref = `#${pointer}?${variant.id}`;
        variant.uses.push(use);
        return { json: use, changed: true };
    }
}

/** Where the highlighted nodes are in `doc.toJSON()`, as the decoder's instance paths. (Not a method, as it's of no use to people's code.) */
export const highlightedPaths = (doc: PatternDocument): string[] => {
    const highlights = doc['highlights'];
    const paths: string[] = [];
    const visit = (n: PatternNode, path: string) => {
        if (highlights.has(n)) paths.push(path);
        n.children.forEach((c, i) => visit(c, `${path}/events/${i}/node`));
    };
    if (highlights.size) visit(doc.root, '/root');
    return paths;
};
