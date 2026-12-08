import type {
    AnnotationKind,
    AnnotationResource,
    NewAnnotation,
    SearchRequest,
    SearchResource,
    SimilarAnnotationsResource,
    Access as WireAccess,
} from '@cochlea/shared';
import express, { type Request, type Response, Router } from 'express';
import { annotationSchemaPolicy } from '../../annotationSchemas/domain';
import { principalOf } from '../../auth/adapters/express';
import type { Principal } from '../../auth/domain';
import { HttpError } from '../../shared/http/errors';
import { linkMap, type Links } from '../../shared/http/links';
import { parseFeedRequest, renderFeedPage } from '../../shared/http/paging';
import { requireValidBody, requireValidQuery } from '../../shared/http/validation';
import type { FeedPage } from '../../shared/paging';
import { soundPolicy } from '../../sounds/domain';
import { type AnnotationId, type SoundId, toAnnotationId, toSoundId, toUserId, type UserId } from '../../shared/ids';
import {
    type Access,
    type Annotation,
    type AnnotationFeedRequest,
    type AnnotationInput,
    type AnnotationsDomain,
    annotationPolicy,
    MAX_SEARCH_QUERIES,
} from '../domain';
import createAnnotationsSchema from './createAnnotationsRequestBody.schema.json';
import feedQuerySchema from './annotationFeedQuery.schema.json';
import similarQuerySchema from './similarQuery.schema.json';

/** Each query has a sound, and the same fields as GET /sounds/{sound_id}/annotations, so the two can't drift */
export const searchSchema = {
    $id: 'SearchRequestBody',
    type: 'object',
    additionalProperties: false,
    required: ['queries'],
    properties: {
        queries: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_SEARCH_QUERIES,
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['sound_id'],
                properties: {
                    sound_id: { description: 'the sound whose annotations to search', type: 'integer', minimum: 1 },
                    ...feedQuerySchema.properties,
                },
            },
        },
    },
};

const toWireAccess = (access: Access): WireAccess =>
    access.type === 'public' ? '*' : access.type === 'private' ? null : access.userIds;

const fromWireAccess = (access: WireAccess): Access =>
    access === null
        ? { type: 'private' }
        : access === '*'
          ? { type: 'public' }
          : { type: 'users', userIds: access.map((id) => toUserId(id)) };

export const renderAnnotation = (links: Links, actor: Principal, a: Annotation): AnnotationResource => {
    const value = (() => {
        switch (a.value.kind) {
            case 'tags':
                return { tags: a.value.tags };
            case 'text':
                return { text: a.value.text };
            case 'vector':
                return { vector: a.value.vector };
            case 'kv':
                return { kv: a.value.kv };
            case 'blob':
                return { blob: { url: a.value.blob.url, content_type: a.value.blob.contentType } };
        }
    })();
    return {
        id: a.id,
        created_at: a.createdAt.toISOString(),
        created_by: a.createdBy,
        sound_id: a.soundId,
        schema: a.schemaRef,
        kind: a.value.kind,
        start_seconds: a.segment?.startSeconds ?? null,
        duration_seconds: a.segment?.durationSeconds ?? null,
        end_seconds: a.segment ? a.segment.startSeconds + a.segment.durationSeconds : null,
        ...value,
        data: a.data,
        // who else can see an annotation is the creator's business
        ...(a.createdBy === actor.user.id ? { access: toWireAccess(a.access) } : {}),
        links: linkMap({
            self: links.get(`/annotations/${a.id}`),
            sound: soundPolicy.read(actor) && links.get(`/sounds/${a.soundId}`),
            schema: annotationSchemaPolicy.read(actor) && links.get(`/annotation-schemas/${a.schemaRef}`),
            created_by: links.get(`/users/${a.createdBy}`),
            similar: annotationPolicy.searchSimilar(actor, a) && links.get(`/annotations/${a.id}/similar`),
            delete: annotationPolicy.delete(actor, a) && links.delete(`/annotations/${a.id}`),
        }),
    };
};

const fromWire = (a: NewAnnotation): AnnotationInput => ({
    schema: a.schema,
    startSeconds: a.start_seconds,
    durationSeconds: a.duration_seconds,
    tags: a.tags,
    text: a.text,
    vector: a.vector,
    kv: a.kv,
    blob: a.blob ? { url: a.blob.url, contentType: a.blob.content_type } : undefined,
    data: a.data,
    access: fromWireAccess(a.access),
});

const parseTimeRange = (raw: string | undefined) => {
    if (!raw) return null;
    const [start, end] = raw.split('-').map(Number);
    return { start: start!, end: end! };
};

