import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadLibrary} from '../src/library.mjs';
import {evaluate, loadStandards, patternsFor} from '../src/standards.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const std = loadStandards(path('../../standards'));
const lib = loadLibrary([std.library]);
const arch = nodes => convert(JSON.stringify({nodes}), lib).arch;

/** A standards directory holding a copy of controls/ and the given manifest. */
function standards(manifest, edit) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-std-'));
  cpSync(path('../../controls'), join(dir, 'controls'), {recursive: true});
  writeFileSync(join(dir, 'standards.yaml'), manifest);
  edit?.(dir);
  return dir;
}

test('a missing control is an error on the part', () => {
  const f = evaluate(arch({db: {type: 'database'}}), std, ['personal-data']).filter(x => x.severity === 'error');
  assert.deepEqual(f.map(x => [x.source, x.element, x.control]), [['standards', 'db', 'SEC-DATA-01']]);
  assert.match(f[0].message, /personal-data/);
});

test('a present control is quiet', () => {
  const design = arch({db: {type: 'database', controls: ['SEC-DATA-01']}, api: {type: 'service', controls: ['SEC-LOG-01']}});
  assert.deepEqual(evaluate(design, std, ['personal-data']), []);
});

test('connections can be required to carry a control, once however many sets ask', () => {
  const {arch: design} = convert('nodes: {a: {type: service}, b: {type: service}}\nconnects: [a -> b]', lib);
  const f = evaluate(design, std, ['internet-facing', 'internet-facing']);
  assert.deepEqual(f.map(x => [x.element, x.control]), [['r-a-b', 'SEC-TLS-01']]);
});

test('pattern paths are absolute', () => {
  assert.deepEqual(patternsFor(std, ['personal-data']), [path('../../templates/starter/baseline.pattern.json')]);
  assert.deepEqual(patternsFor(std, ['baseline']), []);
});

test('an unknown set is an error, never nothing required', () => {
  assert.throws(() => evaluate(arch({}), std, ['nope']), /nope/);
  assert.throws(() => patternsFor(std, ['nope']), /nope/);
  assert.throws(() => evaluate(arch({}), std, ['constructor']), /constructor/);
});

test('a rule that matches nothing warns', () => {
  const f = evaluate(arch({a: {type: 'service'}}), std, ['baseline']);
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].severity, f[0].element, f[0].control], ['warning', null, 'SEC-SECRET-01']);
  assert.match(f[0].message, /baseline.*system/);
});

test('a manifest that could silently require nothing is rejected', () => {
  const rule = r => `library: controls\nsets:\n  s:\n    - ${r}\n`;
  for (const [manifest, message] of [
    [rule('{control: SEC-NOPE-01, on: {node-type: system}}'), /SEC-NOPE-01/],
    [rule('{control: SEC-TLS-01}'), /"on"/],
    [rule('{control: SEC-TLS-01, on: {relationship: conects}}'), /conects/],
    [rule('{control: SEC-TLS-01, on: {node_type: system}}'), /node_type/],
    [rule('{contrl: SEC-TLS-01, on: {node-type: system}}'), /contrl/],
    [rule('{pattern: missing.json}'), /missing\.json/],
    ['library: controls\nsets: {s: []}', /s/],
    ['library: controls\nsets: {}', /sets/],
    ['sets: {s: [{control: SEC-TLS-01, on: {node-type: system}}]}', /library/],
    ['library: nowhere\nsets: {s: [{control: SEC-TLS-01, on: {node-type: system}}]}', /nowhere/],
  ]) assert.throws(() => loadStandards(standards(manifest)), message, manifest);
});

test('a control whose requirement schema cannot be found is rejected', () => {
  const manifest = 'library: controls\nsets: {s: [{control: SEC-TLS-01, on: {node-type: system}}]}';
  assert.ok(loadStandards(standards(manifest)));
  assert.throws(() => loadStandards(standards(manifest, dir => writeFileSync(join(dir, 'controls/url-map.json'), '{}'))), /url-map/);
});

test('a fetched repository may not reach outside itself', () => {
  assert.throws(() => loadStandards(path('../../standards'), {contained: true}), /outside/);
});

test('a pipeline rule loads, and says nothing about the design', () => {
  const dir = standards('library: controls\nsets:\n  s:\n' +
    '    - {pipeline: tests, before: production, level: error}\n' +
    '    - {pipeline: approval, before: production, level: show, also: [x], environments: [prod]}\n');
  const loaded = loadStandards(dir);
  assert.equal(loaded.sets.get('s').length, 2);
  assert.deepEqual(evaluate(arch({db: {type: 'database'}}), loaded, ['s']), []);
  assert.deepEqual(patternsFor(loaded, ['s']), []);
});

test('a pipeline rule that would require nothing is rejected', () => {
  const good = 'pipeline: tests, before: production, level: error';
  for (const rule of [
    good.replace('tests', 'testing'), good.replace('tests', 'deploy'), good.replace('production', 'staging'),
    good.replace('error', 'fatal'), 'pipeline: tests, level: error', `${good}, when: x`, `${good}, also: x`,
    `${good}, also: [""]`, `${good}, environments: []`,
  ]) assert.throws(() => loadStandards(standards(`library: controls\nsets: {mine: [{${rule}}]}`)), /set 'mine'/, rule);
});
