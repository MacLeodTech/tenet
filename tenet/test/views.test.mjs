import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {viewsOf, writeViews} from '../src/views.mjs';
import {watch} from '../src/watch.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));

const part = (id, type = 'service') => ({'unique-id': id, 'node-type': type, name: id, description: id});
const holds = (container, ...nodes) => ({'unique-id': `c-${container}`, 'relationship-type': {'composed-of': {container, nodes}}});
const link = (a, b, extra = {}) => ({'unique-id': `r-${a}-${b}`, 'relationship-type': {connects: {source: {node: a}, destination: {node: b}}}, ...extra});
const control = id => ({security: {description: 's', requirements: [{'requirement-url': 'u', config: {'control-id': id}}]}});
const error = element => ({severity: 'error', element, control: 'X', message: 'bad'});

const arch = () => ({
  nodes: [part('user', 'actor'), part('edge', 'system'), part('gate'), part('claims', 'system'), part('api'), part('db', 'database'),
    part('pay', 'system'), part('pay-api'), part('ledger', 'database')],
  relationships: [holds('edge', 'gate'), holds('claims', 'api', 'db'), holds('pay', 'pay-api', 'ledger'),
    link('user', 'gate'), link('gate', 'api', {protocol: 'HTTPS'}), link('gate', 'db', {protocol: 'HTTPS'}),
    link('api', 'db'), link('api', 'pay-api'), link('pay-api', 'ledger')],
});
const view = (key, a = arch(), findings = []) => viewsOf(a, findings).find(v => v.key === key);
const ids = v => v.arch.nodes.map(n => n['unique-id']);
const arrows = v => v.arch.relationships.filter(r => r['relationship-type'].connects)
  .map(r => `${r['relationship-type'].connects.source.node}>${r['relationship-type'].connects.destination.node}`);

test('one overview and one view for each top-level group', () => {
  assert.deepEqual(viewsOf(arch(), []).map(v => v.key), ['overview', 'view-edge', 'view-claims', 'view-pay']);
});

test('a design with no groups has no views', () => {
  assert.deepEqual(viewsOf({nodes: [part('a'), part('b')], relationships: [link('a', 'b')]}, []), []);
});

test('the overview collapses groups and merges arrows', () => {
  const v = view('overview');
  assert.deepEqual(ids(v), ['user', 'edge', 'claims', 'pay']);
  assert.deepEqual(arrows(v), ['user>edge', 'edge>claims', 'claims>pay']);
  assert.equal(v.arch.relationships.find(r => r['unique-id'] === 'v-edge-claims').protocol, 'HTTPS');
});

test('a merged arrow keeps a protocol and controls only when every connection has them', () => {
  const a = arch();
  a.relationships[4] = link('gate', 'api', {protocol: 'HTTP', controls: control('SEC-TLS-01')});
  const merged = view('overview', a).arch.relationships.find(r => r['unique-id'] === 'v-edge-claims');
  assert.equal(merged.protocol, undefined);
  assert.equal(merged.controls, undefined);
});

test('a group is red when a part, a connection inside it or its containment fails', () => {
  for (const element of ['db', 'r-api-db', 'c-claims', 'claims', 'r-gate-api'])
    assert.ok(view('overview', arch(), [error(element)]).failed.has('claims'), element);
  assert.equal(view('overview', arch(), [error('ledger')]).failed.has('claims'), false);
  assert.equal(view('overview', arch(), [{...error('db'), severity: 'warning'}]).failed.has('claims'), false);
});

test('a group view shows its parts and direct neighbours in their groups', () => {
  const v = view('view-claims');
  assert.deepEqual(ids(v), ['edge', 'gate', 'claims', 'api', 'db', 'pay', 'pay-api']);
  assert.deepEqual(arrows(v), ['gate>api', 'gate>db', 'api>db', 'api>pay-api']);
  assert.deepEqual(v.arch.relationships.find(r => r['unique-id'] === 'c-pay')['relationship-type']['composed-of'].nodes, ['pay-api']);
});

test('a group view lists what it shows and counts the errors elsewhere', () => {
  const findings = [error('db'), error('ledger'), error('r-pay-api-ledger'), error(null)];
  const v = view('view-claims', arch(), findings);
  assert.deepEqual(v.findings.map(f => f.element), ['db', null]);
  assert.equal(v.elsewhere, 2);
  assert.equal(view('overview', arch(), findings).findings.length, 4);
});

