/** What the 3-d plots of vectors share: colours by sound, their legend, and the t-SNE layout */
import type { Scatter3d } from '../elements/scatter-3d';

export type Rgb = [number, number, number];
export const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;

/**
 * Colour by sound, for the dark plot. In a scatterplot any two colours can
 * end up side by side, and only three categorical colours stay distinct for
 * every pair (colour-blind readers included; validated against #1d1b19), so
 * the three sounds with the most points get them, and the rest are "other".
 * Hovering a point highlights its whole sound, which identifies the rest.
 */
const SOUND_COLOURS = ['#3d94c4', '#e4482a', '#2f9a64'].map(hex);
const OTHER_COLOUR = hex('#6e675b');

export interface LegendEntry {
    colour: Rgb;
    label: string;
}

interface PlottedSound {
    id: number;
    title: string | null;
}

/** `distance` breaks ties between sounds with as many points: the nearer first (without it, the earlier in `points`) */
export const colourBySound = (points: { sound: PlottedSound; distance?: number }[]) => {
    const bySound = new Map<number, { sound: PlottedSound; count: number; nearest: number }>();
    for (const { sound, distance = 0 } of points) {
        const e = bySound.get(sound.id) ?? { sound, count: 0, nearest: Infinity };
        e.count++;
        e.nearest = Math.min(e.nearest, distance);
        bySound.set(sound.id, e);
    }
    const ranked = [...bySound.values()].sort((a, b) => b.count - a.count || a.nearest - b.nearest);
    const top = ranked.slice(0, SOUND_COLOURS.length);
    const others = ranked.slice(SOUND_COLOURS.length);
    const coloured = new Map(top.map((e, i) => [e.sound.id, SOUND_COLOURS[i]!]));
    const legend: LegendEntry[] = top.map((e) => ({
        colour: coloured.get(e.sound.id)!,
        label: `${e.sound.title ?? `sound ${e.sound.id}`} (${e.count})`,
    }));
    if (others.length) {
        legend.push({
            colour: OTHER_COLOUR,
            label: `${others.length} other sound${others.length === 1 ? '' : 's'} (${others.reduce((n, e) => n + e.count, 0)})`,
        });
    }
    return { colourOf: (soundId: number): Rgb => coloured.get(soundId) ?? OTHER_COLOUR, legend };
};

export const Legend = ({ entries }: { entries: LegendEntry[] }) => (
    <ul className="legend">
        {entries.map(({ colour, label }, i) => (
            <li key={i}>
                <span className="swatch" style={{ background: `rgb(${colour.join(',')})` }} />
                {label}
            </li>
        ))}
    </ul>
);

/**
 * Lays the plot's points out with t-SNE, in a worker, streaming positions into
 * the plot as the layout settles. Set `el.points` first. Returns how to cancel it.
 */
export const layOut = (
    el: Scatter3d,
    vectors: number[][],
    onProgress: (progress: string) => void,
    onError: (error: Error) => void
): (() => void) => {
    if (vectors.length < 2) {
        onProgress('');
        return () => undefined;
    }
    const worker = new Worker(new URL('./tsne.worker.ts', import.meta.url), { type: 'module' });
    const iterations = 1000;
    onProgress(`t-SNE: 0/${iterations}`);
    worker.onmessage = (e: MessageEvent<{ positions: Float32Array; iteration: number; done: boolean }>) => {
        el.positions = e.data.positions;
        onProgress(e.data.done ? '' : `t-SNE: ${e.data.iteration}/${iterations}`);
    };
    worker.onerror = (e) => onError(new Error(`t-SNE failed: ${e.message}`));
    worker.postMessage({ vectors, iterations, every: 10 });
    return () => worker.terminate();
};
