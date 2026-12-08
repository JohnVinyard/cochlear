import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CodecViewer } from '../elements/codec-viewer';
import '../elements/codec-viewer';
import type { SprsView, SprsViewMode } from '../elements/sprs-view';
import '../elements/sprs-view';

/**
 * A lab (`/labs/codec`, listed on /labs; no sign-in needed) for exploring
 * documents in the experimental cochlea codec (`codec/`).
 */

const EXAMPLES: Record<string, () => Promise<{ default: unknown }>> = {
    drums: () => import('../../../codec/examples/drums.json'),
    gammatones: () => import('../../../codec/examples/gammatones.json'),
    'spring-mass (stateful instruments)': () => import('../../../codec/examples/spring-mass.json'),
    'musicnet 1727 (as gammatones)': () => import('../../../codec/examples/musicnet-1727-gammatones.json'),
};

const Viewer = ({ document, maxDepth }: { document: unknown; maxDepth: number }) => {
    const ref = useRef<CodecViewer | null>(null);
    useLayoutEffect(() => {
        ref.current?.setAttribute('max-depth', String(maxDepth));
    }, [maxDepth]);
    useLayoutEffect(() => {
        if (ref.current && document !== null) ref.current.document = document;
    }, [document]);
    return <codec-viewer ref={ref} />;
};

/** The experimental <sprs-view>, whose own toolbar can change the depth and mode too */
const StructureViewer = ({
    document,
    maxDepth,
    mode,
    onMaxDepth,
    onMode,
}: {
    document: unknown;
    maxDepth: number;
    mode: SprsViewMode;
    onMaxDepth: (n: number) => void;
    onMode: (m: SprsViewMode) => void;
}) => {
    const ref = useRef<SprsView | null>(null);
    useLayoutEffect(() => {
        ref.current?.setAttribute('max-depth', String(maxDepth));
    }, [maxDepth]);
    useLayoutEffect(() => {
        ref.current?.setAttribute('mode', mode);
    }, [mode]);
    useLayoutEffect(() => {
        if (ref.current && document !== null) ref.current.document = document;
    }, [document]);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const depth = (e: Event) => onMaxDepth((e as CustomEvent<{ maxDepth: number }>).detail.maxDepth);
        const changeMode = (e: Event) => onMode((e as CustomEvent<{ mode: SprsViewMode }>).detail.mode);
        el.addEventListener('sprs-depth-changed', depth);
        el.addEventListener('sprs-mode-changed', changeMode);
        return () => {
            el.removeEventListener('sprs-depth-changed', depth);
            el.removeEventListener('sprs-mode-changed', changeMode);
        };
    }, [onMaxDepth, onMode]);
    return <sprs-view ref={ref} />;
};

type ViewerKind = 'classic' | SprsViewMode;

export const CodecLab = () => {
    const [example, setExample] = useState(Object.keys(EXAMPLES)[0]!);
    const [document, setDocument] = useState<unknown>(null);
    const [text, setText] = useState('');
    const [maxDepth, setMaxDepth] = useState(2);
    const [viewer, setViewer] = useState<ViewerKind>('classic');
    const [jsonError, setJsonError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        EXAMPLES[example]!().then(({ default: doc }) => {
            if (cancelled) return;
            setDocument(doc);
            setText(JSON.stringify(doc, null, 2));
            setJsonError(null);
        });
        return () => {
            cancelled = true;
        };
    }, [example]);

    const apply = () => {
        try {
            setDocument(JSON.parse(text));
            setJsonError(null);
        } catch (e) {
            setJsonError((e as Error).message);
        }
    };

    return (
        <main className="page">
            <h1>Codec lab</h1>
            <p className="muted">
                An experimental audio codec whose encoded form is a JSON tree of parameters for a pluggable decoder
                (a sampler, a sequencer, and extensions: a gammatone, and a spring-mass instrument whose instances keep
                ringing between events), decoded by Rust compiled to WebAssembly in an AudioWorklet. See{' '}
                <code>codec/SPEC.md</code>.
            </p>
            <div className="row">
                <label className="inline">
                    Example
                    <select value={example} onChange={(e) => setExample(e.target.value)}>
                        {Object.keys(EXAMPLES).map((k) => (
                            <option key={k}>{k}</option>
                        ))}
                    </select>
                </label>
                <label className="inline" title="Treemap and graph are an experimental viewer, <sprs-view>">
                    Viewer
                    <select value={viewer} onChange={(e) => setViewer(e.target.value as ViewerKind)}>
                        <option value="classic">classic</option>
                        <option value="treemap">treemap (experimental)</option>
                        <option value="graph">graph (experimental)</option>
                    </select>
                </label>
                <label className="inline">
                    Max depth
                    <input
                        type="number"
                        min={0}
                        max={20}
                        value={maxDepth}
                        onChange={(e) => setMaxDepth(Number(e.target.value))}
                        style={{ width: 80 }}
                    />
                </label>
            </div>
            <details className="panel">
                <summary>Edit JSON</summary>
                <textarea
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    spellCheck={false}
                    rows={18}
                    style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: 13 }}
                />
                <div className="row">
                    <button onClick={apply}>Apply</button>
                    {jsonError && <span className="error">{jsonError}</span>}
                </div>
            </details>
            {viewer === 'classic' ? (
                <Viewer document={document} maxDepth={maxDepth} />
            ) : (
                <StructureViewer
                    document={document}
                    maxDepth={maxDepth}
                    mode={viewer}
                    onMaxDepth={setMaxDepth}
                    onMode={setViewer}
                />
            )}
        </main>
    );
};
