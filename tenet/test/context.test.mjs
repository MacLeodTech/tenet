import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {contextModel} from '../src/context.mjs';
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

// What goes on the page.

async function modelled(text, {findings = [], blocks = {}} = {}) {
  const {arch, meta} = await converted(text, blocks);
  return contextModel(arch, findings, meta.blocks);
}
const box = (model, id) => model.boxes.find(b => b.id === id);
const ids = model => model.boxes.map(b => b.id);

const ZONED = `title: Shop
context: {}
blocks: {source: ./blocks}
environments:
  staging: {}
  prod: {production: true}
zones:
  dmz: {}
  app: {}
nodes:
  buyer: {type: actor, zone: internet}
  bank: {type: service, zone: external}
  feed: {type: service, zone: external}
  wall: {type: network, guards: [dmz, app], status: retiring}
  mon: {type: system, zone: app, environment: prod, area: supporting}
  shop-staging: {use: shop, environment: staging}
  shop-prod: {use: shop, environment: prod, parts: {db: {status: new}}}
connects:
  - buyer -> shop-staging: HTTPS
  - buyer -> shop-prod: HTTPS
  - shop-prod.api -> bank: {protocol: HTTPS, says: Takes payment}
  - feed -> shop-prod.api: SFTP
  - shop-prod.api -> shop-prod.db: TLS
`;
const SHOP = `title: Web shop
expose: web
nodes:
  web: {type: webclient, zone: dmz}
  api: {type: service, zone: app}
  db: {type: database, zone: app}
connects:
  - web -> api: HTTPS
`;
const zoned = (text = ZONED, more = {}) => modelled(text, {blocks: {shop: SHOP}, ...more});

test('copies of one block in different environments are one box, and firewalls none', async () => {
  const model = await zoned();
  assert.deepEqual(ids(model), ['buyer', 'bank', 'feed', 'mon', 'shop-staging']);
  assert.equal(box(model, 'shop-staging').name, 'Web shop');
});

test('two uses of a block in one environment stay two boxes', async () => {
  const model = await zoned(ZONED.replace('environment: staging}', 'environment: prod}'));
  assert.deepEqual(ids(model).filter(id => id.startsWith('shop')), ['shop-staging', 'shop-prod']);
});

test('each box has its area', async () => {
  const model = await zoned();
  assert.deepEqual(Object.fromEntries(model.boxes.map(b => [b.id, b.area])),
    {buyer: 'people', bank: 'outbound', feed: 'inbound', mon: 'supporting', 'shop-staging': 'solution'});
});

test('a box of outside parts is outside', async () => {
  const model = await modelled(`context: {}
nodes:
  saas: {type: system, contains: [a]}
  a: {type: service, runtime: {external: true}}
  ours: {type: service}
connects:
  - ours -> a
`);
  assert.equal(box(model, 'saas').area, 'outbound');
});

test('merged uses with different areas are an error', async () => {
  const text = ZONED.replace('environment: staging}', 'environment: staging, area: solution}')
    .replace('environment: prod, parts', 'environment: prod, area: supporting, parts');
  await assert.rejects(zoned(text), /one box.*different "area"/);
});

test('parts that hold each other are an error, not left off the page', async () => {
  await assert.rejects(modelled('context: {}\nnodes:\n  a: {type: system, contains: [b]}\n  b: {type: system, contains: [a]}\n'), /hold each other/);
});

test('a box says what is inside it, counting a part once across environments', async () => {
  const both = ZONED.replace('environment: staging}', 'environment: staging, parts: {db: {status: new}, web: {status: retiring}}}');
  const model = await zoned(both);
  assert.equal(box(model, 'shop-staging').status, null);
  assert.deepEqual(box(model, 'shop-staging').inside, [['new', 1], ['retiring', 1]]);
  assert.deepEqual(model.walls, [['retiring', 1]]);
});

test('a line takes its own status, else the first that either end has', async () => {
  const model = await modelled(`context: {}
nodes:
  a: {type: service, status: new}
  b: {type: service, status: retiring}
  c: {type: service}
  d: {type: service, status: new}
connects:
  - a -> b
  - a -> c
  - a -> d: {status: retained}
  - c -> d: {protocol: HTTPS}
  - d -> c: {protocol: HTTPS, status: planned}
`);
  assert.deepEqual(model.lines.map(l => l.status), ['retiring', 'new', 'retained', null]);
});

test('one numbered line for each pair of boxes, each text once in the key', async () => {
  const model = await modelled(`context: {}
nodes:
  a: {type: service}
  s: {type: system, contains: [b, c]}
  b: {type: service}
  c: {type: service}
connects:
  - a -> b: HTTPS
  - a -> c: HTTPS
  - c -> a: {says: Calls back}
  - b -> c: TLS
  - a -> s
`);
  assert.equal(model.lines.length, 1);
  const [line] = model.lines;
  assert.deepEqual([line.n, line.from, line.to, line.heads], [1, 'a', 's', {from: true, to: true}]);
  assert.deepEqual(line.entries.map(e => [e.says, e.from, e.to]), [['HTTPS', 'a', 's'], ['Calls back', 's', 'a'], ['connects', 'a', 's']]);
});

test('a failed control outlines the boxes it is in, and every error is counted', async () => {
  const text = 'context: {}\nnodes:\n  s: {type: system, contains: [a, b]}\n  a: {type: service}\n  b: {type: service}\n' +
    '  c: {type: service}\n  d: {type: service}\nconnects:\n  - a -> b\n  - c -> d\n';
  const model = await modelled(text, {findings: [{severity: 'error', element: 'r-a-b'}, {severity: 'error', element: 'r-c-d'},
    {severity: 'warning', unverified: true, element: null}, {severity: 'error', element: null}]});
  assert.deepEqual(model.boxes.filter(b => b.failed).map(b => b.id), ['s', 'c', 'd']);
  assert.deepEqual([model.errors, model.unverified], [3, 1]);
});
