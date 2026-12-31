import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import Ajv from 'ajv';
import {parse} from 'yaml';
import {KINDS} from '../src/kinds.mjs';
import {loadLibrary} from '../src/library.mjs';
import {convert} from '../src/yaml-to-calm.mjs';
import {DESIGN} from './zones-fixture.mjs';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const schema = JSON.parse(readFileSync(path('../schema/tenet-design.schema.json'), 'utf8'));
const valid = new Ajv({strict: false, allErrors: true}).compile(schema);
const library = loadLibrary([path('../../controls')]);
const errorsOf = text => (valid(parse(text)) ? [] : valid.errors.map(e => `${e.instancePath} ${e.message}`));

test('every design in the repository passes', () => {
  const root = path('../../examples');
  const designs = readdirSync(root, {recursive: true}).filter(name => name.endsWith('.tenet.yaml'));
  assert.ok(designs.length >= 6, `found ${designs.length}`);
  for (const name of designs) assert.deepEqual(errorsOf(readFileSync(`${root}/${name}`, 'utf8')), [], name);
});

const two = 'nodes:\n  a: {type: service}\n  b: {node-type: my-own-type, extra: 1, name: 2}\n';
const accepted = {
  'no nodes': 'title: T\n',
  'custom type and extra keys': two,
  'empty contains and controls': 'nodes:\n  a: {type: system, contains: , controls: }\n',
  'control forms': 'nodes:\n  a:\n    type: database\n    controls:\n      - SEC-DATA-01\n      - SEC-LOG-01:\n      - SEC-PORT-01: {}\ncontrols: [SEC-EXPOSE-01]\n',
  'connection forms': `${two}connects:\n  - a -> b\n  - a -> b: HTTPS\n  - a -> b: my-protocol\n  - a -> b:\n  - a->b: {protocol: TLS, unique-id: x, description: d, controls: [SEC-TLS-01]}\n`,
  'full relationship': `${two}relationships:\n  - unique-id: r\n    relationship-type: {connects: {source: {node: a}, destination: {node: b}}}\n`,
  'empty relationships': `${two}relationships:\n`,
  'the other keys': `$id: x\ndescription: d\nmetadata: []\nflows: []\nadrs: []\npattern: p.json\nwaivers: []\naccepted: []\n${two}`,
  'standards': 'standards: {source: ./std, version: "1", sets: [baseline]}\nnodes: {}\n',
};

test('nothing tenet accepts is rejected', () => {
  for (const [name, text] of Object.entries(accepted)) {
    assert.doesNotThrow(() => convert(text, library), name);
    assert.deepEqual(errorsOf(text), [], name);
  }
});

test('a zoned design passes, and a mistyped setting of it is flagged', () => {
  assert.deepEqual(errorsOf(DESIGN), []);
  assert.notDeepEqual(errorsOf(DESIGN.replace('production: true', 'prodution: true')), []);
});

test('unknown top-level keys and wrongly shaped entries are flagged', () => {
  for (const text of ['titel: T\n', 'nodes: []\n', 'nodes:\n  a: {name: A}\n', 'nodes:\n  a: {type: service, contains: b}\n',
    'nodes:\n  a: {type: service, controls: SEC-LOG-01}\n', 'connects:\n  - a to b\n', 'connects:\n  - {a -> b: TLS, c -> d: TLS}\n',
    'standards: {source: ./std}\n', 'standards: {source: ./std, sets: [a], extra: 1}\n', 'relationships:\n  - {unique-id: r}\n'])
    assert.notDeepEqual(errorsOf(text), [], text);
});

test('the control ids offered are the library\'s', () => {
  assert.deepEqual(schema.definitions.controlId.anyOf[0].enum, [...library.controls.keys()].sort());
});

test('the icons offered are the kinds tenet draws', () => {
  assert.deepEqual(schema.definitions.node.properties.icon.enum, Object.keys(KINDS));
});

test('flow-style is offered and a mistyped one is flagged', () => {
  for (const style of ['context', '[steps, zones]']) assert.deepEqual(errorsOf(`flow-style: ${style}\n${two}`), [], style);
  for (const style of ['step', '[context, grid]', '[]']) assert.ok(errorsOf(`flow-style: ${style}\n${two}`).length, style);
});
