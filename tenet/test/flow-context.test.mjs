import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {flowContext} from '../src/flow-context.mjs';
import {flowModel} from '../src/flow-model.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const library = {controls: new Map()};
function drawn(text, findings = [], options = {}) {
  const {arch} = convert(text, library);
  const model = flowModel(arch, findings, {ran: true, repoChecks: true, ...options});
  return flowContext(arch, model, model.journeys[0]);
}
const DESIGN = `title: Shop
nodes:
  buyer: {type: actor, name: Buyer}
  shop: {type: system, name: Shop, contains: [web, api]}
  web: {type: webclient, name: Web}
  api: {type: service, name: API}
  bank: {type: service, name: Bank, runtime: {external: true}, status: retiring}
  unused: {type: service, name: Unused}
connects:
  - buyer -> web: HTTPS
  - web -> api: HTTPS
  - api -> bank: HTTPS
flows:
  order:
    name: Buying
    steps:
      - buyer -> web: Orders
      - web -> api: Sends on
      - api -> bank: Charges
      - api -> web: Says done
`;

test('a journey is drawn with its own parts, each saying its group, and every step', () => {
  const {svg, layout} = drawn(DESIGN);
  assert.deepEqual(layout.boxes.map(b => b.id), ['buyer', 'web', 'api', 'bank']);
  assert.deepEqual(layout.boxes.map(b => b.area), ['people', 'solution', 'solution', 'outbound']);
  for (const text of ['Buying', '>in Shop<', 'Buyer → Web: Orders', 'API → Web: Says done', 'RETIRING', 'HTTPS'])
    assert.ok(svg.includes(text), text);
  assert.ok(!svg.includes('Unused'));
});

test('a line two steps use carries both numbers and an arrow at each end', () => {
  const {layout, svg} = drawn(DESIGN);
  assert.equal(layout.lines.length, 3);
  assert.deepEqual(layout.lines.map(l => l.label), ['1', '2, 4', '3']);
  assert.equal(svg.match(/marker-start=/g).length, 1);
});

test('broken and unverified steps are marked on line, box and key', () => {
  const {svg} = drawn(DESIGN, [{severity: 'error', element: 'r-api-bank', control: 'X', message: 'broken'},
    {severity: 'warning', unverified: true, element: 'r-buyer-web', message: 'unsure'},
    {severity: 'error', element: 'unused', message: 'elsewhere'}]);
  assert.match(svg, /✖ failed/);
  assert.match(svg, /\? to validate/);
  assert.match(svg, /1 error elsewhere in the design/);
  assert.match(svg, /class="tenet-fail"/);
  assert.match(svg, /class="tenet-line"[^>]*stroke="#C0392B"/);
});

test('a status that is not one, in a design without context, is left out and not a crash', () => {
  const {svg} = drawn(DESIGN.replace('status: retiring', 'status: live').replace('name: Web}', 'name: Web, notes: 3}'));
  assert.ok(!svg.includes('LIVE'));
});

test('a long journey with long words stays on the page', () => {
  const steps = Array.from({length: 50}, (_, i) => `      - ${i % 2 ? 'api -> web' : 'web -> api'}: ${'w'.repeat(150)}\n`).join('');
  const {svg, layout} = drawn(DESIGN.replace(/    steps:[\s\S]*/, `    steps:\n${steps}`));
  assert.equal(layout.lines[0].label, '1–50');
  assert.ok(!svg.replace(/<title>[^<]*<\/title>/g, '').includes('w'.repeat(150)));
  const {at, width, height} = layout.lines[0];
  for (const r of layout.boxes) assert.ok(at.x + width / 2 <= r.x || at.x - width / 2 >= r.x + r.width
    || at.y + height / 2 <= r.y || at.y - height / 2 >= r.y + r.height, `the numbers cover ${r.id}`);
});