test('a nested group has no view of its own and stays inside its parent', () => {
  const a = arch();
  a.nodes.push(part('inner', 'system'));
  a.relationships.push(holds('inner', 'db'));
  a.relationships[1] = holds('claims', 'api', 'inner');
  assert.deepEqual(viewsOf(a, []).map(v => v.key), ['overview', 'view-edge', 'view-claims', 'view-pay']);
  assert.ok(ids(view('view-claims', a)).includes('db'));
});

test('a part in two groups is in both, and arrows go to the first', () => {
  const a = arch();
  a.relationships[2] = holds('pay', 'pay-api', 'ledger', 'db');
  assert.ok(ids(view('view-pay', a)).includes('db'));
  assert.deepEqual(arrows(view('overview', a)), ['user>edge', 'edge>claims', 'claims>pay']);
});

test('ids are made safe for file names, and two that collide are refused', () => {
  const named = (...groups) => ({nodes: groups.flatMap(g => [part(g, 'system'), part(`${g}!x`)]),
    relationships: groups.map(g => holds(g, `${g}!x`))});
  assert.equal(viewsOf(named('../a b'), [])[1].key, 'view-..-a-b');
  assert.throws(() => viewsOf(named('a b', 'a/b'), []), /same file name/);
});

const design = `nodes:
  user: {type: actor}
  edge: {type: system, name: Edge, contains: [gate]}
  gate: {type: service}
  claims: {type: system, name: Claims, contains: [api, db]}
  api: {type: service}
  db: {type: database}
connects:
  - user -> gate: HTTPS
  - gate -> api: HTTPS
  - api -> db: JDBC
`;

function project(text = design) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  const write = t => writeFileSync(join(dir, 'x.tenet.yaml'), t);
  write(text);
  const tenet = (...args) => spawnSync(process.execPath, [bin, ...args], {cwd: dir, encoding: 'utf8'});
  return {dir, write, tenet, render: () => tenet('render', 'x.tenet.yaml', '--views'),
    files: () => readdirSync(dir).filter(f => /overview|view-/.test(f)).sort(),
    read: f => readFileSync(join(dir, f), 'utf8')};
}

test('render --views writes the views beside the full picture', () => {
  const p = project();
  const r = p.render();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(p.files(), ['x.overview.svg', 'x.view-claims.svg', 'x.view-edge.svg']);
  assert.ok(existsSync(join(p.dir, 'x.svg')));
  assert.match(p.read('x.overview.svg'), /data-node-id="claims"/);
  assert.match(p.read('x.overview.svg'), /class="tenet-subtitle"[^>]*>Overview</);
  assert.match(p.read('x.view-claims.svg'), /class="tenet-subtitle"[^>]*>Claims</);
  assert.doesNotMatch(p.read('x.overview.svg'), /data-node-id="db"/);
});

test('the overview counts the design\'s connections, not its merged arrows', () => {
  const p = project(design.replace('  - api -> db: JDBC\n', '  - api -> db: {protocol: JDBC, controls: [SEC-TLS-01]}\n')
    .replace('  - user -> gate: HTTPS\n', '  - user -> gate: {protocol: HTTPS, controls: [SEC-TLS-01]}\n')
    .replace('  - gate -> api: HTTPS\n', '  - gate -> api: {protocol: HTTPS, controls: [SEC-TLS-01]}\n'));
  p.render();
  assert.match(p.read('x.overview.svg'), />SEC-TLS-01: all 3 connections</);
});

test('a view outlines the failing group and never claims to pass when the design fails', async () => {
  const p = project();
  await writeViews(join(p.dir, 'x.tenet.yaml'), {arch: arch(), findings: [error('db')], ran: true, passed: 'All design checks pass'});
  assert.match(p.read('x.overview.svg'), /class="tenet-fail" data-for="claims"/);
  assert.match(p.read('x.overview.svg'), /db: X bad/);
  assert.match(p.read('x.view-pay.svg'), /1 error elsewhere in the design/);
  assert.doesNotMatch(p.read('x.view-pay.svg'), /checks pass/);
});

test('a design error banners the views already there', () => {
  const p = project();
  p.render();
  p.write(design.replace('JDBC\n', 'JDBC\n  - api -> nowhere: HTTPS\n'));
  assert.equal(p.render().status, 1);
  for (const f of p.files()) assert.match(p.read(f), /tenet-banner/, f);
});

test('a group that has gone takes its view, and a file tenet did not write is kept', () => {
  const p = project();
  p.render();
  writeFileSync(join(p.dir, 'x.view-mine.svg'), '<svg/>');
  p.write(design.replace(', contains: [gate]', ''));
  assert.equal(p.render().status, 0);
  assert.deepEqual(p.files(), ['x.overview.svg', 'x.view-claims.svg', 'x.view-mine.svg']);
});

