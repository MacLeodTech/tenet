import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {diff} from '../src/diff.mjs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {libraryFor, run} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const POSTGRES = `title: Private PostgreSQL
expose: server
nodes:
  server: {type: database, controls: [SEC-TLS-01]}
  endpoint: {type: network}
connects:
  - endpoint -> server: TLS
`;
const DESIGN = `blocks: {source: ./blocks}
nodes:
  orders-db:
    use: private-postgres
    parts:
      server: {runtime: {terraform-address: module.orders.server}}
  billing-db: {use: private-postgres}
  api: {type: service}
connects:
  - api -> orders-db: TLS
  - api -> billing-db.endpoint: TLS
`;

function project(design = DESIGN, block = POSTGRES) {
  const dir = mkdtempSync(join(tmpdir(), 'blocks-'));
  mkdirSync(join(dir, 'blocks'));
  writeFileSync(join(dir, 'blocks', 'private-postgres.yaml'), block);
  writeFileSync(join(dir, 'design.tenet.yaml'), design);
  return {dir, file: join(dir, 'design.tenet.yaml')};
}
async function read(design, block) {
  const {file} = project(design, block);
  const text = readFileSync(file, 'utf8');
  const {lib} = await libraryFor(file, text, {});
  return convert(text, lib);
}
const ids = list => list.map(n => n['unique-id']);
const ends = arch => arch.relationships.filter(r => r['relationship-type'].connects)
  .map(r => `${r['relationship-type'].connects.source.node} -> ${r['relationship-type'].connects.destination.node}`);
const fails = (design, pattern, line, block) => assert.rejects(read(design, block), error => {
  assert.equal(error.name, 'DesignError', error.message);
  assert.match(error.message, pattern);
  if (line) assert.equal(error.line, line, error.message);
  return true;
});

test('each use becomes a container holding the block\'s parts', async () => {
  const {arch, where} = await read();
  assert.deepEqual(ids(arch.nodes), ['orders-db', 'orders-db.server', 'orders-db.endpoint',
    'billing-db', 'billing-db.server', 'billing-db.endpoint', 'api']);
  const [box, server] = arch.nodes;
  assert.equal(box['node-type'], 'system');
  assert.equal(box.name, 'Private PostgreSQL');
  assert.deepEqual(server.metadata, [{runtime: {'terraform-address': 'module.orders.server'}}]);
  assert.ok(server.controls);
  assert.deepEqual(arch.relationships.find(r => r['unique-id'] === 'c-orders-db')['relationship-type']['composed-of'],
    {container: 'orders-db', nodes: ['orders-db.server', 'orders-db.endpoint']});
  assert.deepEqual(ends(arch), ['api -> orders-db.server', 'api -> billing-db.endpoint',
    'orders-db.endpoint -> orders-db.server', 'billing-db.endpoint -> billing-db.server']);
  assert.equal(where('orders-db.server', null), 6);
  assert.equal(where('billing-db.server', 'SEC-TLS-01'), 7);
});

test('a use can add to a block and cannot change what the block says', async () => {
  const added = await read(DESIGN.replace('{use: private-postgres}',
    '{use: private-postgres, name: Billing, controls: [SEC-PIN-01], parts: {server: {controls: [SEC-SECRET-01]}}}'));
  const node = id => added.arch.nodes.find(n => n['unique-id'] === id);
  assert.equal(node('billing-db').name, 'Billing');
  assert.ok(node('billing-db').controls);
  const applied = Object.values(node('billing-db.server').controls).flatMap(d => d.requirements)
    .map(r => r.config['control-id']);
  assert.deepEqual(applied.sort(), ['SEC-SECRET-01', 'SEC-TLS-01']);
  await fails(DESIGN.replace('{runtime: {terraform-address: module.orders.server}}', '{type: service}'),
    /'type' of 'server'.*block 'private-postgres'/, 6);
  await fails(DESIGN, /'terraform-address'/, 6,
    POSTGRES.replace('{type: database,', '{type: database, runtime: {terraform-address: a.b},'));
});

test('mistakes are reported at the line in the design', async () => {
  await fails(DESIGN.replace('use: private-postgres\n', 'use: no-such\n'), /no block called 'no-such'/, 4);
  await fails(DESIGN.replace('use: private-postgres\n', 'use: ../design\n'), /not a block name/, 4);
  await fails(DESIGN.replace('      server:', '      sever:'), /block 'private-postgres' has no part 'sever'/, 6);
  await fails(DESIGN.replace('{use: private-postgres}', '{use: private-postgres, type: database}'), /'type'/, 7);
  await fails(DESIGN.replace('blocks: {source: ./blocks}\n', ''), /"blocks"/);
  await fails(DESIGN, /exposes no part/, 10, POSTGRES.replace('expose: server\n', ''));
  await fails(DESIGN, /block 'private-postgres'.*unknown control 'SEC-NO-01'/, 4, POSTGRES.replace('SEC-TLS-01', 'SEC-NO-01'));
  await fails(DESIGN, /block 'private-postgres'.*'gone'/, 4, POSTGRES.replace('endpoint -> server', 'gone -> server'));
  await fails(DESIGN, /block 'private-postgres'.*inside/, 4, POSTGRES.replace('{type: network}', '{use: other}'));
  await fails(DESIGN.replace('  api: {type: service}', '  api: {type: service}\n  orders-db.server: {type: service}'),
    /'orders-db.server'/);
  await fails(DESIGN, /"icon" of node 'orders-db.server'/, 6, POSTGRES.replace('{type: database,', '{type: database, icon: databse,'));
});

test('a design is checked and drawn with its blocks, and a finding names the block', async () => {
  const {file} = project(DESIGN.replace('- api -> orders-db: TLS', '- api -> orders-db: HTTP'),
    POSTGRES.replace('- endpoint -> server: TLS', '- endpoint -> server: {protocol: HTTP, controls: [SEC-TLS-01]}'));
  const result = await run(file, {repoChecks: true, repo: dirname(file)});
  assert.match(result.svg, /data-node-id="orders-db\.server"/);
  const found = result.findings.filter(f => String(f.element).startsWith('r-orders-db.endpoint'));
  assert.ok(found.length, JSON.stringify(result.findings));
  assert.match(found[0].message, /\(from block private-postgres\)$/);
  assert.ok(result.findings.some(f => /not pinned/.test(f.message) && /blocks/.test(f.message)));
});

test('blocks from Git are pinned, and --locked and offline keep to the pin', async () => {
  const source = mkdtempSync(join(tmpdir(), 'blocks-source-'));
  writeFileSync(join(source, 'private-postgres.yaml'), POSTGRES);
  const git = (...args) => execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'blocks'); git('tag', 'v1');
  const {dir, file} = project(DESIGN.replace('{source: ./blocks}', `{source: "file://${source}", version: v1}`));
  process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'blocks-cache-'));
  const text = readFileSync(file, 'utf8');
  await assert.rejects(libraryFor(file, text, {offline: true}), /blocks not fetched/);
  await assert.rejects(libraryFor(file, text, {locked: true}), /no pin/);
  const {lib} = await libraryFor(file, text, {});
  assert.equal(convert(text, lib).arch.nodes.length, 7);
  assert.match(readFileSync(join(dir, 'tenet.lock'), 'utf8'), /"version": "v1"/);
  assert.ok((await libraryFor(file, text, {locked: true, offline: true})).lib.blocks);
  delete process.env.TENET_CACHE;
});

test('a design without blocks is read as before', async () => {
  const {arch} = await read('nodes: {a: {type: service}}\n');
  assert.deepEqual(ids(arch.nodes), ['a']);
});

// From the review: ways a design could drop or weaken what a block requires.
test('a mis-indented setting on a connection is refused, in the design and in a block', async () => {
  await fails(DESIGN.replace('  - api -> orders-db: TLS\n', '  - api -> orders-db: TLS\n    controls: [SEC-TLS-01]\n'),
    /indentation/, 10);
  await fails(DESIGN, /block 'private-postgres'.*indentation/, 4,
    POSTGRES.replace('  - endpoint -> server: TLS\n', '  - endpoint -> server: TLS\n    controls: [SEC-TLS-01]\n'));
});

test('a use can only say where its parts are deployed', async () => {
  const use = settings => DESIGN.replace('{runtime: {terraform-address: module.orders.server}}', settings);
  for (const settings of ['{metadata: [{runtime: {compose-service: x}}]}', '{unique-id: other}', '{contains: [api]}',
    '{data-classification: none}']) await fails(use(settings), /cannot be set/, 6);
  for (const settings of ['{runtime: {external: true}}', '{runtime: {mounts-docker-socket: true}}',
    '{runtime: {allowed-sources: [0.0.0.0/0]}}']) await fails(use(settings), /cannot be set/, 6);
  await fails(DESIGN, /block 'private-postgres'.*"runtime"/, 4,
    POSTGRES.replace('{type: network}', '{type: network, metadata: [{runtime: {compose-service: a}}]}'));
  await fails(DESIGN, /block 'private-postgres'.*'unique-id'/, 4, POSTGRES.replace('{type: network}', '{type: network, unique-id: z}'));
  await fails(DESIGN, /block 'private-postgres'.*type/, 4, POSTGRES.replace('{type: network}', '{name: z}'));
});

test('a path rule in a block speaks of that use\'s own parts', async () => {
  const block = `expose: db
