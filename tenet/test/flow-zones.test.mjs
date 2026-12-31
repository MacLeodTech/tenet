import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {flowModel} from '../src/flow-model.mjs';
import {flowZones} from '../src/grid-draw.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const library = {controls: new Map()};
function drawn(text, findings = []) {
  const {arch} = convert(text, library);
  const model = flowModel(arch, findings, {ran: true, repoChecks: true});
  return flowZones(arch, model, model.journeys[0]);
}
const DESIGN = `title: Shop
environments:
  staging: {}
  prod: {name: Production, production: true}
zones:
  dmz: {}
  app: {}
  data: {}
nodes:
  buyer: {type: actor, name: Buyer, zone: internet}
  web: {type: webclient, name: Web, zone: dmz, environment: prod}
  api: {type: service, name: API, zone: app, environment: prod}
  db: {type: database, name: Orders, zone: data, environment: prod, status: retiring}
  spare: {type: service, name: Spare, zone: app, environment: staging}
  wall: {type: network, name: Edge firewall, guards: [internet, dmz]}
connects:
  - buyer -> web: HTTPS
  - web -> api: HTTPS
  - api -> db: TCP
  - spare -> db: TCP
flows:
  order:
    name: Buying
    steps:
      - buyer -> web: Orders
      - web -> api: Sends on
      - api -> db: Records
      - api -> web: Says done
`;
const inside = (p, r) => p.x > r.x && p.x < r.x + r.width && p.y > r.y && p.y < r.y + r.height;
const clear = layout => {
  for (const line of layout.lines) for (const [k, to] of line.points.slice(1).entries()) {
    const from = line.points[k];
    for (let f = 0.01; f < 1; f += 0.01)
      for (const box of layout.boxes) assert.ok(!inside({x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f}, box), `a line crosses ${box.id}`);
  }
  for (const badge of layout.badges) for (const r of [...layout.boxes, ...layout.bars]) assert.ok(!inside(badge.at, r), `a number covers ${r.id}`);
};

test('only the journey\'s parts are drawn, its steps numbered and said', () => {
  const {svg, layout} = drawn(DESIGN);
  assert.deepEqual(layout.boxes.map(b => b.id).sort(), ['api', 'buyer', 'db', 'web']);
  assert.ok(!svg.includes('Spare'));
  assert.deepEqual(layout.badges.map(b => b.label), ['1', '2, 4', '3']);
  for (const text of ['Buying', 'Edge firewall', 'Production', 'Buyer → Web (Production): Orders', 'passes Edge firewall', 'retiring']) assert.ok(svg.includes(text), text);
  assert.equal(svg.match(/marker-start=/g).length, 1);
  assert.match(svg, /orient="auto-start-reverse"/);
  clear(layout);
});

test('broken steps are marked on line, box and key, and errors elsewhere are counted', () => {
  const {svg} = drawn(DESIGN, [{severity: 'error', element: 'r-web-api', control: 'X', message: 'broken'},
    {severity: 'error', element: 'spare', message: 'other'}]);
  assert.match(svg, /data-result="failed"/);
  assert.match(svg, /✖ failed/);
  assert.match(svg, /class="tenet-fail"/);
  assert.match(svg, /1 error elsewhere in the design/);
});

test('a long journey keeps its key on the page and its lines off the boxes', () => {
  const steps = Array.from({length: 50}, (_, i) => `      - ${i % 2 ? 'api -> web' : 'web -> api'}: ${'w'.repeat(150)}\n`).join('');
  const {svg, layout} = drawn(DESIGN.replace(/    steps:[\s\S]*/, `    steps:\n${steps}`));
  assert.deepEqual(layout.badges.map(b => b.label), ['1–50']);
  assert.ok(!svg.replace(/<title>[^<]*<\/title>/g, '').includes('w'.repeat(150)));
  assert.ok(Number(/height="([\d.]+)"/.exec(svg)[1]) > 50 * 30);
  clear(layout);
});
