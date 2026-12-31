/** What a review of the journeys found: each of these once made a picture or list say less, or more, than was so. */
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {flowContext} from '../src/flow-context.mjs';
import {flowModel, flowsMarkdown} from '../src/flow-model.mjs';
import {flowSteps} from '../src/flow-steps.mjs';
import {flowZones} from '../src/grid-draw.mjs';
import {loadLibrary} from '../src/library.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const library = loadLibrary([fileURLToPath(new URL('../../controls', import.meta.url))]);
function made(text, findings = []) {
  const {arch} = convert(text, library);
  const model = flowModel(arch, findings, {ran: true, repoChecks: true});
  return {arch, model, journey: model.journeys[0]};
}
const draw = (style, {arch, model, journey}) => style(arch, model, journey);

const PAIR = `nodes:
  a: {type: service, name: Alpha}
  b: {type: service, name: Beta}
connects:
  - a -> b: HTTPS
`;
const journey = (steps, id = 'go') => `flows:\n  ${id}:\n    steps:\n${steps.map(s => `      - ${s}\n`).join('')}`;
const waived = element => ({severity: 'warning', element, control: 'SEC-TLS-01', message: 'clear text (waived by Ann until 2030-01-01: old kit)'});

test('a waived failure is left to validate, never met', () => {
  const {model, journey: j} = made(PAIR.replace('a -> b: HTTPS', 'a -> b: {protocol: HTTP, controls: [SEC-TLS-01]}') + journey(['a -> b: Goes']), [waived('r-a-b')]);
  assert.equal(j.steps[0].result, 'to validate');
  assert.match(flowsMarkdown(model), /waived by Ann/);
});

test('what is unverified or waived on the journey itself is said on the picture and in the list', () => {
  const found = made(PAIR + journey(['a -> b: Goes']),
    [{severity: 'warning', unverified: true, element: 'go', control: 'SEC-LOG-01', message: 'not verified'}]);
  assert.match(draw(flowContext, found).svg, /\? SEC-LOG-01 not verified/);
  assert.match(draw(flowSteps, found).svg, /\? SEC-LOG-01 not verified/);
  assert.match(flowsMarkdown(found.model), /\*\*To validate:\*\* SEC-LOG-01 not verified/);
});

test('a journey may not take the id of a part or a connection', () => {
  for (const id of ['a', 'r-a-b'])
    assert.throws(() => made(PAIR + journey(['a -> b: Goes'], id)), error => /is already the id of/.test(error.message) && error.line === 7, id);
});

test('two connections each way with different protocols need "protocol"; alike, the way of the step decides', () => {
  const both = protocol => PAIR.replace('  - a -> b: HTTPS\n', `  - a -> b: HTTPS\n  - b -> a: ${protocol}\n`) + journey(['b -> a: Back']);
  assert.throws(() => made(both('AMQP')), /two connections.*"protocol"/);
  assert.equal(made(both('HTTPS')).journey.steps[0].id, 'r-b-a');
});

const ZONED = `environments:
  dev: {}
  prod: {production: true}
zones:
  dmz: {}
  app: {}
nodes:
  user: {type: actor, zone: internet}
  web: {type: webclient, zone: dmz, environment: prod}
  api: {type: service, zone: app, environment: prod}
  job: {type: service, zone: app, environment: prod}
  edge: {type: network, name: Edge, guards: [internet, dmz]}
connects:
  - user -> web: HTTPS
  - api -> job: HTTPS
`;

test('a firewall on the internet stands next to the internet, whatever else would cross it less', () => {
  for (const text of [ZONED, ZONED.replace('api: {type: service, zone: app, environment: prod}', 'api: {type: service, zone: app, environment: dev}')
    .replace('job: {type: service, zone: app, environment: prod}', 'job: {type: service, zone: app, environment: dev}')]) {
    const {layout} = draw(flowSteps, made(text + journey(['user -> web: In', 'api -> job: Works'])));
    const [wall] = layout.walls, user = layout.columns[0];
    for (const column of layout.columns.slice(1)) assert.ok(column.x > wall.x, `${column.id} is drawn outside the firewall`);
    assert.ok(wall.x > user.x + user.width);
  }
});

