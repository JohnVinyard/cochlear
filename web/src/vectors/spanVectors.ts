/**
 * A vector for any span of a sound, from a vector schema whose annotations
 * needn't line up with it (e.g. segmentbot's, which follow onsets): the mean
 * of the vectors that overlap the span, weighted by how long they overlap.
 *
 * A span that is exactly one annotation's gets that annotation's vector: its
 * neighbours only touch it, so they weigh nothing.
 */
import type { AnnotationResource, Page } from '@cochlea/shared';
import { api } from '../api';
import type { Span } from '../favorites';

type Segment = Pick<AnnotationResource, 'start_seconds' | 'duration_seconds' | 'vector'>;

/** null if nothing overlaps the span. Whole-sound annotations don't count: they say nothing about this part of it. */
export const overlapWeightedMean = (span: Span, segments: Segment[]): number[] | null => {
    const end = span.start_seconds + span.duration_seconds;
    let total = 0;
    let sum: number[] | null = null;
    for (const { start_seconds, duration_seconds, vector } of segments) {
        if (!vector || start_seconds == null || duration_seconds == null) continue;
        const overlap = Math.min(end, start_seconds + duration_seconds) - Math.max(span.start_seconds, start_seconds);
        if (overlap <= 0) continue;
        sum ??= new Array<number>(vector.length).fill(0);
        for (let k = 0; k < vector.length; k++) sum[k]! += overlap * vector[k]!;
        total += overlap;
    }
    return sum && sum.map((x) => x / total);
};

/** The span's vector, or null if the schema has none there (e.g. silence, or a sound its bot hasn't reached) */
export const fetchSpanVector = async (soundId: number, span: Span, schema: string): Promise<number[] | null> => {
    // toFixed: the API doesn't accept exponents (1e-7)
    const range = [span.start_seconds, span.start_seconds + span.duration_seconds].map((t) => t.toFixed(6)).join('-');
    const segments: AnnotationResource[] = [];
    let next: string | undefined =
        `/sounds/${soundId}/annotations?schema=${encodeURIComponent(schema)}&time_range=${range}&page_size=500`;
    while (next) {
        const page: Page<AnnotationResource> = await api<Page<AnnotationResource>>(next);
        segments.push(...page.items);
        next = page.next;
    }
    return overlapWeightedMean(span, segments);
};
