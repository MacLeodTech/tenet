/** What a review of the journeys found: each of these once made a picture or list say less, or more, than was so. */
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {design} from './changes-fixture.mjs';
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

test('two connections a step cannot tell apart are to be merged, not told apart by protocol', () => {
  const twice = PAIR.replace('  - a -> b: HTTPS\n', '  - a -> b: HTTPS\n  - a -> b: HTTPS\n');
  for (const step of ['a -> b: Goes', 'a -> b: {says: Goes, protocol: HTTPS}'])
    assert.throws(() => made(twice + journey([step])), error => /merge/.test(error.message) && !/say which with/.test(error.message), step);
});

test('the steps legend says what a line crossed without a dot means', () => {
  const {svg} = draw(flowSteps, made(ZONED + journey(['user -> web: In'])));
  assert.match(svg, /without a dot only crosses/);
});

test('a firewall drawn as two lines puts one dot on a step that passes it', () => {
  const text = `environments:
  prod: {}
zones:
  a1: {cloud: aws}
  b1: {cloud: azure}
  a2: {cloud: aws}
  b2: {cloud: azure}
nodes:
${['a1', 'b1', 'a2', 'b2'].map(z => `  p${z}: {type: service, zone: ${z}, environment: prod}`).join('\n')}
  wall: {type: network, name: Cloud edge, guards: [aws, azure]}
connects:
  - pa1 -> pb1: HTTPS
  - pa2 -> pb2: HTTPS
  - pa1 -> pb2: HTTPS
` + journey(['pa1 -> pb1: One', 'pa2 -> pb2: Two', 'pa1 -> pb2: Three']);
  const {layout} = draw(flowSteps, made(text));
  assert.equal(layout.walls.length, 2);
  assert.deepEqual(layout.arrows.map(a => a.dots.length), [1, 1, 1]);
});

/** Room for an arrowhead at each end of a line that has one, clear of every label. */
function clearOfHeads(labels, lines) {
  for (const {points} of lines) for (const [end, next] of [[points[0], points[1]], [points.at(-1), points.at(-2)]]) {
    const way = Math.hypot(next.x - end.x, next.y - end.y);
    const head = {x: end.x + (next.x - end.x) / way * 4.5 - 4.5, y: end.y + (next.y - end.y) / way * 4.5 - 4.5, width: 9, height: 9};
    for (const label of labels) assert.ok(!overlaps(rectOf(label), head), `${label.label} covers an arrowhead`);
  }
}

const STACKED = ZONED.replace('  - api -> job: HTTPS\n', '  - api -> job: HTTPS\n  - web -> api: HTTPS\n  - api -> api: HTTPS\n');

test('a tall number label leaves the arrowheads of an up-down line clear', () => {
  const found = made(STACKED + journey(Array.from({length: 30}, (_, i) => i % 2 ? 'web -> api: On' : 'user -> web: In')));
  const context = draw(flowContext, found).layout, zones = draw(flowZones, found).layout;
  clearOfHeads(context.lines, context.lines);
  clearOfHeads(zones.badges, zones.lines);
  for (const [labels, layout] of [[context.lines, context], [zones.badges, zones]])
    for (const label of labels) for (const box of layout.boxes) assert.ok(!overlaps(rectOf(label), box), `${label.label} covers ${box.id}`);
});

test('a wide number label leaves the loop of a part to itself in sight', () => {
  const {layout} = draw(flowContext, made(STACKED + journey(Array.from({length: 20}, (_, i) => i % 2 ? 'api -> job: Works' : 'api -> api: Again'))));
  const loop = layout.lines.find(l => l.points[0].x !== l.points.at(-1).x && l.points[0].y === l.points.at(-1).y);
  const xs = loop.points.map(p => p.x);
  assert.ok(Math.max(...xs) - Math.min(...xs) >= loop.width + 20, `${Math.max(...xs) - Math.min(...xs)} for a label of ${loop.width}`);
  clearOfHeads([loop], [loop]);
});

test('the zones legend explains a firewall of one environment', () => {
  const own = ZONED.replace('guards: [internet, dmz]}', 'guards: [internet, dmz], environment: prod}');
  assert.match(draw(flowZones, made(own + journey(['user -> web: In']))).svg, /solid there and dashed beyond/);
  assert.doesNotMatch(draw(flowZones, made(ZONED + journey(['user -> web: In']))).svg, /dashed beyond/);
});

test('a null in a CALM list of flows is reported, not a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flow-null-'));
  const file = join(dir, 'd.tenet.yaml');
  writeFileSync(file, 'nodes:\n  a: {type: service}\nflows:\n  - null\n');
  const done = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url)), 'check', file, '--repo', dir], {encoding: 'utf8'});
  assert.doesNotMatch(done.stdout + done.stderr, /Cannot read properties/);
  assert.equal(done.status, 1, done.stdout + done.stderr);
});

test('a changed step is named, not both journeys printed whole', async () => {
  const orders = steps => text => `flows:\n  order:\n    name: Orders\n    steps:\n${steps.map(s => `      - ${s}\n`).join('')}${text}`;
  const diffed = async (before, after) => (await changes(await readSide(design(orders(before))), await readSide(design(orders(after)))))
    .find(c => /order/.test(c.message));
  const BUY = 'customer -> waf: Buys', REPLY = 'waf -> customer: Confirms';
  const reworded = await diffed([BUY, REPLY], [BUY, 'waf -> customer: Refuses']);
  assert.equal(reworded.message, `'order' steps: step 2: waf -> customer "Confirms" -> waf -> customer "Refuses"`);
  assert.equal(reworded.was, 'waf -> customer "Confirms"');
  assert.equal(reworded.now, 'waf -> customer "Refuses"');
  assert.equal((await diffed([BUY], [BUY, REPLY])).message, `'order' steps: step 2 added: waf -> customer "Confirms"`);
  assert.equal((await diffed([REPLY, BUY], [BUY])).message, `'order' steps: step 1 removed: waf -> customer "Confirms"`);
});
