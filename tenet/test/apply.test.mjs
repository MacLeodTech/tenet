import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {run} from '../src/pipeline.mjs';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const source = path('../../standards');
const tenet = (...args) => spawnSync(process.execPath, [path('../bin/tenet.mjs'), ...args], {encoding: 'utf8'});
function project(text) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-apply-'));
  writeFileSync(join(dir, 'x.yaml'), text);
  return {dir, file: join(dir, 'x.yaml'), svg: join(dir, 'x.svg')};
}
const using = (sets, rest = 'nodes: {db: {type: database}}', from = source) =>
  `standards: {source: ${from}, version: v1, sets: [${sets}]}\n${rest}\n`;
const findings = r => JSON.parse(r.stdout);

test('a missing required control fails and marks the part', () => {
  const p = project(using('personal-data'));
  const r = tenet('render', p.file, '--format', 'json');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.source === 'standards' && f.element === 'db' && f.control === 'SEC-DATA-01' && f.severity === 'error'));
  assert.ok(!findings(r).some(f => /not supported/.test(f.message)));
  assert.match(readFileSync(p.svg, 'utf8'), /class="tenet-fail" data-for="db"/);
});

test("a set's pattern is checked", () => {
  const r = tenet('render', project(using('personal-data')).file, '--format', 'json');
  assert.ok(findings(r).some(f => f.source === 'validate' && f.severity === 'error'), r.stdout);
});

test('a waiver in the design is applied', () => {
  const rest = `nodes: {shop: {type: system}}
waivers:
  - {control: SEC-SECRET-01, element: shop, reason: no code, approved-by: security, expires: 2999-01-01}`;
  const r = tenet('render', project(using('baseline', rest)).file, '--format', 'json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.severity === 'warning' && /waived by security until 2999-01-01/.test(f.message)), r.stdout);
});

test('the standards library replaces the built-in one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-own-'));
  cpSync(path('../../controls'), join(dir, 'controls'), {recursive: true});
  const schema = join(dir, 'controls/schemas/sec-tls-01.requirement.json');
  writeFileSync(schema, readFileSync(schema, 'utf8').replaceAll('SEC-TLS-01', 'ORG-TLS-9'));
  const example = join(dir, 'controls/examples/sec-tls-01.control.json');
  const control = JSON.parse(readFileSync(example, 'utf8'));
  control.config['control-id'] = 'ORG-TLS-9';
  writeFileSync(join(dir, 'controls/examples/sec-tls-01.control.json'), JSON.stringify(control));
  writeFileSync(join(dir, 'standards.yaml'), 'library: controls\nsets: {s: [{control: ORG-TLS-9, on: {node-type: service}}]}\n');
  const own = tenet('render', project(using('s', 'nodes: {a: {type: service, controls: [ORG-TLS-9]}}', dir)).file);
  assert.equal(own.status, 0, own.stdout + own.stderr);
  const builtIn = tenet('render', project(using('s', 'nodes: {a: {type: service, controls: [SEC-TLS-01]}}', dir)).file);
  assert.equal(builtIn.status, 1);
  assert.match(builtIn.stdout, /unknown control 'SEC-TLS-01'/);
});

test('standards that cannot be applied never pass', () => {
  for (const [text, status, message] of [
    [using('nope'), 2, /nope/],
    [using('baseline', 'nodes: {a: {type: service}}', '/nonexistent'), 2, /could not fetch/],
    ['standards: {source: x}\nnodes: {a: {type: service}}', 1, /x\.yaml:1: .*sets/],
    ['standards: {source: x, sets: []}\nnodes: {a: {type: service}}', 1, /sets/],
    ['standards: {sets: [baseline]}\nnodes: {a: {type: service}}', 1, /source/],
    ['standards: {source: x, sets: [a], set: [b]}\nnodes: {a: {type: service}}', 1, /set\b/],
    ['standards:\nnodes: {a: {type: service}}', 1, /standards/],
    ['nodes: {a: {type: service}}\nwaivers: {control: x}', 1, /waivers/],
  ]) {
    const p = project(text);
    const r = tenet('render', p.file);
    assert.equal(r.status, status, text + r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, message);
    assert.ok(!readFileSync(p.svg, 'utf8').includes('All design checks pass'));
  }
});

test('--library cannot be mixed with standards, and watch does not update them', () => {
  const p = project(using('baseline', 'nodes: {a: {type: system}}'));
  const r = tenet('render', p.file, '--library', path('../../controls'));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /--library/);
  assert.equal(tenet('watch', p.file, '--update-standards').status, 2);
});

test('the worked example passes', async () => {
  const {findings: found, ran} = await run(path('../../examples/order-system-standards.tenet.yaml')); // writes nothing
  assert.ok(ran);
  assert.deepEqual(found.filter(f => f.severity === 'error'), []);
});
