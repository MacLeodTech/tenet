import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {libraryFor} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

async function converted(text, blocks = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flows-'));
  mkdirSync(join(dir, 'blocks'));
  for (const [name, content] of Object.entries(blocks)) writeFileSync(join(dir, 'blocks', `${name}.yaml`), content);
  const file = join(dir, 'design.tenet.yaml');
  writeFileSync(file, text);
  return convert(text, (await libraryFor(file, text, {})).lib);
}

const DESIGN = `title: Orders
flows:
  order:
    name: A customer orders
    steps:
      - buyer -> web: Places the order
      - web -> api: {says: Sends it on, protocol: https}
      - api -> buyer: Emails a receipt
nodes:
  buyer: {type: actor}
  web: {type: webclient}
  api: {type: service}
connects:
  - buyer -> web: HTTPS
  - web -> api: HTTPS
  - web -> api: SFTP
  - buyer -> api
`;

test('journeys become CALM flows, naming connections by the parts', async () => {
  const {arch, findings} = await converted(DESIGN.replace('    steps:\n      - buyer -> web: Places the order\n' +
    '      - web -> api: {says: Sends it on, protocol: https}\n', '    steps:\n      - buyer -> web: Places the order\n' +
    '      - web -> api: {says: Sends it on, protocol: https}\n      - api -> web: {says: Confirms it, protocol: SFTP}\n'));
  assert.deepEqual(arch.flows, [{'unique-id': 'order', name: 'A customer orders', description: 'A customer orders', transitions: [
    {'relationship-unique-id': 'r-buyer-web', 'sequence-number': 1, description: 'Places the order', direction: 'source-to-destination'},
    {'relationship-unique-id': 'r-web-api', 'sequence-number': 2, description: 'Sends it on', direction: 'source-to-destination'},
    {'relationship-unique-id': 'r-web-api-2', 'sequence-number': 3, description: 'Confirms it', direction: 'destination-to-source'},
    {'relationship-unique-id': 'r-buyer-api', 'sequence-number': 4, description: 'Emails a receipt', direction: 'destination-to-source'},
  ]}]);
  assert.deepEqual(findings.filter(f => /not a known key/.test(f.message)), []);
});

for (const [what, from, to, line, message] of [
  ['a step with no connection', 'buyer -> web: Places the order', 'web -> web: Places the order', 6, /no connection between 'web' and 'web'/],
  ['a step between two connections', '{says: Sends it on, protocol: https}', 'Sends it on', 7, /two connections.*"protocol"/],
  ['a protocol no connection has', 'protocol: https', 'protocol: ftp', 7, /no connection between 'web' and 'api' with protocol 'ftp'/],
  ['an unknown part', 'buyer -> web: Places', 'byer -> web: Places', 6, /no node called 'byer'/],
  ['a step with no words', 'buyer -> web: Places the order', 'buyer -> web', 6, /says what happens/],
  ['an unknown key on a journey', 'name: A customer orders', 'nmae: A customer orders', 4, /journey 'order' has no key called 'nmae'/],
  ['an unknown key on a step', 'says: Sends it on, protocol', 'says: Sends it on, protocl', 7, /has no key called 'protocl'/],
  ['a journey with no steps', /steps:(\n {6}.*)+/, 'steps: []', 5, /journey 'order' needs steps/],
  ['an unknown style', 'title: Orders', 'title: Orders\nflow-style: sideways', 2, /"flow-style" is context, steps or zones/],
  ['zones without zones', 'title: Orders', 'title: Orders\nflow-style: [context, zones]', 2, /"zones" needs environments and zones/],
  ['an id that cannot name a file', '  order:', '  ../order:', 3, /'..\/order' cannot name a file/],
])
  test(`${what} is an error at its line`, async () => {
    await assert.rejects(converted(DESIGN.replace(from, to)), error => message.test(error.message) && error.line === line);
  });

test('journeys whose ids differ only in case are an error', async () => {
  await assert.rejects(converted(DESIGN.replace('nodes:\n', '  Order: {steps: [{buyer -> web: x}]}\nnodes:\n')), /differ only in case/);
});

test('a journey can carry controls, written as anywhere else', async () => {
  const {arch} = await converted(DESIGN.replace('name: A customer orders', 'controls: [SEC-LOG-01]'));
  assert.equal(arch.flows[0].name, 'order');
  assert.ok(arch.flows[0].controls);
});

test('a use of a block stands for its exposed part in a step', async () => {
  const {arch} = await converted(`blocks: {source: ./blocks}
nodes:
  buyer: {type: actor}
  shop: {use: shop}
connects:
  - buyer -> shop: HTTPS
flows:
  order: {steps: [{buyer -> shop: Buys}, {shop.web -> shop.db: Saves}]}
`, {shop: 'expose: web\nnodes:\n  web: {type: webclient}\n  db: {type: database}\nconnects:\n  - web -> db: TLS\n'});
  assert.deepEqual(arch.flows[0].transitions.map(t => t['relationship-unique-id']), ['r-buyer-shop.web', 'r-shop.web-shop.db']);
});

test('flows written in CALM\'s own form pass through', async () => {
  const written = [{'unique-id': 'f', name: 'F', description: 'd', transitions: []}];
  const {arch} = await converted(`flows: ${JSON.stringify(written)}\nnodes:\n  a: {type: service}\n`);
  assert.deepEqual(arch.flows, written);
});
