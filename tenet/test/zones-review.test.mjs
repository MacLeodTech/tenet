import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {crossingRows, crossingsMarkdown, writeCrossings} from '../src/crossings.mjs';
import {drawGrid} from '../src/grid-draw.mjs';
import {run} from '../src/pipeline.mjs';
import {hopsOf} from '../src/zones.mjs';

const ALL = 'controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]\n';
const design = text => {
  const file = join(mkdtempSync(join(tmpdir(), 'review-')), 'design.tenet.yaml');
  writeFileSync(file, text);
  return file;
};
const TWO = `environments:
  staging: {}
  prod: {production: true}
zones:
  app: {}
  data: {}
nodes:
  web: {type: webclient, zone: app, environment: staging}
  db: {type: database, zone: data, environment: prod}
connects:
  - web -> db: HTTP
`;
const lineOf = (svg, id) => new RegExp(`<g class="tenet-line" data-for="${id.replaceAll('.', '\\.')}"[^>]*>[\\s\\S]*?</g>`).exec(svg)?.[0] ?? '';
const dots = (svg, id) => [...lineOf(svg, id).matchAll(/class="tenet-pass" data-for="([^"]+)"/g)].map(m => m[1]).sort();
async function everyDot(text) {
  const result = await run(design(text));
  const svg = drawGrid(result.arch, result.findings, result);
  for (const r of result.arch.relationships)
    for (const hop of hopsOf(r)) assert.deepEqual(dots(svg, r['unique-id']), [...hop.firewalls].sort(), r['unique-id']);
  return svg;
}

test('a crossing is not met while some of the four rules are not asked for', async () => {
  const result = await run(design(`${TWO}controls: [SEC-ZONE-02]\n`));
  const [row] = crossingRows(result.arch, result.findings);
  assert.equal(row.result, 'to validate');
  assert.match(row.reasons.join(), /SEC-ZONE-01, SEC-ZONE-03, SEC-ZONE-04 not asked for/);
});

for (const [kind, text] of [['production', TWO.replace('production: true', 'production: yes')],
  ['shared', TWO.replace('staging: {}', 'staging: {shared: "true"}')], ['dmz', TWO.replace('app: {}', 'app: {dmz: 1}')]])
  test(`"${kind}" is true or false, never a word read as false`, async () => {
    await assert.rejects(run(design(text)), new RegExp(`"${kind}".*true or false`));
  });

for (const key of ['tenet-crossing', 'tenet-zones'])
  test(`a design cannot write ${key} itself`, async () => {
    const value = key === 'tenet-crossing' ? '[]' : '{}';
    const raw = `${TWO}relationships:
  - unique-id: raw
    relationship-type: {connects: {source: {node: web}, destination: {node: db}}}
    protocol: HTTP
    metadata: [{${key}: ${value}}]
`;
    await assert.rejects(run(design(raw)), new RegExp(`${key}.*tenet`));
  });

const WALLS = `environments:
  staging: {}
  preprod: {}
  prod: {production: true}
zones:
  dmz: {}
nodes:
  customer: {type: actor, zone: internet}
  w1: {type: network, zone: dmz, environment: staging}
  w2: {type: network, zone: dmz, environment: preprod}
  w3: {type: network, zone: dmz, environment: prod}
  fw-s: {type: network, name: Edge firewall, guards: [internet, dmz], environment: staging}
  fw-pp: {type: network, name: Edge firewall, guards: [internet, dmz], environment: preprod}
  fw-p: {type: network, name: Edge firewall, guards: [internet, dmz], environment: prod}
connects:
  - customer -> w1: HTTPS
  - customer -> w2: HTTPS
  - customer -> w3: HTTPS
`;

test('a connection gets its dot on its own environment\'s firewall', async () => {
  const svg = await everyDot(WALLS);
  assert.equal(svg.match(/class="tenet-reach"/g).length, 3);
});

test('firewalls with one name are told apart, each with its own flows', async () => {
  const result = await run(design(WALLS));
  const list = crossingsMarkdown(result.arch, result.findings);
  const [, prod] = /### Edge firewall \(prod\)\n\n((?:- .*\n)+)/.exec(list);
  assert.equal(prod.trim().split('\n').length, 1);
  assert.match(prod, /w3 \(prod\)/);
});

test('parts with one name are told apart in the crossing list', async () => {
  const result = await run(design(TWO.replace('  db: {', '  db2: {type: database, name: db, zone: data, environment: prod}\n  db: {')
    .replace('- web -> db: HTTP', '- web -> db: HTTP\n  - web -> db2: TLS')));
  const to = crossingRows(result.arch, result.findings).map(r => r.to).sort();
  assert.deepEqual(to, ['db (prod) [db2]', 'db (prod) [db]']);
});

test('a firewall between two clouds stands wherever they meet', async () => {
  await everyDot(`environments:
  prod: {production: true}
zones:
  dmz: {cloud: azure}
  partner: {cloud: aws}
  data: {cloud: azure}
nodes:
  a: {type: service, zone: dmz, environment: prod}
  b: {type: service, zone: partner, environment: prod}
  c: {type: service, zone: data, environment: prod}
  link: {type: network, guards: [azure, aws]}
connects:
  - a -> b: HTTPS
  - c -> b: HTTPS
  - b -> c: HTTPS
`);
});

test('two uses of a block in one environment stay two boxes in the summary', async () => {
  const file = design(`environments:
  prod: {production: true}
zones:
  app: {}
blocks: {source: ./}
nodes:
  ca: {use: shop, name: Shop Canada, environment: prod}
  us: {use: shop, name: Shop US, environment: prod}
  bill: {use: bill, environment: prod}
connects:
  - ca -> bill: HTTPS
  - us -> bill: HTTPS
`);
  for (const block of ['shop', 'bill'])
    writeFileSync(join(file, '..', `${block}.yaml`), `title: ${block}\nexpose: api\nnodes:\n  api: {type: service, zone: app}\n`);
  const {writeGrids} = await import('../src/grid-draw.mjs');
  writeGrids(file, await run(file));
  const summary = readFileSync(join(file, '..', 'design.zones.svg'), 'utf8');
  assert.ok(summary.includes('Shop Canada') && summary.includes('Shop US'));
});

test('a crossing list is removed when the design loses its zones', async () => {
  const file = design(`${TWO}${ALL}`);
  let result = await run(file);
  const path = writeCrossings(file, result.arch, result.findings);
  writeFileSync(file, 'nodes:\n  a: {type: service}\n');
  result = await run(file);
  writeCrossings(file, result.arch, result.findings);
  assert.ok(!existsSync(path));
});

test('a waived crossing does not look like a met one', async () => {
  const result = await run(design(`${TWO}${ALL}waivers:
  - {control: SEC-ZONE-01, element: r-web-db, reason: r, approved-by: s, expires: 2099-01-01}
  - {control: SEC-ZONE-03, element: r-web-db, reason: r, approved-by: s, expires: 2099-01-01}
  - {control: SEC-ZONE-04, element: r-web-db, reason: r, approved-by: s, expires: 2099-01-01}
`));
  assert.match(lineOf(drawGrid(result.arch, result.findings, result), 'r-web-db'), /data-result="waived"[\s\S]*stroke-dasharray[\s\S]*waived: HTTP/);
});

test('a long zone name stays clear of the columns', async () => {
  const result = await run(design(TWO.replace('data: {}', 'data: {name: Restricted cardholder data environment}')));
  const svg = drawGrid(result.arch, result.findings, result);
  const column = Number(/<rect x="(\d+)" y="0"/.exec(svg)[1]);
  assert.ok(column > 250, `column starts at ${column}`);
});
