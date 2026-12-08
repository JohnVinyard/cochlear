/** @group api */
import { closeDb, createApiKey, createSound, newUser, uniqueSuffix } from './client';

afterAll(closeDb);

/** A made-up word, unique to this run, so results don't depend on what else is in the database */
const word = () => `zz${uniqueSuffix().replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}`;

const ids = (items: { id: number }[]) => items.map((i) => i.id);

describe('full-text search (q)', () => {
    it('searches tags, prose and the string values of JSON, but not keys or numbers', async () => {
        const user = await newUser();
        const sound = await createSound(user);
        const [w, other] = [word(), word()];
        const res = await user.client.post(sound.links.annotations, {
            annotations: [
                { schema: 'tags@1', tags: [`${w}-tag`, 'bright'], access: '*' },
                { schema: 'text@1', text: `A slow, sad cello melody about ${w}`, access: '*' },
                { schema: 'kv@1', kv: { instrument_name: `${w} Cello`, note: 60, [other]: 'x' }, access: '*' },
                { schema: 'tags@1', tags: [other], access: '*' },
            ],
        });
        const [tagged, prose, json, unrelated] = ids(res.body.items);
        const search = (q: string) =>
            user.client.walk(`${sound.links.annotations.href}?q=${encodeURIComponent(q)}`).then(ids);

        expect(await search(w)).toEqual([tagged, prose, json]); // a hyphenated tag is indexed in parts...
        expect(await search(`${w}-tag`)).toEqual([tagged]); // ...and whole
        expect(await search('melodies')).toEqual([prose]); // English stemming
        expect(await search('CELLO')).toEqual([prose, json]); // case-insensitive
        expect(await search(`"sad cello"`)).toEqual([prose]); // phrases
        expect(await search(`${w} -melody`)).toEqual([tagged, json]); // exclusion
        expect(await search(`${w}-tag or ${other}`)).toEqual([tagged, unrelated]);
        expect(await search(other)).toEqual([unrelated]); // JSON keys aren't searched
        expect(await search('60')).toEqual([]); // nor JSON numbers
    });

    it('only finds what the viewer can see', async () => {
        const [owner, other] = [await newUser(), await newUser()];
        const sound = await createSound(owner);
        const w = word();
        const res = await owner.client.post(sound.links.annotations, {
            annotations: [
                { schema: 'text@1', text: `public ${w}`, access: '*' },
                { schema: 'text@1', text: `private ${w}`, access: null },
            ],
        });
        const [shown] = ids(res.body.items);
        expect(ids((await other.client.get(`/annotations?q=${w}`)).body.items)).toEqual([shown]);
        expect((await owner.client.get(`/annotations?q=${w}`)).body.items).toHaveLength(2);
    });
});

describe('property filters (prop=key:value)', () => {
    it('match JSON values exactly, by type, nested, and in arrays', async () => {
        const user = await newUser();
        const sound = await createSound(user);
        const w = word();
        const res = await user.client.post(sound.links.annotations, {
            annotations: [
                { schema: 'kv@1', kv: { run: w, instrument_name: 'Piano', note: 60, meta: { source: 'a:b' } }, access: '*' },
                { schema: 'kv@1', kv: { run: w, instrument_name: 'Cello', note: '60', moods: ['warm', 'dark'] }, access: '*' },
                { schema: 'kv@1', kv: { run: w, instrument_name: 'Piano', note: 61, ok: true }, access: '*' },
            ],
        });
        const [piano60, cello, piano61] = ids(res.body.items);
        const filter = (...props: string[]) =>
            user.client
                .walk(`/annotations?${props.map((p) => `prop=${encodeURIComponent(p)}`).join('&')}&prop=run:${w}`)
                .then(ids);

        expect(await filter('instrument_name:Piano')).toEqual([piano60, piano61]);
        expect(await filter('instrument_name:piano')).toEqual([]); // exact: case-sensitive
        expect(await filter('note:60')).toEqual([piano60, cello]); // the number 60, or the string "60"
        expect(await filter('meta.source:a:b')).toEqual([piano60]); // nested; colons after the first are the value's
        expect(await filter('moods:dark')).toEqual([cello]); // an element of an array
        expect(await filter('ok:true')).toEqual([piano61]);
        expect(await filter('instrument_name:Piano', 'note:61')).toEqual([piano61]); // all must hold
    });

    it('combine with q and the other filters, and survive paging', async () => {
        const user = await newUser();
        const sound = await createSound(user);
        const w = word();
        await user.client.post(sound.links.annotations, {
            annotations: [1, 2, 3].map((n) => ({ schema: 'kv@1', kv: { run: w, n, label: `${w} item` }, access: '*' })),
        });
        // page_size=1: the next links must carry both props, and q
        const items = await user.client.walk(`/annotations?q=${w}&prop=run:${w}&prop=label:${w}%20item&page_size=1&schema=kv@1`);
        expect(items.map((a: { kv: { n: number } }) => a.kv.n)).toEqual([1, 2, 3]);
    });

    it('reject malformed filters', async () => {
        const user = await newUser();
        expect((await user.client.get('/annotations?prop=no-colon')).status).toBe(400);
        expect((await user.client.get('/annotations?prop=a..b:x')).status).toBe(400);
        const many = Array.from({ length: 11 }, (_, i) => `prop=k${i}:v`).join('&');
        expect((await user.client.get(`/annotations?${many}`)).status).toBe(400);
    });
});

