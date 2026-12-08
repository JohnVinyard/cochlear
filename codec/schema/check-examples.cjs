// Validates codec/examples/*.json against the JSON schemas in this directory
// (`yarn test-codec`). The Rust decoder validates too; this keeps the schemas
// honest.
const Ajv = require('ajv/dist/2020').default;
const fs = require('node:fs');
const path = require('node:path');

const schemaDir = __dirname;
const examplesDir = path.join(__dirname, '..', 'examples');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const ajv = new Ajv({ allErrors: true, strict: false });
for (const f of fs.readdirSync(schemaDir).filter((f) => f.endsWith('.schema.json'))) {
    ajv.addSchema(read(path.join(schemaDir, f)), f);
}
const validate = ajv.getSchema('document.schema.json');

let failed = 0;
for (const f of fs.readdirSync(examplesDir).filter((f) => f.endsWith('.json'))) {
    if (validate(read(path.join(examplesDir, f)))) {
        console.log(`ok    ${f}`);
    } else {
        failed++;
        console.log(`FAIL  ${f}`);
        for (const e of validate.errors.slice(0, 10)) console.log(`      ${e.instancePath} ${e.message}`);
    }
}

// the schemas must reject typos in known nodes and un-namespaced extension types, but let
// unknown (reverse-DNS) extension types and references through
const doc = (root, extra = {}) => ({ format: 'cochlea-codec', version: '0.2', ...extra, root });
const mesh = {
    type: 'org.cochlea.spring-mass', unit_frequency: 200, decay_seconds: 1,
    masses: [{ fixed: true }, {}], springs: [{ between: [0, 1] }],
};
const checks = [
    [false, 'a typo', doc({ type: 'sampler', url: 'x', gian: 1 })],
    [false, 'an extension type without a namespace', doc({ type: 'theremin' })],
    [true, 'a namespaced extension type', doc({ type: 'org.example.theremin', anything: 1 })],
    [true, 'references', doc({ $ref: '#/defs/a', label: 'a' }, { defs: { a: { type: 'sampler', url: { $ref: '#/defs/u' } }, u: 'x' } })],
    [false, 'a parameter next to a reference', doc({ $ref: '#/defs/a', gain: 1 }, { defs: { a: {} } })],
    [false, 'an instrument played as a node', doc({ type: 'org.cochlea.spring-mass' })],
    [false, 'a typo in an instance', doc({ type: 'sequencer' }, { instances: { a: { ...mesh, dekay_seconds: 1 } } })],
    [true, 'instances, some by reference', doc(
        { type: 'excite', instance: 'a', event: { type: 'strike', mass: 1 } },
        { defs: { mesh }, instances: { a: { $ref: '#/defs/mesh' }, b: mesh, c: { type: 'org.example.theremin', x: 1 } } },
    )],
    [false, 'an excite node without an event', doc({ type: 'excite', instance: 'a' })],
];
for (const [valid, what, d] of checks) {
    if (validate(d) !== valid) {
        failed++;
        console.log(`FAIL  the schemas should ${valid ? 'accept' : 'reject'} ${what}`);
    }
}

// an excite node's schema can't know which instrument its event is for; here, every event is for a mesh
const validEvent = ajv.getSchema('spring-mass.schema.json#/$defs/event');
const eventsIn = (v) =>
    v === null || typeof v !== 'object' ? [] : [...(v.type === 'excite' ? [v.event] : []), ...Object.values(v).flatMap(eventsIn)];
const events = eventsIn(read(path.join(examplesDir, 'spring-mass.json')));
if (!events.length || !events.every((e) => validEvent(e)) || validEvent({ type: 'strike', mass: 1, farce: 1 })) {
    failed++;
    console.log('FAIL  spring-mass events');
}
process.exit(failed ? 1 : 0);