test('a design that loses all its groups loses its views', () => {
  const p = project();
  p.render();
  p.write(design.replace(', contains: [gate]', '').replace(', contains: [api, db]', ''));
  const r = p.render();
  assert.deepEqual(p.files(), []);
  assert.match(r.stderr, /no groups/);
});

test('a link where a view goes is replaced, not followed', () => {
  const p = project();
  const target = join(p.dir, 'target.txt');
  writeFileSync(target, 'keep');
  symlinkSync(target, join(p.dir, 'x.overview.svg'));
  p.render();
  assert.equal(readFileSync(target, 'utf8'), 'keep');
  assert.equal(lstatSync(join(p.dir, 'x.overview.svg')).isSymbolicLink(), false);
});

test('--views is only for render and watch', () => {
  assert.equal(project().tenet('check', 'x.tenet.yaml', '--views').status, 2);
});

test('watch --views redraws the views and banners them on a design error', async () => {
  const p = project();
  const seen = [];
  const watcher = watch(join(p.dir, 'x.tenet.yaml'), {views: true}, {onDone: r => seen.push(r)});
  const next = async n => {
    for (let i = 0; seen.length < n && i < 200; i++) await new Promise(done => setTimeout(done, 50));
    assert.ok(seen.length >= n, 'no redraw');
  };
  try {
    await next(1);
    assert.deepEqual(p.files(), ['x.overview.svg', 'x.view-claims.svg', 'x.view-edge.svg']);
    p.write(design.replace('JDBC\n', 'JDBC\n  - api -> nowhere: HTTPS\n'));
    await next(2);
    assert.match(p.read('x.overview.svg'), /tenet-banner/);
  } finally {
    watcher.close();
  }
});

test('two arrows whose box names join to the same text are both kept', () => {
  const groups = ['a', 'b-c', 'a-b', 'c'];
  const a = {nodes: groups.flatMap(g => [part(g, 'system'), part(`${g}1`)]),
    relationships: [...groups.map(g => holds(g, `${g}1`)), link('a1', 'b-c1'), link('a-b1', 'c1')]};
  const v = view('overview', a);
  assert.deepEqual(arrows(v), ['a>b-c', 'a-b>c']);
  assert.equal(new Set(v.arch.relationships.map(r => r['unique-id'])).size, 2);
});

test('letters of any language survive in a view name', () => {
  const a = {nodes: ['前端', '数据'].flatMap(g => [part(g, 'system'), part(`${g}1`)]),
    relationships: ['前端', '数据'].map(g => holds(g, `${g}1`))};
  assert.deepEqual(viewsOf(a, []).map(v => v.key), ['overview', 'view-前端', 'view-数据']);
});

test('groups that contain each other are refused', () => {
  const a = {nodes: [part('a'), part('b')], relationships: [holds('a', 'b'), holds('b', 'a')]};
  assert.throws(() => viewsOf(a, []), /contain each other/);
});

test('a folder with a view name stops neither the render nor the banner', () => {
  const p = project();
  mkdirSync(join(p.dir, 'x.view-old.svg'));
  assert.equal(p.render().status, 0);
  p.write(design.replace('JDBC\n', 'JDBC\n  - api -> nowhere: HTTPS\n'));
  assert.equal(p.render().status, 1);
  assert.match(p.read('x.overview.svg'), /tenet-banner/);
});

test('a copy of a view and the views of another design are kept', () => {
  const p = project();
  p.render();
  copyFileSync(join(p.dir, 'x.view-edge.svg'), join(p.dir, 'x.view-edge.approved.svg'));
  writeFileSync(join(p.dir, 'x.view-next.tenet.yaml'), design);
  p.tenet('render', 'x.view-next.tenet.yaml', '--views');
  assert.equal(p.render().status, 0);
  for (const f of ['x.view-edge.approved.svg', 'x.view-next.overview.svg', 'x.view-next.view-edge.svg'])
    assert.ok(existsSync(join(p.dir, f)), f);
});

test('views that cannot be made still leave the findings, the full picture and no view looking current', () => {
  const p = project();
  p.render();
  p.write(design.replace('claims: {type: system, name: Claims, contains: [api, db]}',
    'a b: {type: system, contains: [api]}\n  a/b: {type: system, contains: [db]}'));
  const r = p.render();
  assert.equal(r.status, 2);
  assert.match(r.stdout, /No problems found/);
  assert.match(r.stderr, /same file name/);
  assert.doesNotMatch(p.read('x.svg'), /tenet-banner/);
  for (const f of p.files()) assert.match(p.read(f), /tenet-banner/, f);
});
