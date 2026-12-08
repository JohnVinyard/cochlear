import type { AnnotationResource, SoundResource } from '@cochlea/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { playSound, stopPlaying } from '../audio/playback';
import { ErrorMessage, loadSound, SoundLink, soundTitle } from '../components';
import type { Scatter3d } from '../elements/scatter-3d';
import '../elements/scatter-3d';
import { favoriteKey, spanOf, StarButton, type Span } from '../favorites';
import { recordPlay } from '../score/store';
import { colourBySound, layOut, Legend } from './plot';
import { fetchSpanVector } from './spanVectors';

/**
 * The most recent short favorites, laid out in 3-d by similarity. Favorites
 * can span anything, so each gets the mean of the vectors it overlaps
 * (spanVectors.ts): one request per favorite, hence MAX_FAVORITES.
 */

const VECTOR_SCHEMA = 'segmentbot-chroma-mfcc@1';
const MAX_FAVORITES = 50;
/** Only favorites shorter than this: an average over anything long says little about how it sounds */
const MAX_SECONDS = 5;

interface Candidate {
    favorite: AnnotationResource;
    sound: SoundResource;
    /** What the favorite points at; null for a whole sound */
    span: Span | null;
    /** The time it covers: its span, or all of the sound */
    extent: Span;
}

type Plotted = Candidate & { vector: number[] };

interface Loaded {
    points: Plotted[];
    /** Short enough, but with no vectors to go by */
    withoutVectors: number;
    failed: number;
}

/** The newest favorites short enough to plot, each sound or segment once */
const candidates = async (favorites: AnnotationResource[]): Promise<Candidate[]> => {
    const seen = new Set<string>();
    const all = await Promise.all(
        favorites.map(async (favorite): Promise<Candidate | null> => {
            const span = spanOf(favorite);
            if (span && span.duration_seconds >= MAX_SECONDS) return null;
            // whole sounds count too, if they're short
            const sound = await loadSound(favorite.links.sound!.href).catch(() => null);
            if (!sound) return null;
            const extent = span ?? { start_seconds: 0, duration_seconds: sound.duration_seconds };
            return extent.duration_seconds < MAX_SECONDS ? { favorite, sound, span, extent } : null;
        })
    );
    return all
        .filter((c): c is Candidate => {
            if (!c) return false;
            const key = favoriteKey(c.sound.id, c.span);
            return !seen.has(key) && !!seen.add(key);
        })
        .slice(0, MAX_FAVORITES);
};

const describeSpan = (span: Span | null) =>
    span
        ? `${span.start_seconds.toFixed(2)}s – ${(span.start_seconds + span.duration_seconds).toFixed(2)}s`
        : 'whole sound';

export const FavoritesPlot = ({ favorites }: { favorites: AnnotationResource[] }) => {
    const [loaded, setLoaded] = useState<Loaded | null>(null);
    const [progress, setProgress] = useState('');
    const [error, setError] = useState<Error | null>(null);
    const [selected, setSelected] = useState<Plotted | null>(null);
    const plot = useRef<Scatter3d | null>(null);
    // so that starring or unstarring one favorite doesn't fetch the others' vectors again
    const vectors = useRef(new Map<string, number[]>());

    useEffect(() => {
        let cancelled = false;
        setProgress('loading…');
        (async () => {
            const chosen = await candidates(favorites);
            if (cancelled) return;
            const results = await Promise.allSettled(
                chosen.map(async (c) => {
                    const key = favoriteKey(c.sound.id, c.span);
                    const vector =
                        vectors.current.get(key) ?? (await fetchSpanVector(c.sound.id, c.extent, VECTOR_SCHEMA));
                    if (vector) vectors.current.set(key, vector);
                    return vector && { ...c, vector };
                })
            );
            if (cancelled) return;
            const done = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
            const points = done.filter((p) => p !== null);
            setSelected(null);
            setError(null);
            setLoaded({ points, withoutVectors: done.length - points.length, failed: results.length - done.length });
        })().catch((e) => !cancelled && setError(e));
        return () => {
            cancelled = true;
        };
    }, [favorites]);

    const key = useMemo(() => colourBySound(loaded?.points ?? []), [loaded]);

    useEffect(() => {
        const el = plot.current;
        if (!loaded || !el) return;
        el.points = loaded.points.map((p) => ({
            color: key.colourOf(p.sound.id),
            label: `${soundTitle(p.sound)} · ${describeSpan(p.span)}`,
            group: p.sound.id,
        }));
        return layOut(el, loaded.points.map((p) => p.vector), setProgress, setError);
    }, [loaded, key]);

    // leaving the page stops it
    useEffect(() => stopPlaying, []);

    const play = useCallback((p: Plotted, timeStamp?: number) => {
        setSelected(p);
        setError(null);
        recordPlay({
            audioUrl: p.sound.audio_url,
            soundId: p.sound.id,
            title: p.sound.title,
            startSeconds: p.extent.start_seconds,
            durationSeconds: p.extent.duration_seconds,
            source: 'annotation',
            timeStamp,
        });
        playSound(p.sound, p.span).catch(setError);
    }, []);

    useLayoutEffect(() => {
        const el = plot.current;
        if (!el) return;
        const handler = (e: Event) => {
            const { index, timeStamp } = (e as CustomEvent<{ index: number; timeStamp?: number }>).detail;
            const p = loaded?.points[index];
            if (p) play(p, timeStamp);
        };
        el.addEventListener('point-selected', handler);
        return () => el.removeEventListener('point-selected', handler);
    }, [loaded, play]);

    const status = [
        loaded && `${loaded.points.length} plotted`,
        loaded?.withoutVectors && `${loaded.withoutVectors} without ${VECTOR_SCHEMA} vectors`,
        loaded?.failed && `${loaded.failed} couldn't be loaded`,
        progress,
    ].filter(Boolean);

    return (
        <section className="panel">
            <h2>By similarity</h2>
            <p className="muted">
                Your {MAX_FAVORITES} most recent favorites shorter than {MAX_SECONDS} seconds; ones that sound alike are
                close together.
            </p>
            <p className="muted">{status.join(' · ')}</p>
            <ErrorMessage error={error} />
            <Legend entries={key.legend} />
            <scatter-3d ref={plot} />
            <p className="muted">
                {selected ? (
                    <>
                        <StarButton soundId={selected.sound.id} span={selected.span} /> ▶{' '}
                        <SoundLink href={selected.sound.links.self!.href} id={selected.sound.id} sound={selected.sound} />
                        {` · ${describeSpan(selected.span)} · `}
                        <button className="link" onClick={(e) => play(selected, e.timeStamp)}>
                            play again
                        </button>
                    </>
                ) : (
                    'Drag to orbit, scroll to zoom. Hover a point to highlight its sound; click it to hear it.'
                )}
            </p>
        </section>
    );
};