describe('POST /search', () => {
    const segments = (n: number, access: '*' | null = '*') =>
        Array.from({ length: n }, (_, i) => ({
            schema: 'tags@1', tags: [`t${i}`], access, start_seconds: i, duration_seconds: 1,
        }));

    it('answers each query, in order, with the page its GET would return', async () => {
        const user = await newUser();
        const [a, b] = [await createSound(user, { duration_seconds: 60 }), await createSound(user, { duration_seconds: 60 })];
        await user.client.post(a.links.annotations, { annotations: segments(5) });
        await user.client.post(b.links.annotations, { annotations: segments(5) });
        const queries: { sound_id: number; [k: string]: string | number | string[] }[] = [
            { sound_id: b.id, schema: 'tags@1', time_range: '1.5-2.5' },
            { sound_id: a.id, page_size: '2' },
            { sound_id: a.id, tags: 't3' },
            { sound_id: b.id, time_range: '1.5-2.5' }, // the same sound again
            { sound_id: a.id, prop: ['x:1', 'y:2'] }, // nothing
            { sound_id: a.id },
        ];
        const { search } = (await user.client.get('/')).body.links;
        const res = await user.client.follow(search, { queries });
        expect(res.status).toBe(200);
        expect(res.body.items.map((p: { items: unknown[] }) => p.items.length)).toEqual([2, 2, 1, 2, 0, 5]);
        for (const [i, { sound_id, ...query }] of queries.entries()) {
            const params = new URLSearchParams();
            for (const [k, v] of Object.entries(query)) for (const x of [v].flat()) params.append(k, String(x));
            expect(res.body.items[i]).toEqual((await user.client.get(`/sounds/${sound_id}/annotations?${params}`)).body);
        }
        // a query's next page is a plain GET
        const next = await user.client.get(res.body.items[1].next);
        expect(next.body.items.map((x: { tags: string[] }) => x.tags[0])).toEqual(['t2', 't3']);
    });

    it('only finds what the requester can see, and needs ANNOTATION_READER', async () => {
        const [owner, other] = [await newUser(), await newUser()];
        const sound = await createSound(owner, { duration_seconds: 60 });
        await owner.client.post(sound.links.annotations, { annotations: segments(2, null) });
        const body = { queries: [{ sound_id: sound.id }] };
        expect((await owner.client.post('/search', body)).body.items[0].items).toHaveLength(2);
        expect((await other.client.post('/search', body)).body.items[0].items).toHaveLength(0);
        expect((await (await createApiKey(owner, ['ANNOTATION_READER'])).post('/search', body)).status).toBe(200);
        expect((await (await createApiKey(owner, ['SOUND_READER'])).post('/search', body)).status).toBe(403);
    });

    it('fails as a whole, saying which queries are wrong', async () => {
        const user = await newUser();
        const [sound, deleted] = [await createSound(user), await createSound(user)];
        await user.client.follow(deleted.links.delete);
        const res = await user.client.post('/search', {
            queries: [
                { sound_id: sound.id },
                { sound_id: 999999999 },
                { sound_id: deleted.id },
                { sound_id: sound.id, time_range: '2-1' },
                { sound_id: sound.id, schema: 'nope@1' },
            ],
        });
        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([
            'queries[1]: sound 999999999 not found',
            `queries[2]: sound ${deleted.id} has been deleted`,
            'queries[3]: time_range end must be >= start',
            'queries[4]: unknown annotation schema(s): nope@1',
        ]);
        const status = async (body: unknown) => (await user.client.post('/search', body)).status;
        expect(await status({ queries: [] })).toBe(400);
        expect(await status({ queries: [{ time_range: '1-2' }] })).toBe(400); // no sound
        expect(await status({ queries: [{ sound_id: sound.id, nope: 'x' }] })).toBe(400);
        expect(await status({ queries: Array(50).fill({ sound_id: sound.id }) })).toBe(200);
        expect(await status({ queries: Array(51).fill({ sound_id: sound.id }) })).toBe(400);
    });
});