/** A feed's query: from a query string, or one of a search's queries, which have the same fields */
const parseAnnotationFeedRequest = (
    query: Request['query'],
    scope: { soundId?: SoundId; createdBy?: UserId }
): AnnotationFeedRequest => {
    const q = query as Record<string, string | undefined>;
    // repeated parameters arrive as arrays
    const prop = (query as Record<string, string | string[] | undefined>).prop;
    return {
        ...parseFeedRequest<AnnotationId>({ query }),
        soundId: scope.soundId ?? null,
        createdBy: scope.createdBy ?? (q.created_by ? toUserId(q.created_by) : null),
        schema: q.schema ?? null,
        kind: (q.kind as AnnotationKind | undefined) ?? null,
        tags: q.tags ? q.tags.split(',').map((t) => t.trim()).filter(Boolean) : null,
        timeRange: parseTimeRange(q.time_range),
        q: q.q?.trim() || null,
        properties: prop === undefined ? [] : Array.isArray(prop) ? prop : [prop],
    };
};

export const router = (domain: AnnotationsDomain, links: Links): Router => {
    const r = Router();
    const validQuery = requireValidQuery(feedQuerySchema);

    const renderPage = (
        principal: Principal,
        path: string,
        query: Request['query'],
        soundId: SoundId | undefined,
        page: FeedPage<Annotation>
    ) =>
        renderFeedPage({ query }, links, path, page, (a) => renderAnnotation(links, principal, a), {
            // only a single sound's annotations can be added to
            create:
                !!soundId &&
                annotationPolicy.create(principal) &&
                links.post(`/sounds/${soundId}/annotations`, createAnnotationsSchema),
        });

    const feed = async (
        req: Request,
        res: Response,
        path: string,
        scope: { soundId?: SoundId; createdBy?: UserId }
    ) => {
        const principal = principalOf(res);
        if (req.query.time_range && !scope.soundId) {
            throw new HttpError(400, ['time_range is only supported for a single sound\'s annotations']);
        }
        const page = await domain.listAnnotations(principal, parseAnnotationFeedRequest(req.query, scope));
        res.json(renderPage(principal, path, req.query, scope.soundId, page));
    };

    r.get('/annotations', validQuery, (req, res) => feed(req, res, '/annotations', {}));

    r.get('/users/:userId/annotations', validQuery, (req, res) => {
        const createdBy = toUserId(req.params.userId);
        return feed(req, res, `/users/${createdBy}/annotations`, { createdBy });
    });

    r.get('/sounds/:soundId/annotations', validQuery, (req, res) => {
        const soundId = toSoundId(req.params.soundId);
        return feed(req, res, `/sounds/${soundId}/annotations`, { soundId });
    });

    r.post(
        '/sounds/:soundId/annotations',
        express.json({ limit: '10mb' }),
        requireValidBody(createAnnotationsSchema),
        async (req, res) => {
            const principal = principalOf(res);
            const soundId = toSoundId(req.params.soundId);
            const body = req.body as { annotations: NewAnnotation[] };
            const created = await domain.createAnnotations(principal, soundId, body.annotations.map(fromWire));
            const location = links.get(`/sounds/${soundId}/annotations`);
            res.status(201)
                .location(location.href)
                .json({
                    items: created.map((a) => renderAnnotation(links, principal, a)),
                    links: { sound_annotations: location },
                });
        }
    );

    r.post('/search', express.json({ limit: '1mb' }), requireValidBody(searchSchema), async (req, res) => {
        const principal = principalOf(res);
        const queries = (req.body as SearchRequest).queries.map(({ sound_id, ...query }) => ({
            soundId: toSoundId(sound_id),
            query: query as Request['query'],
        }));
        const pages = await domain.searchAnnotations(
            principal,
            queries.map(({ soundId, query }) => ({ ...parseAnnotationFeedRequest(query, { soundId }), soundId }))
        );
        // each is the page its query would get from the sound's own feed, which is where its links go
        const body: SearchResource = {
            items: pages.map((page, i) => {
                const { soundId, query } = queries[i]!;
                return renderPage(principal, `/sounds/${soundId}/annotations`, query, soundId, page);
            }),
        };
        res.json(body);
    });

    r.get('/annotations/:annotationId', async (req, res) => {
        const principal = principalOf(res);
        const annotation = await domain.getAnnotation(principal, toAnnotationId(req.params.annotationId));
        res.json(renderAnnotation(links, principal, annotation));
    });

    r.get('/annotations/:annotationId/similar', requireValidQuery(similarQuerySchema), async (req, res) => {
        const principal = principalOf(res);
        const q = req.query as { limit?: string; exclude_same_sound?: string };
        const results = await domain.similarAnnotations(principal, toAnnotationId(req.params.annotationId), {
            limit: q.limit ? Number(q.limit) : 100,
            excludeSameSound: q.exclude_same_sound === 'true',
        });
        const body: SimilarAnnotationsResource = {
            items: results.map(({ annotation, distance, sound }) => ({
                distance,
                annotation: renderAnnotation(links, principal, annotation),
                sound: {
                    id: sound.id,
                    title: sound.title,
                    audio_url: sound.audioUrl,
                    duration_seconds: sound.durationSeconds,
                    links: { self: links.get(`/sounds/${sound.id}`) },
                },
            })),
        };
        res.json(body);
    });

    r.delete('/annotations/:annotationId', async (req, res) => {
        await domain.deleteAnnotation(principalOf(res), toAnnotationId(req.params.annotationId));
        res.status(204).end();
    });

    return r;
};
