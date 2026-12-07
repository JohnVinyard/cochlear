import { LICENSE_TYPES, SPRS_MIME_TYPE, type AnnotationResource, type Link, type Page, type SoundResource } from '@cochlea/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError, appPath, follow, useFeed, useResource } from '../api';
import { AnnotationTable, ApiLink, ErrorMessage, LicenseBadge, LoadMore } from '../components';
import { AnnotationTimeline } from '../elements/AnnotationTimeline';
import { AudioView, playSpan } from '../elements/AudioView';
import { SoundTimeseries } from '../elements/TimeseriesViews';
import { SimilarSegments, VectorLanes } from '../vectors/VectorSearch';
import { codecDocumentUrl, codecFormatUrls, probeCodecDocument, useRenderedAudio } from '../codec/sounds';
import type { CodecViewer } from '../elements/codec-viewer';
import '../elements/codec-viewer';
import type { SprsView, SprsViewMode } from '../elements/sprs-view';
import '../elements/sprs-view';
import { StarButton } from '../favorites';
import { announceSource, registerSound } from '../score/store';
import type { AudioViewElement } from '../elements/web-components';

export const SoundsPage = () => {
    const { userId } = useParams();
    const feed = useFeed<SoundResource>(userId ? `/users/${userId}/sounds` : '/sounds');
    return (
        <>
            <h1>{userId ? `Sounds by user ${userId}` : 'Sounds'}</h1>
            {!userId && <CreateSound />}
            <ErrorMessage error={feed.error} />
            <table>
                <thead>
                    <tr><th /><th>id</th><th>title</th><th>duration</th><th>license</th><th>audio</th><th>by</th></tr>
                </thead>
                <tbody>
                    {feed.items.map((s) => (
                        <tr key={s.id}>
                            <td><StarButton soundId={s.id} /></td>
                            <td><ApiLink href={s.links.self!.href}>{s.id}</ApiLink></td>
                            <td><ApiLink href={s.links.self!.href}>{s.title ?? <em>untitled</em>}</ApiLink></td>
                            <td>{s.duration_seconds.toFixed(2)}s</td>
                            <td><LicenseBadge license={s.license_type} compact /></td>
                            <td className="truncate"><a href={s.audio_url}>{s.audio_url}</a></td>
                            <td className="nowrap"><ApiLink href={s.links.created_by!.href}>user {s.created_by}</ApiLink></td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <LoadMore hasMore={feed.hasMore} loadMore={feed.loadMore} />
        </>
    );
};

/** Reads an audio file's duration in the browser */
const probeDuration = (url: string) =>
    new Promise<number>((resolve, reject) => {
        const audio = new Audio();
        audio.preload = 'metadata';
        audio.onloadedmetadata = () => resolve(audio.duration);
        audio.onerror = () => reject(new Error('Could not load audio to determine its duration'));
        audio.src = url;
    });

const CreateSound = () => {
    const navigate = useNavigate();
    const [form, setForm] = useState({ audio_url: '', title: '', info_url: '', license_type: LICENSE_TYPES[0] as string, duration_seconds: '' });
    const [error, setError] = useState<Error | null>(null);
    const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
        setForm((f) => ({ ...f, [k]: e.target.value }));

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        try {
            // a codec document is laid out to find its duration, and described by a format
            const codec = await probeCodecDocument(form.audio_url).catch(() => null);
            const duration = form.duration_seconds
                ? Number(form.duration_seconds)
                : (codec?.durationSeconds ?? (await probeDuration(form.audio_url)));
            const formats = codec
                ? [
                      {
                          url: form.audio_url,
                          mime_type: SPRS_MIME_TYPE,
                          metadata: {
                              ...(typeof codec.document.version === 'string' ? { version: codec.document.version } : {}),
                              ...(codec.document.requires ? { requires: codec.document.requires } : {}),
                          },
                      },
                  ]
                : [];
            const sound = await api<SoundResource>('/sounds', {
                method: 'POST',
                body: {
                    audio_url: form.audio_url,
                    title: form.title || null,
                    info_url: form.info_url || null,
                    license_type: form.license_type,
                    duration_seconds: duration,
                    formats,
                },
            });
            navigate(appPath(sound.links.self!.href));
        } catch (err) {
            setError(err as Error);
        }
    };

    return (
        <details className="panel">
            <summary>Register a sound</summary>
            <form onSubmit={submit} className="stack">
                <label>Audio URL <input type="url" required value={form.audio_url} onChange={set('audio_url')} /></label>
                <label>Title <input value={form.title} onChange={set('title')} /></label>
                <label>Info URL <input type="url" value={form.info_url} onChange={set('info_url')} /></label>
                <label>License
                    <select value={form.license_type} onChange={set('license_type')}>
                        {LICENSE_TYPES.map((l) => <option key={l} value={l}>{l}</option>)}
                    </select>
                </label>
                <label>Duration (seconds; detected from the audio if blank)
                    <input type="number" step="any" min="0" value={form.duration_seconds} onChange={set('duration_seconds')} />
                </label>
                <button type="submit">Register</button>
                <ErrorMessage error={error} />
            </form>
        </details>
    );
};

type View = 'codec' | 'time-series' | 'spectrogram';

export const SoundPage = () => {
    const { soundId } = useParams();
    const sound = useResource<SoundResource>(`/sounds/${soundId}`);
    const annotations = useFeed<AnnotationResource>(`/sounds/${soundId}/annotations?page_size=500`);
    const audioView = useRef<AudioViewElement | null>(null);
    const codecViewer = useRef<CodecViewer | null>(null);
    const structureView = useRef<SprsView | null>(null);
    /** Which viewer shows a codec document: the classic one, or the experimental <sprs-view> */
    const [codecViewerKind, setCodecViewerKind] = useState<'classic' | SprsViewMode>('classic');
    const [chosenView, setView] = useState<View | null>(null);
    const [query, setQuery] = useState<AnnotationResource | null>(null);
    const [chosenCodecUrl, setCodecUrl] = useState<string | null>(null);

    // a sound whose audio is a codec document is shown as one, and rendered for a waveform or spectrogram
    const codecUrl = sound.data ? codecDocumentUrl(sound.data) : null;
    // any of its formats that's a codec document can be shown in the codec viewer (its own audio, by default)
    const codecUrls = sound.data ? codecFormatUrls(sound.data) : [];
    const viewerUrl = chosenCodecUrl && codecUrls.includes(chosenCodecUrl) ? chosenCodecUrl : (codecUrls[0] ?? null);
    const view: View = chosenView ?? (codecUrl ? 'codec' : 'time-series');
    const rendered = useRenderedAudio(codecUrl, view !== 'codec');
    const audioSrc = codecUrl ? rendered.url : (sound.data?.audio_url ?? null);

    // <sprs-view>'s own toolbar can switch its mode: keep the picker in step
    useEffect(() => {
        const el = structureView.current;
        if (!el) return;
        const onMode = (e: Event) => setCodecViewerKind((e as CustomEvent<{ mode: SprsViewMode }>).detail.mode);
        el.addEventListener('sprs-mode-changed', onMode);
        return () => el.removeEventListener('sprs-mode-changed', onMode);
    }, [codecViewerKind, chosenView, sound.data]);

    // so the score can name what's played here
    useEffect(() => {
        if (sound.data) registerSound(sound.data);
    }, [sound.data]);

    /** Plays a span: in the codec viewer, or the audio view */
    const playRange = useCallback(
        (start: number, duration: number, source: 'annotation' | 'feature', timeStamp?: number) => {
            if (view === 'codec') {
                const viewer = codecViewerKind === 'classic' ? codecViewer.current : structureView.current;
                void viewer?.play(undefined, start, start + duration);
            } else if (audioView.current && audioSrc) {
                announceSource(source);
                playSpan(audioView.current, audioSrc, start, duration, timeStamp);
            }
        },
        [view, audioSrc, codecViewerKind]
    );

    const play = useCallback(
        (a: AnnotationResource, timeStamp?: number) => {
            // just the annotation's span, not on to the end of the sound
            if (a.start_seconds !== null && a.duration_seconds !== null) {
                playRange(a.start_seconds, a.duration_seconds, 'annotation', timeStamp);
            }
        },
        [playRange]
    );

    const playFrom = useCallback(
        (seconds: number, timeStamp?: number) => {
            if (sound.data) {
                const start = Math.max(0, seconds);
                playRange(start, sound.data.duration_seconds - start, 'feature', timeStamp);
            }
        },
        [sound.data, playRange]
    );

    const search = useCallback(
        (a: AnnotationResource, timeStamp?: number) => {
            setQuery(a);
            play(a, timeStamp);
        },
        [play]
    );

    if (sound.error) return <ErrorMessage error={sound.error} />;
    if (!sound.data) return <p>Loading…</p>;
    const s = sound.data;

    const remove = async () => {
        if (!confirm('Delete this sound?')) return;
        await follow(s.links.delete!);
        history.back();
    };

    return (
        <>
            <h1>
                <StarButton soundId={s.id} /> {s.title ?? `Sound ${s.id}`}
            </h1>
            <p className="muted">
                {s.duration_seconds.toFixed(2)}s · <LicenseBadge license={s.license_type} />
                {s.info_url && <> · <a href={s.info_url}>info</a></>} · added by <ApiLink href={s.links.created_by!.href}>user {s.created_by}</ApiLink>
                {s.links.delete && <> · <button className="link danger" onClick={remove}>delete</button></>}
            </p>
            <SoundFormats
                sound={s}
                shownCodecUrl={view === 'codec' ? viewerUrl : null}
                onShowCodec={(url) => {
                    setCodecUrl(url);
                    setView('codec');
                }}
            />
            <div className="row">
                {viewerUrl && (
                    <button className={view === 'codec' ? '' : 'secondary'} onClick={() => setView('codec')}
                        title={codecUrl ? 'The sound is a cochlea codec document' : 'The sound is also encoded as a cochlea codec document'}>Codec</button>
                )}
                <button className={view === 'time-series' ? '' : 'secondary'} onClick={() => setView('time-series')}
                    title={codecUrl ? 'Renders the document to audio, in the browser' : undefined}>Waveform</button>
                <button className={view === 'spectrogram' ? '' : 'secondary'} onClick={() => setView('spectrogram')}
                    title={codecUrl ? 'Renders the document to audio, in the browser' : undefined}>Spectrogram</button>
                {view === 'codec' && viewerUrl && (
                    <label className="inline" title="Treemap and graph are an experimental viewer, <sprs-view>">
                        Viewer
                        <select value={codecViewerKind} onChange={(e) => setCodecViewerKind(e.target.value as 'classic' | SprsViewMode)}>
                            <option value="classic">classic</option>
                            <option value="treemap">treemap (experimental)</option>
                            <option value="graph">graph (experimental)</option>
                        </select>
                    </label>
                )}
            </div>
            {view === 'codec' && viewerUrl && codecViewerKind !== 'classic' ? (
                <sprs-view ref={structureView} src={viewerUrl} mode={codecViewerKind} max-depth="2" height="480" />
            ) : view === 'codec' && viewerUrl ? (
                <codec-viewer ref={codecViewer} src={viewerUrl} max-depth="1" timeline-height="320" />
            ) : audioSrc ? (
                <AudioView id={`audio-view-${s.id}`} ref={audioView} src={audioSrc} view={view === 'codec' ? 'time-series' : view} />
            ) : rendered.error ? (
                <ErrorMessage error={rendered.error} />
            ) : (
                <p className="muted">Rendering the document to audio…</p>
            )}
            <SoundTimeseries sound={s} audioViewId={`audio-view-${s.id}`} onSelected={playFrom} />
            <VectorLanes sound={s} audioViewId={`audio-view-${s.id}`} selected={query} onSelected={search} />
            <AnnotationTimeline
                duration={s.duration_seconds}
                annotations={annotations.items}
                audioViewId={`audio-view-${s.id}`}
                onSelected={play}
            />
            {query && <SimilarSegments key={query.id} query={query} />}
            <h2>Annotations</h2>
            {s.links.create_annotations && <AddTags create={s.links.create_annotations} onCreated={annotations.reload} />}
            <ErrorMessage error={annotations.error} />
            <AnnotationTable items={annotations.items} onSelect={play} showSound={false} />
            <LoadMore hasMore={annotations.hasMore} loadMore={annotations.loadMore} />
        </>
    );
};

/** "1.5 kHz", "128 kbps": metadata values worth formatting; everything else as it is */
const formatMetadata = (key: string, value: unknown): string => {
    if (typeof value === 'number' && key === 'sample_rate') return `${value / 1000} kHz`;
    if (typeof value === 'number' && key === 'bitrate') return `${Math.round(value / 1000)} kbps`;
    if (typeof value === 'number' && key === 'size_bytes') return `${(value / 1e6).toFixed(1)} MB`;
    return `${key.replace(/_/g, ' ')}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`;
};

/**
 * Other encodings of the sound (sound_formats), if it has any. A codec
 * document opens in the codec viewer (a modified click still follows the link).
 */
const SoundFormats = ({
    sound,
    shownCodecUrl,
    onShowCodec,
}: {
    sound: SoundResource;
    shownCodecUrl: string | null;
    onShowCodec: (url: string) => void;
}) =>
    sound.formats.length ? (
        <p className="muted formats">
            Also as{' '}
            {sound.formats.map((f, i) => (
                <span key={f.id}>
                    {i > 0 && ' · '}
                    {f.mime_type === SPRS_MIME_TYPE ? (
                        <a
                            href={f.url}
                            className={f.url === shownCodecUrl ? 'current' : undefined}
                            title="Show in the codec viewer"
                            onClick={(e) => {
                                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                                e.preventDefault();
                                onShowCodec(f.url);
                            }}
                        >
                            {f.mime_type}
                        </a>
                    ) : (
                        <a href={f.url}>{f.mime_type}</a>
                    )}
                    {Object.keys(f.metadata).length > 0 &&
                        ` (${Object.entries(f.metadata)
                            .map(([k, v]) => formatMetadata(k, v))
                            .join(', ')})`}
                </span>
            ))}
        </p>
    ) : null;

/** The simplest possible annotation editor:  tags, optionally for a segment */
const AddTags = ({ create, onCreated }: { create: Link; onCreated: () => void }) => {
    const [tags, setTags] = useState('');
    const [start, setStart] = useState('');
    const [end, setEnd] = useState('');
    const [isPublic, setPublic] = useState(true);
    const [error, setError] = useState<ApiError | null>(null);

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        const segment =
            start !== '' && end !== ''
                ? { start_seconds: Number(start), duration_seconds: Math.max(0, Number(end) - Number(start)) }
                : {};
        try {
            await follow<Page<AnnotationResource>>(create, {
                annotations: [
                    {
                        schema: 'tags@1',
                        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
                        access: isPublic ? '*' : null,
                        ...segment,
                    },
                ],
            });
            setTags('');
            onCreated();
        } catch (err) {
            setError(err as ApiError);
        }
    };

    return (
        <form onSubmit={submit} className="row panel">
            <input placeholder="tags, comma separated" required value={tags} onChange={(e) => setTags(e.target.value)} />
            <input placeholder="start (s)" type="number" step="any" min="0" value={start} onChange={(e) => setStart(e.target.value)} />
            <input placeholder="end (s)" type="number" step="any" min="0" value={end} onChange={(e) => setEnd(e.target.value)} />
            <label className="inline"><input type="checkbox" checked={isPublic} onChange={(e) => setPublic(e.target.checked)} /> public</label>
            <button type="submit">Add tags</button>
            <ErrorMessage error={error} />
        </form>
    );
};
