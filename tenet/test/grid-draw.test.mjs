import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {drawGrid, staleGrids, writeGrids} from '../src/grid-draw.mjs';
import {run} from '../src/pipeline.mjs';
import {hopsOf} from '../src/zones.mjs';
import {write} from './zones-fixture.mjs';

const ALL = 'controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]\n';
const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const pictures = file => readdirSync(dirname(file)).filter(name => /\.zones.*\.svg$/.test(name)).sort();
const lineOf = (svg, id) => new RegExp(`<g class="tenet-line" data-for="${id.replaceAll('.', '\\.')}"[^>]*>[\\s\\S]*?</g>`).exec(svg)?.[0] ?? '';

/** The fixture with a second block, used in production and reached by the shop. */
function twoBlocks(name = 'billing') {
  const file = write({replace: ['connects:\n  - customer', `  bill: {use: ${name}, environment: prod}\nconnects:\n  - shop-prod.api -> bill: HTTPS\n  - customer`], extra: ALL});
  writeFileSync(join(dirname(file), 'blocks', `${name}.yaml`), 'title: Billing\nexpose: api\nnodes:\n  api: {type: service, zone: app}\n');
  return file;
}

test('the grid names every part, column, row and firewall, and marks what fails', async () => {
  const result = await run(write({extra: ALL}));
  const svg = drawGrid(result.arch, result.findings, result);
  for (const word of ['shop-prod.db', 'customer', 'payments', 'Production', 'staging', 'dmz', 'fraud', 'Third parties'])
    assert.ok(svg.includes(word), word);
  assert.equal(svg.match(/class="tenet-bar"/g).length, 3);
  assert.match(lineOf(svg, 'r-shop-staging.api-shop-prod.db'), /data-result="failed"[\s\S]*✖ TLS/);
  assert.match(lineOf(svg, 'r-customer-waf'), /data-result="met"/);
});

test('a dot marks each firewall a connection passes, and none it only crosses', async () => {
  const result = await run(write({extra: ALL}));
  const svg = drawGrid(result.arch, result.findings, result);
  const dots = id => [...lineOf(svg, id).matchAll(/class="tenet-pass" data-for="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(dots('r-customer-waf'), ['edge']);
  // This one is drawn across the data firewall's bar on its way out, and passes no firewall.
  assert.deepEqual(dots('r-shop-prod.api-fraud'), []);
});

test('no line can go round a firewall it passes', async () => {
  const file = fileURLToPath(new URL('../../examples/landing-zones/design.tenet.yaml', import.meta.url));
  const result = await run(file);
  const svg = drawGrid(result.arch, result.findings, result);
  for (const r of result.arch.relationships)
    for (const hop of hopsOf(r))
      assert.deepEqual([...lineOf(svg, r['unique-id']).matchAll(/class="tenet-pass" data-for="([^"]+)"/g)].map(m => m[1]).sort(),
        [...hop.firewalls].sort(), r['unique-id']);
});

test('with no zone rule a crossing is marked to validate', async () => {
  const result = await run(write());
  assert.match(lineOf(drawGrid(result.arch, result.findings, result), 'r-customer-waf'), /data-result="to validate"[\s\S]*\? HTTPS/);
});

test('text from the design is escaped', async () => {
  const result = await run(write({replace: ['waf: {type: network,', 'waf: {name: "<script>", type: network,']}));
  const svg = drawGrid(result.arch, result.findings, result);
  assert.ok(!svg.includes('<script>') && svg.includes('&lt;script&gt;'));
});

test('two apps get a summary and a picture each, and a renamed app loses its old one', async () => {
  const file = twoBlocks();
  writeGrids(file, await run(file));
  assert.deepEqual(pictures(file), ['design.zones-billing.svg', 'design.zones-shop.svg', 'design.zones.svg']);
  const summary = readFileSync(join(dirname(file), 'design.zones.svg'), 'utf8');
  assert.ok(summary.includes('Billing') && !summary.includes('data-node-id="shop-prod.db"'));
  writeFileSync(join(dirname(file), 'blocks', 'money.yaml'), readFileSync(join(dirname(file), 'blocks', 'billing.yaml')));
  writeFileSync(file, readFileSync(file, 'utf8').replace('use: billing', 'use: money'));
  writeGrids(file, await run(file));
  assert.deepEqual(pictures(file), ['design.zones-money.svg', 'design.zones-shop.svg', 'design.zones.svg']);
});

test('a box of the summary is red when something inside it fails', async () => {
  const file = twoBlocks();
  const result = await run(file);
  result.findings.push({severity: 'error', element: 'bill.api', control: 'SEC-LOG-01', message: 'm'});
  writeGrids(file, result);
  const summary = readFileSync(join(dirname(file), 'design.zones.svg'), 'utf8');
  assert.match(summary, /class="tenet-fail" data-for="summary billing app prod"/);
});

test('a picture tenet did not write is left alone', async () => {
  const file = write();
  const path = join(dirname(file), 'design.zones.svg');
  writeFileSync(path, '<svg>mine</svg>');
  const result = await run(file);
  assert.throws(() => writeGrids(file, result), /was not written by tenet/);
  staleGrids(file, ['broken']);
  assert.equal(readFileSync(path, 'utf8'), '<svg>mine</svg>');
});

test('render and check write the grid, and a bad design marks it out of date', () => {
  for (const command of ['render', 'check']) {
    const file = write({extra: ALL});
    spawnSync(process.execPath, [bin, command, file, ...command === 'check' ? ['--repo', dirname(file)] : []]);
    assert.deepEqual(pictures(file), ['design.zones.svg'], command);
    writeFileSync(file, readFileSync(file, 'utf8').replace('zone: fraud,', 'zone: nowhere,'));
    spawnSync(process.execPath, [bin, 'render', file]);
    assert.match(readFileSync(join(dirname(file), 'design.zones.svg'), 'utf8'), /tenet-banner/);
  }
});

test('a design without zones gets no grid', () => {
  const file = write();
  writeFileSync(file, 'nodes:\n  a: {type: service}\n');
  spawnSync(process.execPath, [bin, 'render', file]);
  assert.ok(existsSync(join(dirname(file), 'design.svg')));
  assert.deepEqual(pictures(file), []);
});