test('a firewall to third parties stands next to them', () => {
  const text = ZONED.replace('guards: [internet, dmz]', 'guards: [dmz, external]').replace('  edge:', '  bank: {type: service, zone: external}\n  edge:')
    + '  - web -> bank: HTTPS\n  - job -> bank: HTTPS\n' + journey(['web -> bank: Pays', 'job -> bank: Tells', 'api -> job: Works']);
  const {layout} = draw(flowSteps, made(text));
  const [wall] = layout.walls, bank = layout.columns.at(-1);
  for (const column of layout.columns.slice(0, -1)) assert.ok(column.x + column.width < wall.x, `${column.id} is drawn outside the firewall`);
  assert.ok(wall.x < bank.x);
});

const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const rectOf = ({at, width, height}) => ({x: at.x - width / 2, y: at.y - height / 2, width, height});

test('many numbers between neighbours cover neither box nor arrowhead', () => {
  const steps = Array.from({length: 16}, (_, i) => i % 2 ? 'api -> job: Works' : 'user -> web: In');
  const text = ZONED + journey(steps);
  for (const [style, labels] of [[flowContext, l => l.lines], [flowZones, l => l.badges]]) {
    const {layout} = draw(style, made(text));
    for (const label of labels(layout)) for (const box of layout.boxes)
      assert.ok(!overlaps(rectOf(label), box), `${style.name}: ${label.label} covers ${box.id}`);
  }
  const {layout} = draw(flowContext, made(text));
  for (const line of layout.lines) {
    const [from, to] = [line.points[0], line.points.at(-1)];
    if (from.y === to.y) assert.ok(Math.abs(to.x - from.x) >= line.width + 24, `${line.label} leaves no room for the arrowheads`);
  }
});

test('a person\'s connection to one environment is not explained by their connection to another', () => {
  const {arch} = convert(`environments:\n  dev: {}\n  prod: {}\nzones:\n  app: {}\nnodes:\n  user: {type: actor, zone: internet}\n  a.web: {type: service, zone: app, environment: prod}\n  b.web: {type: service, zone: app, environment: dev}\nconnects:\n  - user -> a.web: HTTPS\n  - user -> b.web: HTTPS\n` + journey(['user -> a.web: Uses']), library);
  const model = flowModel(arch, [], {blocks: new Map([['a.web', 'shop'], ['b.web', 'shop']])});
  assert.deepEqual(model.unexplained.map(c => [c.from, c.to]), [['user', 'b.web']]);
});

test('a second use of a block in the same environment is not explained by the first', () => {
  const {arch} = convert(`environments:\n  prod: {}\nzones:\n  app: {}\nnodes:\n  a.web: {type: service, zone: app, environment: prod}\n  a.api: {type: service, zone: app, environment: prod}\n  b.web: {type: service, zone: app, environment: prod}\n  b.api: {type: service, zone: app, environment: prod}\nconnects:\n  - a.web -> a.api: HTTPS\n  - b.web -> b.api: HTTPS\n` + journey(['a.web -> a.api: Goes']), library);
  const model = flowModel(arch, [], {blocks: new Map(arch.nodes.map(n => [n['unique-id'], 'shop']))});
  assert.deepEqual(model.unexplained.map(c => c.from), ['b.web']);
});

test('the zones style says when a step of a part to itself has no number on the grid', () => {
  const found = made(ZONED.replace('connects:\n', 'connects:\n  - api -> api: HTTPS\n') + journey(['api -> api: Retries']));
  assert.match(draw(flowZones, found).svg, /1 step from a part to itself has no number on the grid/);
});
