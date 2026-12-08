/**
 * The code pane's editor: Monaco, with only JavaScript, and completion from
 * the pattern library's own source (patterns.ts). It's large, so import this
 * module lazily.
 */
import * as monaco from 'monaco-editor/editor';
import 'monaco-editor/features/register.all';
import 'monaco-editor/languages/definitions/javascript/register';
import { javascriptDefaults, ScriptTarget } from 'monaco-editor/languages/features/typescript/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import librarySource from './patterns.ts?raw';

export { monaco };

self.MonacoEnvironment = {
    getWorker: (_, label) => (label === 'javascript' || label === 'typescript' ? new TsWorker() : new EditorWorker()),
};

const GLOBALS = `
/** The document being edited */
declare const doc: import('./patterns').PatternDocument;
/** Messages appear below the code */
declare const console: Record<'log' | 'info' | 'warn' | 'error' | 'debug', (...args: any[]) => void>;
`;

javascriptDefaults.setCompilerOptions({
    target: ScriptTarget.ESNext,
    // no "dom": the code runs in a worker, and `document`, `name`, etc. would only get in the way
    lib: ['esnext'],
    allowJs: true,
    checkJs: true,
    strict: true,
    noImplicitAny: false,
    allowNonTsExtensions: true,
});
javascriptDefaults.setDiagnosticsOptions({
    // the code is a function's body, so it may `return` (1108) and `await` (1375, 1378)
    diagnosticCodesToIgnore: [1108, 1375, 1378],
});
javascriptDefaults.setEagerModelSync(true);

/** patterns.ts's ./names, with the names in this document */
const namesSource = (json: unknown): string => {
    const doc = json as { defs?: object; instances?: object } | null;
    const labels = new Set<string>();
    const types = new Set(['sampler', 'sequencer', 'excite', 'org.cochlea.gammatone']);
    const visit = (v: unknown) => {
        if (v === null || typeof v !== 'object') return;
        for (const [k, x] of Object.entries(v)) {
            if (k === 'label' && typeof x === 'string') labels.add(x);
            else if (k !== 'meta') visit(x);
        }
    };
    visit(json);
    // a definition can be a value, such as a URL, as well as a node: both can be named
    const union = (names: Iterable<string>) => [...[...names].slice(0, 500).map((n) => JSON.stringify(n)), '(string & {})'].join(' | ');
    return `
        export type DefName = ${union(Object.keys(doc?.defs ?? {}))};
        export type Label = ${union(labels)};
        export type NodeType = ${union(types)};
        export type InstanceName = ${union(Object.keys(doc?.instances ?? {}))};
    `;
};

/** Completes the names in this document from now on */
export const describeDocument = (json: unknown) =>
    javascriptDefaults.setExtraLibs([
        { content: librarySource, filePath: 'file:///patterns.ts' },
        { content: namesSource(json), filePath: 'file:///names.ts' },
        { content: GLOBALS, filePath: 'file:///globals.d.ts' },
    ]);
