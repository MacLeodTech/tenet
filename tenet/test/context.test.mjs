import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {libraryFor} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

async function converted(text, blocks = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'context-'));
  mkdirSync(join(dir, 'blocks'));
  for (const [name, content] of Object.entries(blocks)) writeFileSync(join(dir, 'blocks', `${name}.yaml`), content);
  const file = join(dir, 'design.tenet.yaml');
  writeFileSync(file, text);
  return convert(text, (await libraryFor(file, text, {})).lib);
}

const DESIGN = `title: Orders
context: {banner: Proposed}
nodes:
  support: {type: actor}
  orders: {type: system, status: new, area: solution, notes: [Web shop, Order service]}
  warehouse: {type: system, status: retiring, runtime: {external: true}}
connects:
  - orders -> warehouse: {protocol: HTTPS, says: Sends pick lists, status: transitional}
`;

test('a design with context is read, and says nothing about its new keys', async () => {
  const {arch, findings} = await converted(DESIGN);
  assert.deepEqual(arch.context, {banner: 'Proposed'});
  assert.equal(arch.nodes.find(n => n['unique-id'] === 'orders').status, 'new');
  assert.equal(arch.relationships[0].says, 'Sends pick lists');
  assert.deepEqual(findings.filter(f => /not a known key/.test(f.message)), []);
});

test('an empty context is enough', async () => {
  const {arch} = await converted('context:\nnodes:\n  a: {type: service}\n');
  assert.deepEqual(arch.context, {});
});

for (const [what, from, to, line, message] of [
  ['an unknown status on a part', 'status: new', 'status: brand-new', 5, /status.*new, retained, retiring, planned, transitional, out-of-scope/],
  ['an unknown area', 'area: solution', 'area: middle', 5, /area.*people, inbound, solution, outbound, supporting/],
  ['notes that are not a list', 'notes: [Web shop, Order service]', 'notes: Web shop', 5, /"notes" of 'orders' must be a list of texts/],
  ['a note that is not text', 'notes: [Web shop, Order service]', 'notes: [3]', 5, /"notes" of 'orders' must be a list of texts/],
  ['an unknown status on a connection', 'status: transitional', 'status: old', 8, /status.*'orders -> warehouse'/],
  ['says that is not text', 'says: Sends pick lists', 'says: 3', 8, /"says".*must be text/],
  ['an unknown key in context', '{banner: Proposed}', '{baner: Proposed}', 2, /"context" has no key called 'baner'/],
  ['a banner that is not text', '{banner: Proposed}', '{banner: [a]}', 2, /"banner" must be text/],
  ['a context that is not a map', '{banner: Proposed}', 'yes please', 2, /"context" must be a map/],
])
  test(`${what} is an error at its line`, async () => {
    await assert.rejects(converted(DESIGN.replace(from, to)), error => message.test(error.message) && error.line === line);
  });

test('without context, the same names are read as they always were', async () => {
  const text = DESIGN.replace('context: {banner: Proposed}\n', '').replace('status: new', 'status: live').replace('[Web shop, Order service]', 'x');
  const {arch} = await converted(text);
  assert.equal(arch.nodes.find(n => n['unique-id'] === 'orders').status, 'live');
});

test('a wrong value in a full relationship is an error too', async () => {
  const text = `context: {}
nodes:
  a: {type: service}
  b: {type: service}
relationships:
  - unique-id: ab
    status: gone
    relationship-type: {connects: {source: {node: a}, destination: {node: b}}}
`;
  await assert.rejects(converted(text), /status.*'ab'/);
});

const APP = `title: App
nodes:
  web: {type: webclient, notes: [Front end]}
  db: {type: database}
connects:
  - web -> db: {protocol: TLS, says: Reads orders}
`;

test('a use and its parts take status, area and notes', async () => {
  const {arch} = await converted(`context: {}
blocks: {source: ./blocks}
nodes:
  app: {use: app, status: planned, area: solution, notes: [Phase 2], parts: {db: {status: new}}}
`, {app: APP});
  const node = id => arch.nodes.find(n => n['unique-id'] === id);
  assert.equal(node('app').status, 'planned');
  assert.equal(node('app').area, 'solution');
  assert.deepEqual(node('app').notes, ['Phase 2']);
  assert.equal(node('app.db').status, 'new');
  assert.deepEqual(node('app.web').notes, ['Front end']);
  assert.equal(arch.relationships.find(r => r.says)?.says, 'Reads orders');
});

test('a wrong value in a block is an error', async () => {
  await assert.rejects(converted('context: {}\nblocks: {source: ./blocks}\nnodes:\n  app: {use: app}\n',
    {app: APP.replace('notes: [Front end]', 'status: old')}), /status.*'app.web'/);
});
