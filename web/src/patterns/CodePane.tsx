import { useCallback, useEffect, useRef, useState } from 'react';
import { describeDocument, monaco } from './editor';
import { runPatternCode, type RunResult } from './run';
import { SNIPPETS } from './snippets';

/**
 * Code that selects and edits a codec document's nodes (patterns.ts), with
 * completion. Import it lazily: it brings the editor with it.
 */

const count = (n: number, noun: string) => `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;

const summary = ({ nodes, highlighted }: Extract<RunResult, { ok: true }>) =>
    [
        nodes.before === nodes.after ? count(nodes.after, 'node') : `${nodes.before.toLocaleString('en')} → ${count(nodes.after, 'node')}`,
        ...(highlighted.length ? [`${highlighted.length.toLocaleString('en')} highlighted`] : []),
    ].join(', ');

const CodePane = ({
    document,
    edited,
    onResult,
    onReset,
    onKeep,
}: {
    /** What the code starts from, every time it runs */
    document: unknown;
    /** Whether a result is being shown, rather than `document` */
    edited: boolean;
    onResult: (result: Extract<RunResult, { ok: true }>) => void;
    onReset: () => void;
    /** Makes the result what the code starts from */
    onKeep: () => void;
}) => {
    const host = useRef<HTMLDivElement | null>(null);
    const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
    const running = useRef<AbortController | null>(null);
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<RunResult | null>(null);

    const cancel = useCallback(() => {
        running.current?.abort();
        running.current = null;
        setBusy(false);
    }, []);

    const run = async () => {
        cancel();
        const controller = (running.current = new AbortController());
        setBusy(true);
        try {
            const r = await runPatternCode({ code: editor.current!.getValue(), document }, controller.signal);
            setResult(r);
            if (r.ok) onResult(r);
        } catch (e) {
            // a newer run, or another document, took over
            if (!controller.signal.aborted) throw e;
            return;
        }
        setBusy(false);
    };
    // the editor's key binding is made once, but must run the latest
    const latestRun = useRef(run);
    useEffect(() => {
        latestRun.current = run;
    });

    useEffect(() => {
        const model = monaco.editor.createModel(Object.values(SNIPPETS)[0]!, 'javascript', monaco.Uri.parse('file:///code.js'));
        const e = monaco.editor.create(host.current!, {
            model,
            // dark, whatever the site's theme is
            theme: 'vs-dark',
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            fontSize: 13,
            tabSize: 4,
            // names are completed inside quotes: n.def === '…'
            quickSuggestions: { other: true, strings: true, comments: false },
            // not cut off by the panel's edge
            fixedOverflowWidgets: true,
            ariaLabel: 'Code that edits the document',
        });
        e.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => void latestRun.current());
        // JavaScript's completion only opens by itself after a "."
        e.onDidChangeModelContent(({ changes, isUndoing, isRedoing }) => {
            // (a typed quote may arrive with its closing one)
            const typed = changes.length === 1 && /^(['"`])\1?$/.test(changes[0]!.text);
            if (typed && !isUndoing && !isRedoing) e.trigger('quote', 'editor.action.triggerSuggest', {});
        });
        editor.current = e;
        return () => {
            running.current?.abort();
            e.dispose();
            model.dispose();
        };
    }, []);

    useEffect(() => {
        describeDocument(document);
        cancel();
        setResult(null);
    }, [document, cancel]);

    const load = (name: string) => {
        const e = editor.current!;
        // as an edit, so it can be undone
        e.pushUndoStop();
        e.executeEdits('snippet', [{ range: e.getModel()!.getFullModelRange(), text: SNIPPETS[name]! }]);
        e.pushUndoStop();
        e.focus();
    };

    return (
        <>
            <div ref={host} style={{ height: 240, border: '1px solid var(--border)' }} />
            <div className="row" style={{ marginTop: 'var(--space-sm)' }}>
                <button onClick={run} disabled={document === null} title="Ctrl/⌘ + Enter">
                    Run
                </button>
                <button className="secondary" onClick={onKeep} disabled={!edited} title="Run the next code on this result">
                    Keep changes
                </button>
                <button
                    className="secondary"
                    disabled={!edited}
                    onClick={() => {
                        cancel();
                        setResult(null);
                        onReset();
                    }}
                >
                    Reset
                </button>
                <select value="" onChange={(e) => load(e.target.value)} aria-label="Replace the code with an example" style={{ width: 'auto' }}>
                    <option value="" disabled>
                        Examples…
                    </option>
                    {Object.keys(SNIPPETS).map((name) => (
                        <option key={name}>{name}</option>
                    ))}
                </select>
                <span role="status" className="muted">
                    {busy ? 'Running…' : result?.ok ? `Done: ${summary(result)}` : ''}
                </span>
            </div>
            {result && !result.ok && (
                <p className="error" role="alert">
                    {result.line !== null && `Line ${result.line}: `}
                    {result.message}
                </p>
            )}
            {!!result?.logs.length && <pre style={{ maxHeight: 200 }}>{result.logs.join('\n')}</pre>}
        </>
    );
};

export default CodePane;