nodes:
  user: {type: actor}
  db:
    type: database
    controls:
      - SEC-NET-01: {enforcement: [{check: paths-must-traverse, from: user, to: db, must-pass-id: [user, shared-waf], message: m}]}
connects:
  - user -> db: TLS
`;
  const {arch} = await read('blocks: {source: ./blocks}\nnodes:\n  a: {use: private-postgres}\n', block);
  const [check] = Object.values(arch.nodes.find(n => n['unique-id'] === 'a.db').controls)[0].requirements[0].config.enforcement;
  assert.deepEqual([check.from, check.to, check['must-pass-id']], ['a.user', 'a.db', ['a.user', 'shared-waf']]);
});

test('odd ids and values are reported, not lost or crashed on', async () => {
  const {arch} = await read(`${DESIGN.replace('  api: {type: service}', '  api: {type: service}\n  __proto__: {type: database, controls: [SEC-TLS-01]}')}`);
  assert.ok(arch.nodes.find(n => n['unique-id'] === '__proto__')?.controls);
  await fails(DESIGN.replace('use: private-postgres\n', 'use: {toString: 1}\n'), /not a block name/, 4);
  await fails(DESIGN, /block 'private-postgres'.*expose/, 4, POSTGRES.replace('expose: server', 'expose: {toString: 1}'));
  await fails(DESIGN, /block 'private-postgres'.*unique-id/, 4,
    POSTGRES.replace('server: TLS', 'server: {unique-id: {toString: 1}}'));
  await fails(DESIGN.replace('- api -> orders-db: TLS', '- api -> orders-db: {unique-id: r-orders-db.endpoint-orders-db.server}'),
    /'r-orders-db.endpoint-orders-db.server'.*block/);
  await fails(`${DESIGN}  - orders-db.endpoint -> orders-db.server: HTTP\n`, /block/, 12);
});

test('a full relationship to a use lands on the exposed part', async () => {
  const {arch} = await read(`${DESIGN}relationships:
  - unique-id: full
    relationship-type: {connects: {source: {node: api}, destination: {node: billing-db}}}
