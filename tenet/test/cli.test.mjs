import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const example = readFileSync(path('../../examples/order-system.tenet.yaml'), 'utf8');
const tenet = (...args) => spawnSync(process.execPath, [path('../bin/tenet.mjs'), ...args], {encoding: 'utf8'});
function project(text = example) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  writeFileSync(join(dir, 'orders.tenet.yaml'), text);
  return {dir, file: join(dir, 'orders.tenet.yaml'), svg: join(dir, 'orders.svg'), json: join(dir, 'orders.architecture.json')};
}

test('render writes a diagram and valid CALM', () => {
  const p = project();
  const r = tenet('render', p.file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(readFileSync(p.svg, 'utf8').includes('All design checks pass'));
  assert.match(JSON.parse(readFileSync(p.json)).$id, /orders\.architecture\.json$/);
  const calm = spawnSync(process.execPath, [path('../node_modules/@finos/calm-cli/dist/index.js'), 'validate', '-a', p.json,
    '-u', path('../../controls/url-map.json'), '--strict'], {cwd: path('../../controls')});
  assert.equal(calm.status, 0, String(calm.stdout));
});

test('a weakened control fails and is marked', () => {
  const p = project(example.replace('retention-days: 365', 'retention-days: 30'));
  const r = tenet('render', p.file);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /SEC-LOG-01/);
  assert.match(readFileSync(p.svg, 'utf8'), /class="tenet-fail" data-for="api"/);
});

test('bad YAML exits 1 with the line, leaving a banner', () => {
  const p = project('nodes:\n  a: {type: service, controls: [NOPE]}');
  const r = tenet('render', p.file);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /orders\.tenet\.yaml:2: unknown control 'NOPE'/);
  assert.match(readFileSync(p.svg, 'utf8'), /tenet-banner/);
});

test('a name with markup characters still renders', () => {
  const p = project('nodes: {a: {type: service, name: \'A <b> & "c"\'}}');
  assert.equal(tenet('render', p.file).status, 0);
});

test('check finds a committed secret file', () => {
  const p = project('nodes: {shop: {type: system, controls: [SEC-SECRET-01]}}');
  const repo = mkdtempSync(join(tmpdir(), 'tenet-repo-'));
  cpSync(path('../../controls/tests/fixture/repo'), repo, {recursive: true});
  writeFileSync(join(repo, '.env'), 'KEY=1\n');
  const r = tenet('check', p.file, '--repo', repo, '--format', 'json');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(JSON.parse(r.stdout).some(f => f.control === 'SEC-SECRET-01' && f.file === '.env'));
});

test('markdown report', () => {
  const p = project(example.replace('retention-days: 365', 'retention-days: 30'));
  assert.match(tenet('render', p.file, '--format', 'markdown').stdout, /\| error \|.*SEC-LOG-01/);
});

test('usage errors and checks that cannot run exit 2', () => {
  assert.equal(tenet().status, 2);
  assert.equal(tenet('render', '/nonexistent.yaml').status, 2);
  assert.equal(tenet('render', 'x.yaml', '--bogus').status, 2);
  const p = project();
  const r = spawnSync(process.execPath, [path('../bin/tenet.mjs'), 'render', p.file],
    {encoding: 'utf8', env: {...process.env, CALM: '/nonexistent'}});
  assert.equal(r.status, 2);
  assert.ok(!readFileSync(p.svg, 'utf8').includes('All design checks pass'));
  assert.ok(existsSync(p.json));
});

test('an input named like an output is not overwritten', () => {
  const p = project();
  const file = join(p.dir, 'x.architecture.json');
  writeFileSync(file, 'nodes: {a: {type: service}}');
  assert.equal(tenet('render', file).status, 2);
  assert.equal(readFileSync(file, 'utf8'), 'nodes: {a: {type: service}}');
});

test('any failure replaces a passing picture with a banner', () => {
  const p = project();
  assert.equal(tenet('render', p.file).status, 0);
  writeFileSync(p.file, 'nodes: {a: {type: service}}\npattern: missing.pattern.json\n');
  const unreadable = project();
  assert.equal(tenet('render', unreadable.file).status, 0);
  writeFileSync(unreadable.file, 'nodes: {s: {type: system, contains: [s]}}\n');
  for (const q of [p, unreadable]) {
    const r = tenet('render', q.file);
    const svg = readFileSync(q.svg, 'utf8');
    if (r.status !== 0) assert.ok(!svg.includes('All design checks pass'), r.stdout + r.stderr);
  }
});

test('an internal failure banners the old picture and exits 2', () => {
  const p = project();
  assert.equal(tenet('render', p.file).status, 0);
  writeFileSync(p.file, 'nodes: {a: {type: service}}\n');
  const r = tenet('render', p.file, '--library', p.file);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const svg = readFileSync(p.svg, 'utf8');
  assert.ok(svg.includes('tenet-banner') && !svg.includes('All design checks pass'), r.stderr);
});

test('a repository that does not exist is not a pass', () => {
  const p = project();
  for (const repo of ['/does-not-exist', p.file]) {
    const r = tenet('check', p.file, '--repo', repo);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /No problems/);
  }
});

test('a code check that looked at no files says it verified nothing', () => {
  const p = project('nodes: {a: {type: service, controls: [SEC-TLS-01]}}');
  const r = tenet('check', p.file, '--repo', p.dir, '--format', 'json');
  assert.ok(JSON.parse(r.stdout).some(f => f.severity === 'warning' && f.control === 'SEC-TLS-01' && /not verified/.test(f.message)), r.stdout);
});

test('every failure of a design-wide control can be waived', () => {
  const weak = `nodes: {a: {type: service}}
controls:
  transport:
    description: t
    requirements:
      - requirement-url: https://controls.example.invalid/security/sec-tls-01.requirement.json
        config: {control-id: SEC-TLS-01, name: Encryption in transit, description: d, minimum-tls-version: "1.0",
          mutual-tls: false, enforcement: [{check: forbid-file, paths: [.env], message: no env}]}
`;
  const errors = r => JSON.parse(r.stdout).filter(f => f.severity === 'error');
  const run = text => {
    const p = project(text);
    writeFileSync(join(p.dir, '.env'), 'x');
    return tenet('check', p.file, '--repo', p.dir, '--format', 'json');
  };
  const before = run(weak);
  assert.equal(before.status, 1, before.stdout + before.stderr);
  assert.ok(errors(before).length > 1);
  assert.deepEqual([...new Set(errors(before).map(f => `${f.element} ${f.control}`))], ['null SEC-TLS-01']);
  const after = run(`${weak}waivers:
  - {control: SEC-TLS-01, scope: design, reason: legacy, approved-by: security, expires: 2999-01-01}\n`);
  assert.equal(after.status, 0, after.stdout + after.stderr);
});
