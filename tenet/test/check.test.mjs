import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadLibrary} from '../src/library.mjs';
import {checkDesign, checkRepo} from '../src/check.mjs';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const lib = loadLibrary([path('../../controls')]);
const fixture = path('../../controls/tests/fixture/repo');
const sample = () => JSON.parse(readFileSync(join(fixture, 'architecture/sample.architecture.json')));
const config = (arch, list, id, domain) => arch[list].find(e => e['unique-id'] === id).controls[domain].requirements[0].config;
const errors = r => r.findings.filter(f => f.severity === 'error');

test('the clean sample has no errors', async () => {
  const r = await checkDesign(sample(), {urlMap: lib.urlMap});
  assert.equal(r.ran, true);
  assert.deepEqual(errors(r), []);
});

test('weakened controls name the node or relationship and the control', async () => {
  const arch = sample();
  config(arch, 'nodes', 'api', 'audit')['retention-days'] = 30;
  config(arch, 'relationships', 'r-web-api', 'transport')['minimum-tls-version'] = '1.0';
  const found = errors(await checkDesign(arch, {urlMap: lib.urlMap}));
  assert.ok(found.some(f => f.element === 'api' && f.control === 'SEC-LOG-01' && /90/.test(f.message)), JSON.stringify(found));
  assert.ok(found.some(f => f.element === 'r-web-api' && f.control === 'SEC-TLS-01'), JSON.stringify(found));
  assert.ok(found.some(f => f.message === 'retention-days: must be >= 90'), JSON.stringify(found));
});

test('a route that bypasses the WAF', async () => {
  const arch = sample();
  arch.relationships.push({'unique-id': 'r-bypass', protocol: 'HTTPS',
    'relationship-type': {connects: {source: {node: 'user'}, destination: {node: 'web'}}}});
  const found = errors(await checkDesign(arch, {urlMap: lib.urlMap}));
  assert.ok(found.some(f => f.control === 'SEC-NET-01' && f.source === 'enforce'), JSON.stringify(found));
});

test('a requirement that cannot be loaded is never a pass', async () => {
  const arch = sample();
  arch.nodes.find(n => n['unique-id'] === 'api').controls.audit.requirements[0]['requirement-url'] =
    'https://controls.example.invalid/security/missing.requirement.json';
  const r = await checkDesign(arch, {urlMap: lib.urlMap});
  assert.ok(!r.ran || errors(r).length > 0, JSON.stringify(r));
});

test('a pattern the design breaks', async () => {
  const r = await checkDesign(sample(), {urlMap: lib.urlMap, patternPath: path('../../templates/starter/baseline.pattern.json')});
  assert.ok(errors(r).length > 0);
});

test('a missing tool means checks did not run', async () => {
  for (const tool of [{calm: '/nonexistent'}, {python: '/nonexistent'}]) {
    const r = await checkDesign(sample(), {urlMap: lib.urlMap, ...tool});
    assert.equal(r.ran, false);
    assert.ok(errors(r).length > 0);
  }
});

test('repository checks report file and line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  cpSync(fixture, dir, {recursive: true});
  writeFileSync(join(dir, 'src/ui/views.py'), 'from src.db import models\n');
  const r = await checkRepo(sample(), {repo: dir, tfshow: path('../../controls/tests/fixture/plan.json')});
  assert.equal(r.ran, true);
  const layer = r.findings.find(f => f.control === 'SEC-LAYER-01');
  assert.deepEqual([layer.element, layer.file, layer.line], ['web', 'src/ui/views.py', 1]);
});

test('a message from a tool that failed has no terminal colour codes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-calm-')), calm = join(dir, 'calm.js');
  writeFileSync(calm, 'process.stderr.write("\\x1b[31merror\\x1b[39m: no luck\\n");\nprocess.exit(1);\n');
  const r = await checkDesign(sample(), {urlMap: lib.urlMap, calm});
  assert.equal(r.findings.find(f => f.source === 'validate').message, 'validate did not run: error: no luck');
});
