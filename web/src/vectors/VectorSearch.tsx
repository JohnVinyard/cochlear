import type { AnnotationResource, Page, SimilarAnnotationsResource, SoundResource } from '@cochlea/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type ApiError } from '../api';
import { ApiLink, ErrorMessage } from '../components';
import type { Scatter3d, ScatterPoint } from '../elements/scatter-3d';
import '../elements/scatter-3d';
import type { LaneSegment, VectorLane as VectorLaneElement } from '../elements/vector-lane';
import '../elements/vector-lane';
import { SegmentPlayer } from '../audio/segments';
import { pcaColors } from './pca';
import { colourBySound, hex, layOut, Legend, type LegendEntry, type Rgb } from './plot';
import { StarButton } from '../favorites';
import { recordPlay, registerSound } from '../score/store';

/**
 * Vector annotations on the sound page: a lane per vector schema (coloured by
 * principal components), and, for a selected segment, its nearest neighbours
 * (GET /annotations/{id}/similar), laid out in 3-d with t-SNE. Works for any
 * vector schema: each has its own index.
 */

const player = new SegmentPlayer();

/** Longest bit of a search result to play: onset segments are short, but the last one runs to the end */
const MAX_PLAY_SECONDS = 5;

/** Every page of a feed */
const useAll = <T,>(href: string) => {
    const [items, setItems] = useState<T[]>([]);
    const [error, setError] = useState<ApiError | null>(null);
    useEffect(() => {
        let cancelled = false;
        setItems([]);
        (async () => {
            let next: string | undefined = href;
            const all: T[] = [];
            while (next && !cancelled) {
                const page: Page<T> = await api<Page<T>>(next);
                all.push(...page.items);
                next = page.next;
            }
            if (!cancelled) setItems(all);
        })().catch((e) => !cancelled && setError(e));
        return () => {
            cancelled = true;
        };
    }, [href]);
    return { items, error };
};

const VectorLane = ({
    label,
    segments,
    duration,
    audioViewId,
    selected,
    onSelected,
}: {
    label: string;
    segments: LaneSegment[];
    duration: number;
    audioViewId: string;
    selected: number | null;
    onSelected: (id: number, timeStamp?: number) => void;
}) => {
    const ref = useRef<VectorLaneElement | null>(null);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        el.setAttribute('duration', String(duration));
        el.setAttribute('label', label);
        el.setAttribute('for', audioViewId);
        el.segments = segments;
    }, [duration, label, audioViewId, segments]);
    useLayoutEffect(() => {
        if (ref.current) ref.current.selected = selected;
    }, [selected]);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const handler = (e: Event) => {
            const { id, timeStamp } = (e as CustomEvent<{ id: number; timeStamp?: number }>).detail;
            onSelected(id, timeStamp);
        };
        el.addEventListener('segment-selected', handler);
        return () => el.removeEventListener('segment-selected', handler);
    }, [onSelected]);
    return <vector-lane ref={ref} />;
};

/** One lane per vector schema on the sound */
export const VectorLanes = ({
    sound,
    audioViewId,
    selected,
    onSelected,
}: {
    sound: SoundResource;
    audioViewId: string;
    selected: AnnotationResource | null;
    onSelected: (a: AnnotationResource, timeStamp?: number) => void;
}) => {
    const { items, error } = useAll<AnnotationResource>(`${sound.links.annotations!.href}?kind=vector&page_size=500`);
    const lanes = useMemo(() => {
        const bySchema = new Map<string, AnnotationResource[]>();
        for (const a of items) {
            if (a.vector && a.start_seconds !== null && a.duration_seconds !== null) {
                bySchema.set(a.schema, [...(bySchema.get(a.schema) ?? []), a]);
            }
        }
        return [...bySchema].map(([schema, annotations]) => {
            const colours = pcaColors(annotations.map((a) => a.vector!));
            const segments: LaneSegment[] = annotations.map((a, i) => ({
                id: a.id,
                start_seconds: a.start_seconds!,
                duration_seconds: a.duration_seconds!,
                color: colours[i]!,
            }));
            return { schema, annotations, segments };
        });
    }, [items]);
    const byId = useMemo(() => new Map<number, AnnotationResource>(items.map((a) => [a.id, a])), [items]);
    const select = useCallback(
        (id: number, timeStamp?: number) => {
            const a = byId.get(id);
            if (a) onSelected(a, timeStamp);
        },
        [byId, onSelected]
    );

    return (
        <>
            <ErrorMessage error={error} />
            {lanes.map(({ schema, annotations, segments }) => (
                <VectorLane
                    key={schema}
                    label={`${schema} · ${annotations.length} segments, coloured by their principal components`}
                    segments={segments}
                    duration={sound.duration_seconds}
                    audioViewId={audioViewId}
                    selected={selected?.schema === schema ? selected.id : null}
                    onSelected={select}
                />
            ))}
        </>
    );
};

type Result = SimilarAnnotationsResource['items'][number];

const QUERY_COLOUR = hex('#efe4cc');

interface Key {
    colourOf: (r: Result) => Rgb;
    legend: LegendEntry[];
}

