import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {flowModel, flowsMarkdown} from '../src/flow-model.mjs';
import {libraryFor} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const SHOP = `expose: web
nodes:
  web: {type: webclient, name: Web shop, zone: app}
  api: {type: service, name: Order service, zone: app}
connects:
  - web -> api: HTTPS
`;
const DESIGN = `title: Shop
blocks: {source: ./blocks}
environments:
  staging: {}
  prod: {name: Production, production: true}
zones:
  dmz: {}
  app: {}
controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]
nodes:
  buyer: {type: actor, name: Buyer, zone: internet}
  wall: {type: network, name: Edge firewall, guards: [internet, app]}
  shop-staging: {use: shop, environment: staging}
  shop-prod: {use: shop, environment: prod}
connects:
  - buyer -> shop-prod: HTTPS
  - buyer -> shop-staging: HTTPS
  - shop-staging.api -> shop-prod.api: HTTPS
flows:
  order:
    name: A buyer orders
    steps:
      - buyer -> shop-prod: Orders
      - shop-prod.web -> shop-prod.api: Sends it on
      - shop-prod -> buyer: Confirms
`;

async function read(text = DESIGN) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-model-'));
  mkdirSync(join(dir, 'blocks'));
  writeFileSync(join(dir, 'blocks', 'shop.yaml'), SHOP);
  const file = join(dir, 'design.tenet.yaml');
  writeFileSync(file, text);
  return convert(text, (await libraryFor(file, text, {})).lib);
}
async function modelled({text, findings = [], ...options} = {}) {
  const {arch, meta} = await read(text);
  return flowModel(arch, findings, {ran: true, repoChecks: false, blocks: meta.blocks, ...options});
}
const results = model => model.journeys[0].steps.map(s => s.result);

test('each step has its parts, protocol and firewalls, the reply turned round', async () => {
  const [journey] = (await modelled()).journeys;
  assert.equal(journey.name, 'A buyer orders');
  assert.deepEqual(journey.steps.map(s => [s.n, s.from, s.to, s.says, s.protocol, s.firewalls]), [
    [1, 'buyer', 'shop-prod.web', 'Orders', 'HTTPS', ['Edge firewall']],
    [2, 'shop-prod.web', 'shop-prod.api', 'Sends it on', 'HTTPS', []],
    [3, 'shop-prod.web', 'buyer', 'Confirms', 'HTTPS', ['Edge firewall']]]);
});

test('met has to be earned: a step nothing checks has no result', async () => {
  assert.deepEqual(results(await modelled()), ['met', null, 'met']);
});

test('a broken or unverified connection marks its steps', async () => {
  const error = {severity: 'error', element: 'r-buyer-shop-prod.web', control: 'SEC-ZONE-03', message: 'no firewall'};
  const unsure = {severity: 'warning', unverified: true, element: 'r-shop-prod.web-shop-prod.api', message: 'not verified'};
  const model = await modelled({findings: [error, unsure]});
  assert.deepEqual(results(model), ['failed', 'to validate', 'failed']);
  assert.match(model.journeys[0].steps[0].why.join(), /SEC-ZONE-03 no firewall/);
});

test('nothing is met when the checks did not run', async () => {
  assert.deepEqual(results(await modelled({ran: false})), ['to validate', null, 'to validate']);
});

test('a control on a connection is met only when the repository was checked', async () => {
  const text = DESIGN.replace('  - buyer -> shop-staging: HTTPS\n', '  - buyer -> shop-staging: HTTPS\n  - shop-prod.api -> shop-prod.web: {protocol: HTTPS, controls: [SEC-TLS-01]}\n')
    .replace('      - shop-prod -> buyer: Confirms\n', '      - shop-prod.api -> shop-prod.web: Answers\n');
  assert.equal(results(await modelled({text}))[2], 'to validate');
  assert.equal(results(await modelled({text, repoChecks: true}))[2], 'met');
});

test('connections no journey explains are listed, but not the same app\'s in another environment', async () => {
  const model = await modelled();
  // The staging app's own web to api is explained by production's; a person's way into staging is not.
  assert.deepEqual(model.unexplained.map(c => [c.from, c.to]), [['buyer', 'shop-staging.web'], ['shop-staging.api', 'shop-prod.api']]);
});

test('a journey in CALM\'s own form that names nothing real is listed, not dropped', async () => {
  const text = 'flow-style: context\nnodes:\n  a: {type: service}\nflows:\n' +
    '  - {unique-id: f, name: F, description: D, transitions: [{relationship-unique-id: nothing, sequence-number: 1, description: Lost}]}\n' +
    '  - {unique-id: g, name: G, description: D, transitions: oops}\n  - null\n';
  const {journeys} = await modelled({text});
  assert.deepEqual(journeys.map(j => [j.id, j.steps.map(s => [s.from, s.says, s.result])]), [['f', [[null, 'Lost', 'to validate']]], ['g', []]]);
});

test('the list says each journey, its results and what none explains, as text', async () => {
  const text = DESIGN.replace('says: ', '').replace('Orders\n', '"Orders <b>|</b>"\n');
  const md = flowsMarkdown((await modelled({text})));
  assert.match(md, /^# Shop: journeys/);
  assert.match(md, /## A buyer orders/);
  assert.match(md, /\| 1 \| Buyer \| Web shop \(Production\) \| Orders \\<b\\>\\\|\\<\/b\\> \| HTTPS \| Edge firewall \| met \|/);
  assert.match(md, /## Connections no journey explains\n\n- Buyer → Web shop \(staging\) \(HTTPS\)\n- Order service \(staging\) → Order service \(Production\)/);
});
