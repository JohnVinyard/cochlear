/**
 * Runs someone's code on a document, off the page's thread (so code that never
 * finishes can be stopped: see run.ts). One worker per run.
 *
 * The code is the body of an async function, so it can `await`. It sees `doc`
 * (a PatternDocument) and a `console` whose messages go to the code pane.
 */
import { highlightedPaths, PatternDocument } from './patterns';
import type { RunRequest, RunResult } from './run';

const MAX_LOG_LINES = 200;
const SOURCE_NAME = 'pattern-code.js';
/** Lines that `new AsyncFunction` puts before the code */
const HEADER_LINES = 2;

const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;

const show = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return String(v);
    try {
        // a node's parent, and so on, would go round in circles
        return JSON.stringify(v, (k, x) => (k === 'parent' || k === 'doc' || k === 'origin' ? undefined : x)) ?? String(v);
    } catch {
        return String(v);
    }
};

const lineOf = (e: unknown): number | null => {
    const match = new RegExp(`${SOURCE_NAME}:(\\d+)`).exec((e as Error)?.stack ?? '');
    return match ? Number(match[1]) - HEADER_LINES : null;
};

const run = async ({ code, document }: RunRequest): Promise<RunResult> => {
    const logs: string[] = [];
    const log = (...args: unknown[]) => {
        if (logs.length < MAX_LOG_LINES) logs.push(args.map(show).join(' '));
        else if (logs.length === MAX_LOG_LINES) logs.push('…');
    };
    try {
        const doc = new PatternDocument(document);
        const before = doc.select().length;
        const fn = new AsyncFunction('doc', 'console', `${code}\n//# sourceURL=${SOURCE_NAME}`);
        await fn(doc, { log, info: log, warn: log, error: log, debug: log });
        return { ok: true, document: doc.toJSON(), highlighted: highlightedPaths(doc), nodes: { before, after: doc.select().length }, logs };
    } catch (e) {
        return { ok: false, message: e instanceof Error ? `${e.name}: ${e.message}` : String(e), line: lineOf(e), logs };
    }
};

self.onmessage = async (e: MessageEvent<RunRequest>) => self.postMessage(await run(e.data));
