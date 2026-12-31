// What the review of the context view found.
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {contextModel} from '../src/context.mjs';
import {drawContext} from '../src/context-draw.mjs';
import {libraryFor} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';
import {design} from './changes-fixture.mjs';

async function converted(text, blocks = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'context-review-'));
  mkdirSync(join(dir, 'blocks'));
  for (const [name, content] of Object.entries(blocks)) writeFileSync(join(dir, 'blocks', `${name}.yaml`), content);
  const file = join(dir, 'design.tenet.yaml');
  writeFileSync(file, text);
  return convert(text, (await libraryFor(file, text, {})).lib);
}
async function modelled(text, blocks) {
  const {arch, meta, findings} = await converted(text, blocks);
  return contextModel(arch, findings, meta.blocks);
}
const page = async text => drawContext(await modelled(text), {checked: true, repo: true, zones: null});

const HTTPS = 'customer -> waf: HTTPS';
const twice = (first, second) => text => `context: {}\n${text.replace(HTTPS, `customer -> waf: {protocol: HTTPS, ${first}}\n  - customer -> waf: {protocol: HTTPS, ${second}}`)}`;
const diffed = async (before, after) => changes(await readSide(design(before)), await readSide(design(after)));
const groups = list => [...new Set(list.map(c => c.group))];

test('descriptions swapped between two connections need the board', async () => {
  const list = await diffed(twice('status: retiring, says: Card payments', 'status: retained, says: Marketing'),
    twice('status: retiring, says: Marketing', 'status: retained, says: Card payments'));
  assert.deepEqual(groups(list), ['board'], JSON.stringify(list));
});

test('one of two connections reworded is only noted', async () => {
  const list = await diffed(twice('status: retiring, says: Card payments', 'status: retained, says: Marketing'),
    twice('status: retiring, says: Payments by card', 'status: retained, says: Marketing'));
  assert.deepEqual(groups(list), ['noted'], JSON.stringify(list));
});

test('a changed description on a containment is listed', async () => {
  const side = says => text => `context: {}\n${text}relationships:\n  - unique-id: held\n    says: ${says}\n` +
    '    relationship-type: {deployed-in: {container: customer, nodes: [waf]}}\n';
  assert.ok((await diffed(side('a'), side('b'))).length);
});

test('an outside box says so wherever it stands', async () => {
  const svg = await page('context: {}\nnodes:\n  s: {type: service, area: solution, runtime: {external: true}}\n');
  assert.match(svg, />Service, outside</);
});

test('a vendor with parts inside parts is outside', async () => {
  const model = await modelled(`context: {}
nodes:
  v: {type: system, contains: [g]}
  g: {type: system, contains: [a, b]}
  a: {type: service, runtime: {external: true}}
  b: {type: service, runtime: {external: true}}
`);
  assert.equal(model.boxes[0].area, 'outbound');
});

const SHOP = `nodes:
  db: {type: database, status: retiring, notes: [Holds card data]}
`;
for (const [key, value] of [['status', 'retained'], ['notes', '[fine]']])
  test(`a use cannot replace the ${key} a block wrote`, async () => {
    await assert.rejects(converted(`context: {}\nblocks: {source: ./blocks}\nnodes:\n  s: {use: shop, parts: {db: {${key}: ${value}}}}\n`,
      {shop: SHOP}), new RegExp(`'${key}' of 'db' is set by block 'shop'`));
  });

test('without context a use takes none of the new keys, as before', async () => {
  const text = use => `blocks: {source: ./blocks}\nnodes:\n  s: {${use}}\n`;
  await assert.rejects(converted(text('use: shop, status: new'), {shop: SHOP}), /takes no 'status'/);
  await assert.rejects(converted(text('use: shop, parts: {db: {area: solution}}'), {shop: SHOP}),
    /'area' of 'db' cannot be set by a design: a use may give a part name, description, controls, runtime, and/);
});

