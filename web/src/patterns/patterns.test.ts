import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { highlightedPaths, PatternDocument } from './patterns';

type Json = any;

const example = (name: string): Json =>
    JSON.parse(readFileSync(new URL(`../../../codec/examples/${name}.json`, import.meta.url), 'utf8'));

/** What a document means: the root, with every reference replaced by its target */
const expanded = (doc: Json): Json => {
    const go = (v: Json): Json => {
        if (Array.isArray(v)) return v.map(go);
        if (v === null || typeof v !== 'object') return v;
        if (typeof v.$ref === 'string') {
            const { $ref, ...over } = v;
            const target = $ref.slice(2).split('/').reduce((o: Json, k: string) => o[k], doc);
            assert.ok(target !== undefined, `${$ref} dangles`);
            const out = go(target);
            return Object.keys(over).length ? { ...out, ...over } : out;
        }
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'meta' ? x : go(x)]));
    };
    return go(doc.root);
};

const leavesOf = (node: Json): Json[] => (node.events ? node.events.flatMap((e: Json) => leavesOf(e.node)) : [node]);

const kick = { type: 'sampler', url: 'kick.wav' };
const two = (): Json => ({
    format: 'cochlea-codec',
    version: '0.2',
    defs: {
        kick,
        bar: { type: 'sequencer', events: [{ time_seconds: 0, node: { $ref: '#/defs/kick' } }, { time_seconds: 1, node: { $ref: '#/defs/kick' } }] },
    },
    root: { type: 'sequencer', speed: 2, events: [{ time_seconds: 0, node: { $ref: '#/defs/bar' } }, { time_seconds: 2, node: { $ref: '#/defs/bar', label: 'last' } }] },
});

for (const name of ['drums', 'gammatones', 'spring-mass', 'musicnet-1727-gammatones']) {
    test(`${name}: nothing changes unless it's edited`, () => {
        const json = example(name);
        const doc = new PatternDocument(json);
        assert.deepEqual(doc.toJSON(), json);
        assert.equal(doc.leaves().length, leavesOf(expanded(json)).length);
    });

    test(`${name}: an edit means the same as editing the expanded document`, () => {
        const json = example(name);
        const doc = new PatternDocument(json);
        // an arbitrary subset, so definitions are only partly changed
        doc.leaves().filter((_, i) => i % 3 === 0).each((n) => (n.label = 'third'));
        doc.leaves().filter((_, i) => i % 5 === 0).each((n) => n.set({ gain: 0.123 }));
        const want = expanded(json);
        leavesOf(want).forEach((n, i) => {
            if (i % 3 === 0) n.label = 'third';
            if (i % 5 === 0) n.gain = 0.123;
        });
        assert.deepEqual(expanded(doc.toJSON()), want);
        assert.deepEqual(json, example(name), 'the original is untouched');
    });
}

test('removing the snare rewrites the patterns it was in, and adds no definitions', () => {
    const json = example('drums');
    const doc = new PatternDocument(json);
    const snares = doc.select((n) => n.def === 'snare');
    assert.ok(snares.length > 4);
    snares.remove();
    const out = doc.toJSON() as Json;
    assert.deepEqual(Object.keys(out.defs), Object.keys(json.defs));
    assert.deepEqual(out.root, json.root);
    assert.ok(!leavesOf(expanded(out)).some((n) => n.label === 'snare'));
    assert.equal(leavesOf(expanded(out)).length, leavesOf(expanded(json)).length - snares.length);
});

test('stuttering everything keeps definitions shared', () => {
    const json = example('drums');
    const doc = new PatternDocument(json);
    doc.leaves().stutter({ times: 3, gap: 0.05, decay: 0.5 });
    const out = doc.toJSON() as Json;
    assert.equal(leavesOf(expanded(out)).length, 3 * leavesOf(expanded(json)).length);
    assert.deepEqual(out.defs.kick, json.defs.kick);
    assert.equal(out.defs['kick-2'].gain, 0.45);
    assert.equal(out.defs['kick-3'].gain, 0.225);
    assert.deepEqual(out.defs['hat-2'].url, { $ref: '#/defs/hat-sample' }, 'unchanged parameters keep their references');
    assert.deepEqual(out.defs.downbeat.events.slice(0, 3).map((e: Json) => [e.time_seconds, e.node.$ref]), [
        [0, '#/defs/kick'], [0.05, '#/defs/kick-2'], [0.1, '#/defs/kick-3'],
    ]);
    assert.ok(JSON.stringify(out).length < 2 * JSON.stringify(json).length);
});

