/**
 * How <codec-viewer> tells a document's events (its leaf nodes) apart, per
 * node type: a module registers a strategy for its own nodes. A strategy is
 * one of
 *
 *   categorical   a key per event (e.g. a sampler's sample); each key gets its own color
 *   continuous    a number per event (e.g. a gammatone's frequency), drawn on a color ramp
 *
 * Types without a strategy get one color per type. Strategies see the node's
 * JSON (where it's defined, after `$ref`s) and can resolve references in it.
 */
import type { NodeLayout } from '../codec/runtime';

export interface EventContext {
    node: NodeLayout;
    /** The node's own JSON */
    json: Record<string, unknown>;
    /** A value with any `{ "$ref": "#/..." }` followed (within the document) */
    resolve(value: unknown): unknown;
}

export interface CategoricalStrategy {
    kind: 'categorical';
    /** What groups the event with others that should look alike, or null if nothing does */
    key(ctx: EventContext): string | null;
    /** The group's name in the legend (default: the key) */
    describe?(key: string, ctx: EventContext): string;
    /** What the legend calls the groups, e.g. "samples" */
    noun?: string;
}

export interface ContinuousStrategy {
    kind: 'continuous';
    value(ctx: EventContext): number | null;
    scale?: 'linear' | 'log';
    /** A value, for the legend, e.g. "440 Hz" */
    format(value: number): string;
}

export type EventStrategy = CategoricalStrategy | ContinuousStrategy;

const strategies = new Map<string, EventStrategy>();

export const registerEventStrategy = (type: string, strategy: EventStrategy) => strategies.set(type, strategy);
export const eventStrategy = (type: string): EventStrategy | undefined => strategies.get(type);

// -- colors -------------------------------------------------------------------

/** Distinct in both themes; after these, hues continue around the golden angle */
const CATEGORICAL = ['#3b6fe0', '#d9822b', '#2f9e72', '#c9453a', '#b04ad0', '#3aa6b9', '#9a7b20', '#d4589a', '#6b8e23', '#7a6ff0'];

export const categoricalColor = (i: number): string =>
    CATEGORICAL[i] ?? `hsl(${Math.round((i * 137.508) % 360)} 60% 52%)`;

/** 0..1, violet (low) to orange (high) */
export const rampColor = (f: number): string => {
    const t = Math.min(Math.max(f, 0), 1);
    return `hsl(${Math.round(265 - t * 240)} 70% ${Math.round(48 + t * 6)}%)`;
};

export const RAMP_CSS = `linear-gradient(to right, ${[0, 0.25, 0.5, 0.75, 1].map(rampColor).join(', ')})`;

// -- built-in strategies ----------------------------------------------------------

const fileName = (uri: string): string => {
    if (uri.startsWith('data:')) return `data:${uri.slice(5, uri.search(/[;,]/)) || 'data'} (${(uri.length / 1024).toFixed(1)} KB)`;
    try {
        const u = new URL(uri, location.href);
        return decodeURIComponent(u.pathname.split('/').pop() || u.host);
    } catch {
        return uri;
    }
};

const refOf = (v: unknown): string | null =>
    v && typeof v === 'object' && typeof (v as { $ref?: unknown }).$ref === 'string' ? (v as { $ref: string }).$ref : null;

/** A color per sample: the same sound, sliced or not, envelope or not */
registerEventStrategy('sampler', {
    kind: 'categorical',
    noun: 'samples',
    key: ({ json, resolve }) => {
        const url = resolve(json.url);
        return typeof url === 'string' ? url : null;
    },
    // a sample defined once, by name, is called that; otherwise by its file
    describe: (key, { json }) => refOf(json.url)?.replace(/^#\/defs\//, '') ?? fileName(key),
});

/** Low to high frequency */
registerEventStrategy('org.cochlea.gammatone', {
    kind: 'continuous',
    scale: 'log',
    value: ({ json, resolve }) => {
        const f = resolve(json.center_frequency);
        return typeof f === 'number' && f > 0 ? f : null;
    },
    format: (hz) => (hz >= 1000 ? `${Number((hz / 1000).toPrecision(3))} kHz` : `${Math.round(hz)} Hz`),
});