const colourKey = (results: Result[], queryId: number): Key => {
    const { colourOf, legend } = colourBySound(results.filter((r) => r.annotation.id !== queryId));
    return {
        colourOf: (r) => (r.annotation.id === queryId ? QUERY_COLOUR : colourOf(r.sound.id)),
        legend: [{ colour: QUERY_COLOUR, label: 'the query segment' }, ...legend],
    };
};

const describe = (r: Result) =>
    `${r.sound.title ?? `sound ${r.sound.id}`} · ${r.annotation.start_seconds!.toFixed(2)}s · distance ${r.distance.toFixed(3)}`;

/** The query segment's neighbours, projected to 3-d with t-SNE */
export const SimilarSegments = ({ query }: { query: AnnotationResource }) => {
    const [limit, setLimit] = useState(200);
    const [otherSounds, setOtherSounds] = useState(false);
    const [results, setResults] = useState<Result[] | null>(null);
    const [error, setError] = useState<ApiError | Error | null>(null);
    const [progress, setProgress] = useState('');
    const [selected, setSelected] = useState<Result | null>(null);
    const plot = useRef<Scatter3d | null>(null);

    // search
    useEffect(() => {
        let cancelled = false;
        setResults(null);
        setSelected(null);
        setError(null);
        setProgress('searching…');
        api<SimilarAnnotationsResource>(
            `/annotations/${query.id}/similar?limit=${limit}${otherSounds ? '&exclude_same_sound=true' : ''}`
        )
            .then((r) => !cancelled && setResults(r.items))
            .catch((e) => !cancelled && setError(e));
        return () => {
            cancelled = true;
        };
    }, [query.id, limit, otherSounds]);

    // plot them
    useEffect(() => {
        const el = plot.current;
        if (!results || !el) return;
        const { colourOf } = colourKey(results, query.id);
        const points: ScatterPoint[] = results.map((r) => ({
            color: colourOf(r),
            label: describe(r),
            size: r.annotation.id === query.id ? 2 : 1,
            group: r.sound.id,
        }));
        el.points = points;
        return layOut(el, results.map((r) => r.annotation.vector!), setProgress, setError);
    }, [results, query.id]);

    const play = useCallback((r: Result, timeStamp?: number) => {
        setSelected(r);
        const start = r.annotation.start_seconds ?? 0;
        const duration = Math.min(r.annotation.duration_seconds ?? MAX_PLAY_SECONDS, MAX_PLAY_SECONDS);
        registerSound(r.sound);
        recordPlay({
            audioUrl: r.sound.audio_url,
            soundId: r.sound.id,
            title: r.sound.title,
            startSeconds: start,
            durationSeconds: duration,
            source: 'similar',
            timeStamp,
        });
        player.play(r.sound.audio_url, start, duration).catch((e) => setError(e));
    }, []);

    useLayoutEffect(() => {
        const el = plot.current;
        if (!el) return;
        const handler = (e: Event) => {
            const { index, timeStamp } = (e as CustomEvent<{ index: number; timeStamp?: number }>).detail;
            const r = results?.[index];
            if (r) play(r, timeStamp);
        };
        el.addEventListener('point-selected', handler);
        return () => el.removeEventListener('point-selected', handler);
    }, [results, play]);

    const sounds = results ? new Set(results.map((r) => r.sound.id)).size : 0;
    const key = useMemo(() => (results ? colourKey(results, query.id) : null), [results, query.id]);
    return (
        <section className="panel">
            <h2>Similar segments</h2>
            <div className="row">
                <label className="inline">
                    Neighbours
                    <select value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
                        {[50, 100, 200, 500].map((n) => (
                            <option key={n}>{n}</option>
                        ))}
                    </select>
                </label>
                <label className="inline">
                    <input type="checkbox" checked={otherSounds} onChange={(e) => setOtherSounds(e.target.checked)} />{' '}
                    other sounds only
                </label>
                <span className="muted">
                    {results && `${results.length} segments from ${sounds} sounds`}
                    {progress && ` · ${progress}`}
                </span>
            </div>
            <ErrorMessage error={error} />
            {key && <Legend entries={key.legend} />}
            <scatter-3d ref={plot} />
            <p className="muted">
                {selected ? (
                    <>
                        <StarButton
                            soundId={selected.sound.id}
                            span={{
                                start_seconds: selected.annotation.start_seconds!,
                                duration_seconds: selected.annotation.duration_seconds!,
                            }}
                        />{' '}
                        ▶ <ApiLink href={selected.sound.links.self!.href}>{selected.sound.title ?? `sound ${selected.sound.id}`}</ApiLink>
                        {` · ${selected.annotation.start_seconds!.toFixed(2)}s – ${(
                            selected.annotation.start_seconds! + selected.annotation.duration_seconds!
                        ).toFixed(2)}s · distance ${selected.distance.toFixed(3)} · `}
                        <button className="link" onClick={() => play(selected)}>
                            play again
                        </button>
                    </>
                ) : (
                    'Drag to orbit, scroll to zoom. Hover a point to highlight its sound; click it to hear its segment.'
                )}
            </p>
        </section>
    );
};