test('a definition changed in one place gets a variant', () => {
    const json = two();
    const doc = new PatternDocument(json);
    doc.select((n) => n.closest((p) => p.label === 'last') && n.isLeaf).filter((_, i) => i === 1).remove();
    const out = doc.toJSON() as Json;
    assert.deepEqual(out.defs.bar, json.defs.bar);
    assert.equal(out.defs['bar-2'].events.length, 1);
    assert.deepEqual(out.root.events.map((e: Json) => e.node), [{ $ref: '#/defs/bar' }, { $ref: '#/defs/bar-2', label: 'last' }]);
});

test('a definition that something else refers into is never rewritten', () => {
    const json = two();
    json.defs.kick = { ...kick, filter: { center_frequency: 100, bandwidth: 50 } };
    json.root.events.push({ time_seconds: 9, node: { type: 'sampler', url: 'x.wav', filter: { $ref: '#/defs/kick/filter' } } });
    const doc = new PatternDocument(json);
    doc.select((n) => n.def === 'kick').each((n) => (n.params.filter!.bandwidth = 1));
    const leaves = leavesOf(expanded(doc.toJSON()));
    assert.deepEqual(leaves.map((n) => n.filter.bandwidth), [1, 1, 1, 1, 50]);
});

test('times account for speed, as the decoder does', () => {
    const doc = new PatternDocument(two());
    assert.deepEqual(doc.leaves().toArray().map((n) => n.start), [0, 0.5, 1, 1.5]);
});

test('labels and meta can be overridden, and removed', () => {
    const json = two();
    json.defs.kick = { ...kick, label: 'kick' };
    const doc = new PatternDocument(json);
    const [a, b] = doc.leaves();
    a!.label = 'boom';
    b!.label = undefined;
    const leaves = leavesOf(expanded(doc.toJSON()));
    assert.deepEqual(leaves.map((n) => n.label), ['boom', undefined, 'kick', 'kick']);
});

test('adding, replacing and duplicating', () => {
    const doc = new PatternDocument(two());
    const bar = doc.root.children[0]!;
    bar.add(0.5, { type: 'sampler', url: 'hat.wav' });
    bar.add(0.75, doc.def('kick'));
    bar.children[1]!.replace({ type: 'sampler', url: 'snare.wav' });
    doc.root.duplicate(10);
    const out = expanded(doc.toJSON());
    assert.deepEqual(out.events.map((e: Json) => e.time_seconds), [0, 10]);
    assert.deepEqual(out.events[0].node, out.events[1].node);
    assert.deepEqual(leavesOf(out.events[0].node).map((n) => n.url), ['kick.wav', 'snare.wav', 'hat.wav', 'kick.wav', 'kick.wav', 'kick.wav']);
});

test("highlighted paths are the nodes' places in the result", () => {
    const doc = new PatternDocument(two());
    doc.root.children[1]!.children[1]!.highlight();
    doc.root.children[0]!.highlight().remove();
    assert.deepEqual(highlightedPaths(doc), ['/root/events/0/node/events/1/node']);
});

test('mistakes are errors', () => {
    const doc = new PatternDocument(two());
    assert.throws(() => doc.select().remove(), /root can't be removed/);
    assert.throws(() => doc.def('snare'), /no definition called "snare"/);
    assert.throws(() => doc.root.add(0, doc.root.children[0]!), /already in the document/);
    assert.throws(() => (doc.root.children[0]!.time = -1), /0 or more/);
    assert.throws(() => doc.leaves().stutter({ times: 1e6 }), /more than 200,000 nodes/);
    const cyclic = two();
    cyclic.defs.bar.events[0].node = { $ref: '#/defs/bar' };
    assert.throws(() => new PatternDocument(cyclic), /refers to itself/);
});