`);
  assert.equal(arch.relationships.find(r => r['unique-id'] === 'full')['relationship-type'].connects.destination.node,
    'billing-db.server');
});

test('a block file cannot lead out of its folder, and an error does not print a file\'s lines', async () => {
  const {dir, file} = project();
  writeFileSync(join(dir, 'secret.txt'), 'TOKEN: s3cret : oops\n');
  symlinkSync(join(dir, 'secret.txt'), join(dir, 'blocks', 'linked.yaml'));
  writeFileSync(join(dir, 'blocks', 'bad.yaml'), 'TOKEN: s3cret : oops\n');
  for (const [name, pattern] of [['linked', /outside/], ['bad', /block 'bad'/]]) {
    writeFileSync(file, `blocks: {source: ./blocks}\nnodes:\n  a: {use: ${name}}\n`);
    await assert.rejects(run(file), error => pattern.test(error.message) && !error.message.includes('s3cret'));
  }
  writeFileSync(file, `blocks: {source: "${join(dir, 'blocks')}"}\nnodes:\n  a: {use: bad}\n`);
  await assert.rejects(run(file), /starting with "\.\/"/);
  writeFileSync(file, 'blocks: {source: ./blocks, version: v1}\nnodes:\n  a: {use: bad}\n');
  await assert.rejects(run(file), /takes no version/);
});

test('diff reads each design with its own blocks', async () => {
  const {dir, file} = project();
  mkdirSync(join(dir, 'v2'));
  writeFileSync(join(dir, 'v2', 'private-postgres.yaml'), POSTGRES.replace(', controls: [SEC-TLS-01]', ''));
  writeFileSync(join(dir, 'built.tenet.yaml'), DESIGN.replace('./blocks', './v2'));
  const {findings} = await diff(file, join(dir, 'built.tenet.yaml'));
  assert.ok(findings.some(f => f.control === 'SEC-TLS-01'), JSON.stringify(findings));
});
