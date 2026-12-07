import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { AudioViewElement } from './web-components';

export interface AudioViewProps {
    id?: string;
    src: string;
    height?: number;
    samples?: number;
    scale?: number;
    view?: 'time-series' | 'spectrogram';
    controls?: boolean;
    color?: string;
    onPlayed?: (e: CustomEvent<{ url: string; startSeconds: number; durationSeconds: number }>) => void;
}

/**
 * Plays exactly [start, start + duration) of a sound in an `<audio-view>`.
 *
 * Works around `<audio-view>` (web-components 0.0.102) ignoring
 * `playAudio`'s duration once it has rendered: it plays to the end of the
 * visible view (`currentEndTimeSeconds`) instead, i.e. usually to the end of
 * the sound. `playAudio` reads that field synchronously, before its first
 * `await`, so clearing it for the call (and restoring it straight after)
 * makes it use our duration, and leaves the element's own click-to-play
 * as it was. Remove this once web-components prefers an explicit duration.
 */
export const playSpan = (
    el: AudioViewElement,
    url: string,
    startSeconds: number,
    durationSeconds: number,
    /** The triggering DOM event's timeStamp: <audio-view> reports it with the play (see score/store.ts) */
    timeStamp = performance.now()
) => {
    const view = el as AudioViewElement & { currentEndTimeSeconds?: number | null };
    const end = view.currentEndTimeSeconds;
    view.currentEndTimeSeconds = null;
    try {
        el.playAudio(url, startSeconds, durationSeconds, timeStamp);
    } finally {
        view.currentEndTimeSeconds = end;
    }
};

/**
 * `<audio-view>` has no styling hooks (its background is a fixed gradient), and
 * rewrites its shadow root's contents on every render. A stylesheet adopted by
 * the shadow root survives that, and comes after the element's own.
 */
const artField = new CSSStyleSheet();
artField.replaceSync(`
    .audio-view-container { background: var(--pine); border-color: var(--border); }
    .audio-view-button { background-color: var(--paper); color: var(--ink); border-radius: var(--radius);
                         font: 700 13px/1.5 var(--font-sans); font-stretch: var(--stretch-display); text-transform: uppercase; }
    .audio-view-button:hover { background-color: var(--ink); color: var(--paper); }
    .audio-view-playhead { background-color: var(--saffron); box-shadow: none; }
    .audio-view-loading { color: var(--paper); font-family: var(--font-sans); }
    .audio-view-loading-track { background-color: rgba(255, 255, 255, 0.25); }
    .audio-view-loading-bar { background-color: var(--blush); }
`);
/** The waveform, on pine: --blush (the attribute goes to a canvas, which can't read custom properties) */
const WAVEFORM = '#f2a3b8';

/**
 * Wraps `<audio-view>`.
 *
 * React 19 assigns *properties* (not attributes) on custom elements when the
 * element defines a property of that name.  `<audio-view>` declares `src`,
 * `height`, etc. as properties, but only reacts to *attribute* changes, so
 * `<audio-view src={...}>` would silently never load.  This wrapper sets
 * attributes explicitly instead.
 */
export const AudioView = forwardRef<AudioViewElement | null, AudioViewProps>(function AudioView(
    { id, src, height = 200, samples = 4096, scale = 1, view = 'time-series', controls = true, color = WAVEFORM, onPlayed },
    forwardedRef
) {
    const ref = useRef<AudioViewElement | null>(null);
    useImperativeHandle(forwardedRef, () => ref.current!, []);

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        // the element uses an existing shadow root, if it has one
        const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
        if (!root.adoptedStyleSheets.includes(artField)) root.adoptedStyleSheets.push(artField);
        const attrs: Record<string, string> = {
            src,
            height: String(height),
            samples: String(samples),
            scale: String(scale),
            view,
            controls: controls ? '' : 'false',
            color,
        };
        for (const [name, value] of Object.entries(attrs)) {
            if (el.getAttribute(name) !== value) el.setAttribute(name, value);
        }
    }, [src, height, samples, scale, view, controls, color]);

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el || !onPlayed) return;
        el.addEventListener('audio-view-played', onPlayed);
        return () => el.removeEventListener('audio-view-played', onPlayed);
    }, [onPlayed]);

    // a wrapping div, because <audio-view> measures its parent's width
    return (
        <div style={{ width: '100%' }}>
            <audio-view ref={ref} id={id} />
        </div>
    );
});
