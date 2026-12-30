import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {crossingRows} from '../src/crossings.mjs';
import {drawGrid, writeGrids} from '../src/grid-draw.mjs';
import {run} from '../src/pipeline.mjs';
import {write} from './zones-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const ALL = 'controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]\n';
const boxText = (svg, id) => new RegExp(`data-node-id="${id.replaceAll('.', '\\.')}"[\\s\\S]*?</g>\\s*(?=<g class="calm-node"|</g>)`).exec(svg)?.[0] ?? '';
const shown = svg => [...svg.matchAll(/font-size="12.5"[^>]*>([^<]*)</g)].map(m => m[1]);

/** A design of its own, with blocks beside it: {name: text}. */
function design(text, blocks = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'minors-'));
  for (const [name, block] of Object.entries(blocks)) {
    mkdirSync(dirname(join(dir, 'blocks', `${name}.yaml`)), {recursive: true});
    writeFileSync(join(dir, 'blocks', `${name}.yaml`), block);
  }
  const file = join(dir, 'design.tenet.yaml');
  writeFileSync(file, text);
  return file;
}
const APP = 'title: App\nexpose: api\nnodes:\n  api: {type: service, zone: app}\n';
const HEAD = 'environments:\n  staging: {}\n  prod: {production: true}\nzones:\n  dmz: {}\n  app: {}\n';

test('a part from a block is shown by its own name where that says enough', async () => {
  const result = await run(write());
  const names = shown(drawGrid(result.arch, result.findings, result));
  assert.ok(names.includes('db') && names.includes('api') && !names.includes('shop-prod.db'), names.join());
});

test('two parts that would read the same in one environment keep their full names', async () => {
  const result = await run(design(`${HEAD}blocks: {source: ./blocks}
nodes:
  one: {use: app, environment: prod}
  two: {use: app, environment: prod}
  three: {use: app, environment: staging}
`, {app: APP}));
  const names = shown(drawGrid(result.arch, result.findings, result));
  assert.deepEqual(names.sort(), ['api', 'one.api', 'two.api']);
});

test('an app\'s grid shows the whole path to it through shared parts', async () => {
  const file = write({replace: ['connects:\n  - customer', `  bill: {use: billing, environment: prod}
  proxy: {type: network, zone: dmz, environment: prod}
connects:
  - bill -> proxy: HTTPS
  - proxy -> payments: HTTPS
  - customer`]});
  writeFileSync(join(dirname(file), 'blocks', 'billing.yaml'), APP);
  writeGrids(file, await run(file));
  const read = block => readFileSync(join(dirname(file), `design.zones-${block}.svg`), 'utf8');
  assert.ok(read('shop').includes('data-node-id="customer"'), 'the internet, beyond the WAF');
  assert.ok(read('billing').includes('data-node-id="payments"'), 'the third party, beyond the proxy');
  assert.ok(!read('billing').includes('data-node-id="customer"'));
});

test('a line hops over the lines it crosses and can be picked out', async () => {
  const result = await run(write());
  const svg = drawGrid(result.arch, result.findings, result);
  assert.match(svg, /<path class="tenet-run" d="M[^"]* a5 5 0 0 [01] /);
  assert.match(svg, /<g class="tenet-line"[^>]*><title>customer → waf \(HTTPS\)<\/title>/);
  assert.match(svg, /<style>[^<]*\.tenet-line:hover/);
});

test('blocks whose names differ only by a slash get a grid each', async () => {
  const file = design(`${HEAD}blocks: {source: ./blocks}
nodes:
  one: {use: a/b, environment: prod}
  two: {use: a-b, environment: prod}
`, {'a/b': APP, 'a-b': APP});
  const grids = () => readdirSync(dirname(file)).filter(n => n.includes('.zones-')).sort();
  writeGrids(file, await run(file));
  assert.deepEqual(grids(), ['design.zones-a-b-2.svg', 'design.zones-a-b.svg']);
  writeGrids(file, await run(file));
  assert.equal(grids().length, 2);
});

test('a hand-written crossing list does not hold the grids back', () => {
  const file = write({extra: ALL});
  writeFileSync(join(dirname(file), 'design.crossings.md'), 'mine\n');
  const r = spawnSync(process.execPath, [bin, 'render', file], {encoding: 'utf8'});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /was not written by tenet/);
  assert.ok(readdirSync(dirname(file)).includes('design.zones.svg'));
});

test('each target of an actor is judged by its own reasons', async () => {
  const result = await run(design(`${HEAD}nodes:
  person: {type: actor, zone: internet}
  web: {type: webclient, zone: dmz, environment: prod}
  back: {type: service, zone: app, environment: prod}
relationships:
  - unique-id: uses
    relationship-type: {interacts: {actor: person, nodes: [web, back]}}
    protocol: HTTPS
${ALL}`));
  const rows = Object.fromEntries(crossingRows(result.arch, result.findings).map(r => [r.to.split(' ')[0], r.reasons.join()]));
  assert.match(rows.back, /person -> back/);
  assert.doesNotMatch(rows.back, /person -> web/);
  assert.doesNotMatch(rows.web, /person -> back/);
});