test('the status of a connection inside a box is counted on the page', async () => {
  const text = `context: {}
nodes:
  a: {type: system, contains: [b, c]}
  b: {type: service}
  c: {type: service}
connects:
  - b -> c: {protocol: HTTP, status: retiring}
`;
  assert.deepEqual((await modelled(text)).inner, [['retiring', 1]]);
  const svg = await page(text);
  assert.ok(svg.includes('1 connection retiring inside a box, not drawn here'));
  assert.ok(svg.slice(svg.indexOf('tenet-legend')).includes('Retiring'));
});

test('a line into something inside a retiring group is retiring', async () => {
  const model = await modelled(`context: {}
nodes:
  a: {type: system, contains: [b]}
  b: {type: system, contains: [c], status: retiring}
  c: {type: service}
  x: {type: service}
connects:
  - x -> c
`);
  assert.equal(model.lines[0].status, 'retiring');
});

test('a part held by two boxes is said by both', async () => {
  const model = await modelled(`context: {}
nodes:
  s: {type: system, contains: [d]}
  k: {type: system, contains: [d]}
  d: {type: database, status: retiring}
`);
  assert.deepEqual(model.boxes.map(b => b.inside), [[['retiring', 1]], [['retiring', 1]]]);
});

test('parts inside a firewall have boxes, and a held firewall is counted once', async () => {
  const model = await modelled(`context: {}
environments: {prod: {}}
zones: {dmz: {}, app: {}}
nodes:
  w: {type: network, guards: [dmz, app], contains: [f]}
  f: {type: service, zone: app, environment: prod}
  s: {type: system, contains: [v]}
  v: {type: network, guards: [dmz, app], status: retiring}
`);
  assert.deepEqual(model.boxes.map(b => b.id), ['f', 's']);
  assert.equal(model.boxes[1].inside, null);
  assert.deepEqual(model.walls, [['retiring', 1]]);
});

test('render says the repository was not checked, and check does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'context-review-'));
  const file = join(dir, 'd.tenet.yaml');
  writeFileSync(file, 'context: {}\nnodes:\n  a: {type: service}\n');
  const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
  const drawn = command => {
    spawnSync(process.execPath, [bin, command, file, '--repo', dir]);
    return readFileSync(join(dir, 'd.context.svg'), 'utf8');
  };
  assert.match(drawn('render'), /The repository was not checked/);
  assert.doesNotMatch(drawn('check'), /not checked/);
});

test('a person is not marked outside', async () => {
  const svg = await page('context: {}\nnodes:\n  staff: {type: actor, runtime: {external: true}}\n');
  assert.ok(svg.includes('>Person<') && !svg.includes('outside'));
});

test('a part is drawn as its icon or its resource says, as on the other pictures', async () => {
  const svg = await page(`context: {}
nodes:
  a: {type: service, icon: database}
  b: {type: service, runtime: {terraform-address: azurerm_key_vault.main}}
`);
  assert.ok(svg.includes('>Database<') && svg.includes('>Secrets<') && !svg.includes('>Service<'), svg);
});

test('a misspelled key is pointed out, and only where context reads it', async () => {
  const text = `context: {}
nodes:
  a: {type: service, Status: retiring, are: supporting, note: [x], owner: me}
  b: {type: service}
connects:
  - a -> b: {protocol: HTTPS, say: Hello}
`;
  const warned = async t => (await converted(t)).findings.filter(f => /did you mean/.test(f.message))
    .map(f => [f.severity, f.element, f.line, f.message.match(/"(\w+)"\?/)[1]]);
  assert.deepEqual(await warned(text), [['warning', 'a', 3, 'status'], ['warning', 'a', 3, 'area'], ['warning', 'a', 3, 'notes'],
    ['warning', 'r-a-b', 6, 'says']]);
  assert.deepEqual(await warned(text.replace('context: {}\n', '')), []);
});

test('boxes with one name are told apart', async () => {
  const model = await modelled(`context: {}
blocks: {source: ./blocks}
nodes:
  one: {use: shop}
  two: {use: shop}
  c: {type: service, name: Alone}
`, {shop: 'title: Shop\nnodes:\n  db: {type: database}\n'});
  assert.deepEqual(model.boxes.map(b => b.name), ['Shop (one)', 'Shop (two)', 'Alone']);
});
