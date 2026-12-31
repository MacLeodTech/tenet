import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {flowModel} from '../src/flow-model.mjs';
import {flowSteps} from '../src/flow-steps.mjs';
import {textWidth} from '../src/shapes.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const library = {controls: new Map()};
function drawn(text, findings = []) {
  const {arch} = convert(text, library);
  const model = flowModel(arch, findings, {ran: true, repoChecks: true});
  return flowSteps(arch, model, model.journeys[0]);
}
const DESIGN = `title: Shop
environments:
  prod: {name: Production, production: true}
zones:
  dmz: {name: Front}
  app: {name: Inner}
nodes:
  api: {type: service, name: API, zone: app, environment: prod}
  web: {type: webclient, name: Web, zone: dmz, environment: prod}
  buyer: {type: actor, name: Buyer, zone: internet}
  wall: {type: network, name: Edge firewall, guards: [internet, app]}
  inner: {type: network, name: Inner firewall, guards: [dmz, app]}
connects:
  - buyer -> web: HTTPS
  - web -> api: HTTPS
  - buyer -> api: HTTPS
flows:
  order:
    name: Buying
    steps:
      - buyer -> web: Orders
      - web -> api: Sends on
      - api -> web: Says done
      - buyer -> api: Asks directly
`;
const column = (layout, id) => layout.columns.find(c => c.id === id);

test('parts stand in columns grouped by zone, outside first, then zones as written', () => {
  const {layout, svg} = drawn(DESIGN);
  assert.deepEqual(layout.columns.map(c => c.id), ['buyer', 'web', 'api']);
  assert.deepEqual(layout.groups.map(g => g.name), ['internet', 'Front', 'Inner']);
  for (const [i, c] of layout.columns.entries()) if (i) assert.ok(c.x >= layout.columns[i - 1].x + layout.columns[i - 1].width);
  for (const text of ['Buying', 'Edge firewall', 'Inner firewall', 'Says done']) assert.ok(svg.includes(text), text);
});

test('a firewall stands between the groups it separates, with a dot only on arrows that pass it', () => {
  const {layout} = drawn(DESIGN);
  // The edge firewall is passed only by buyer to api: it takes the gap fewest other arrows cross.
  for (const [name, left, right] of [['Edge firewall', 'buyer', 'web'], ['Inner firewall', 'web', 'api']]) {
    const wall = layout.walls.find(w => w.name === name), before = column(layout, left);
    assert.ok(wall.x > before.x + before.width && wall.x < column(layout, right).x, name);
  }
  const x = name => layout.walls.find(w => w.name === name).x;
  assert.deepEqual(layout.arrows.map(a => a.dots), [[], [x('Inner firewall')], [x('Inner firewall')], [x('Edge firewall')]]);
});

test('one arrow per step, read downwards, a reply pointing back', () => {
  const {layout} = drawn(DESIGN);
  assert.deepEqual(layout.arrows.map(a => a.n), [1, 2, 3, 4]);
  layout.arrows.reduce((above, a) => { assert.ok(a.y > above); return a.y; }, 0);
  assert.ok(layout.arrows[1].to > layout.arrows[1].from);
  assert.ok(layout.arrows[2].to < layout.arrows[2].from);
});

test('a long journey with long words overlaps nothing and stays on the page', () => {
  const steps = Array.from({length: 50}, (_, i) => `      - ${i % 2 ? 'api -> web' : 'web -> api'}: ${'w'.repeat(150)}\n`).join('');
  const {layout, svg} = drawn(DESIGN.replace(/    steps:[\s\S]*/, `    steps:\n${steps}`));
  assert.equal(layout.arrows.length, 50);
  layout.texts.reduce((bottom, t) => {
    assert.ok(t.y >= bottom && t.x >= 0 && t.x + t.width <= layout.width);
    return t.y + t.height;
  }, 0);
  for (const [i, t] of layout.texts.entries()) assert.ok(layout.arrows[i].y >= t.y && layout.arrows[i].y <= t.y + t.height);
  assert.ok(!svg.replace(/<title>[^<]*<\/title>/g, '').includes('w'.repeat(150)));
  for (const [, x, size, content] of svg.matchAll(/<text x="([\d.]+)" y="[\d.]+" font-family="sans-serif" font-size="([\d.]+)" fill="[^"]*">([^<]*w{20}[^<]*)</g))
    assert.ok(Number(x) + textWidth(content, Number(size)) <= layout.width, content);
});

test('firewall names do not run off the page or into another line', () => {
  const {layout} = drawn(DESIGN.replace('name: Edge firewall', `name: ${'E'.repeat(60)}`));
  for (const wall of layout.walls) {
    assert.ok(wall.label.x + wall.label.width <= layout.width);
    for (const other of layout.walls) if (other !== wall && other.top <= wall.label.y)
      assert.ok(other.x <= wall.label.x || other.x >= wall.label.x + wall.label.width, `${other.name} crosses ${wall.name}`);
  }
});

test('broken and unverified steps are marked on the arrow and in words', () => {
  const {svg} = drawn(DESIGN, [{severity: 'error', element: 'r-web-api', control: 'X', message: 'broken'},
    {severity: 'warning', unverified: true, element: 'r-buyer-web', message: 'unsure'}]);
  assert.match(svg, /✖ failed/);
  assert.match(svg, /\? to validate/);
  assert.match(svg, /class="tenet-line"[^>]*stroke="#C0392B"/);
  assert.match(svg, /class="tenet-fail"/);
});

test('without zones the parts still stand in columns, in the order the steps name them', () => {
  const {layout} = drawn(`nodes:\n  b: {type: service}\n  a: {type: service}\nconnects:\n  - a -> b: HTTPS\nflows:\n  go:\n    steps:\n      - a -> b: Goes\n`);
  assert.deepEqual(layout.columns.map(c => c.id), ['a', 'b']);
  assert.deepEqual(layout.walls, []);
});

test('a step on a connection the design has not is still said, with no arrow', () => {
  const {layout, svg} = drawn(`nodes:\n  a: {type: service}\nflow-style: steps\nflows:\n  - {unique-id: go, name: Go, description: x,\n     transitions: [{relationship-unique-id: none, sequence-number: 1, description: Lost}]}\n`);
  assert.deepEqual(layout.arrows, []);
  assert.match(svg, /Lost/);
});

test('a third party stands after every environment, not beside the people', () => {
  const {layout} = drawn(DESIGN.replace('connects:', '  bank: {type: service, name: Bank, zone: external}\nconnects:\n  - api -> bank: HTTPS') + '      - api -> bank: Pays\n');
  assert.deepEqual(layout.columns.map(c => c.id), ['buyer', 'web', 'api', 'bank']);
});
