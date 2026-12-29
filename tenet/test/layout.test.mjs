import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {layout} from '../src/layout.mjs';

const size = (node, group) => group ? {width: 120, height: 40} : {width: 180, height: 60};
const nodes = (...ids) => ids.map(id => ({'unique-id': id, 'node-type': 'service', name: id}));
const connects = (id, a, b, more = {}) => ({'unique-id': id,
  'relationship-type': {connects: {source: {node: a}, destination: {node: b}}}, ...more});
const holds = (id, container, ...members) => ({'unique-id': id, 'relationship-type': {'composed-of': {container, nodes: members}}});

const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
/** Any two boxes are apart, or a group holds the other; no label lies on a box. */
function tidy({boxes, lines, width, height}) {
  for (const [i, a] of boxes.entries()) {
    assert.ok(inside(a, {x: 0, y: 0, width, height}), `${a.id} is outside the picture`);
    for (const b of boxes.slice(i + 1))
      assert.ok(!overlap(a, b) || a.group && inside(b, a) || b.group && inside(a, b), `${a.id} overlaps ${b.id}`);
  }
  for (const {label} of lines.filter(l => l.label))
    for (const box of boxes.filter(b => !b.group)) assert.ok(!overlap(label, box), `${label.text} lies on ${box.id}`);
}

test('every part of a real model is placed, apart, with its groups around it', async () => {
  const arch = JSON.parse(readFileSync(new URL('../../models/opsdeck.full.architecture.json', import.meta.url)));
  const placed = await layout(arch, size);
  tidy(placed);
  for (const node of arch.nodes) assert.ok(placed.boxes.some(b => b.id === node['unique-id']), node['unique-id']);
  const depths = placed.boxes.filter(b => b.group).map(b => b.depth);
  assert.deepEqual(depths, [...depths].sort((a, b) => a - b));
  assert.deepEqual(await layout(arch, size), placed);
});

test('a line has its protocol as a label, or none', async () => {
  const arch = {nodes: nodes('a', 'b', 'c'), relationships: [connects('one', 'a', 'b', {protocol: 'HTTPS'}),
    connects('two', 'a', 'b', {protocol: 'JDBC'}), connects('three', 'b', 'c')]};
  const placed = await layout(arch, size);
  tidy(placed);
  assert.deepEqual(placed.lines.map(l => [l.relationship['unique-id'], l.label?.text ?? null]).sort(),
    [['one', 'HTTPS'], ['three', null], ['two', 'JDBC']]);
  for (const {points, label} of placed.lines) {
    assert.ok(points.length >= 2);
    if (label) assert.ok(label.width > 0 && label.height > 0 && label.y > 0);
  }
});

test('a part in two groups is drawn in both, with a line and label to each', async () => {
  const arch = {nodes: nodes('g1', 'g2', 'shared', 'api'), relationships: [holds('c1', 'g1', 'shared'),
    holds('c2', 'g2', 'shared'), connects('r', 'api', 'shared', {protocol: 'TLS'})]};
  const placed = await layout(arch, size);
  tidy(placed);
  assert.equal(placed.boxes.filter(b => b.id === 'shared').length, 2);
  assert.deepEqual(placed.lines.map(l => l.label.text), ['TLS', 'TLS']);
});

test('interacts fans out', async () => {
  const arch = {nodes: nodes('me', 'a', 'b'), relationships: [{'unique-id': 'i',
    'relationship-type': {interacts: {actor: 'me', nodes: ['a', 'b']}}}]};
  assert.equal((await layout(arch, size)).lines.length, 2);
});

test('a group is as wide as its title needs', async () => {
  const arch = {nodes: nodes('g', 'a'), relationships: [holds('c', 'g', 'a')]};
  const [group] = (await layout(arch, (node, isGroup) => isGroup ? {width: 600, height: 80} : {width: 180, height: 60})).boxes;
  assert.ok(group.width >= 600, `${group.width}`);
  const placed = await layout(arch, (node, isGroup) => isGroup ? {width: 600, height: 80} : {width: 180, height: 60});
  assert.ok(placed.boxes[1].y - placed.boxes[0].y >= 80);
});

test('too many copies draws each part once, and says so', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  const groups = Array.from({length: 40}, (_, i) => `g${i}`), shared = Array.from({length: 30}, (_, i) => `s${i}`);
  const arch = {nodes: nodes(...groups, ...shared), relationships: groups.map(g => holds(`c-${g}`, g, ...shared))};
  const placed = await layout(arch, size);
  assert.equal(placed.boxes.filter(b => b.id === 's0').length, 1);
  assert.match(warnings.join(), /too large/);
});

test('no parts', async () => {
  assert.deepEqual(await layout({nodes: [], relationships: []}, size), {width: 0, height: 0, boxes: [], lines: []});
});

test('a large design is laid out in seconds', async () => {
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  const ids = Array.from({length: 150}, (_, i) => `n${i}`), groups = Array.from({length: 15}, (_, i) => `g${i}`);
  const arch = {nodes: nodes(...groups, ...ids), relationships: [
    ...groups.map((g, i) => holds(`c-${g}`, g, ...ids.slice(i * 10, i * 10 + 10))),
    ...Array.from({length: 200}, (_, i) => connects(`r${i}`, ids[random(150)], ids[random(150)], {protocol: 'HTTPS'}))]};
  const started = performance.now();
  await layout(arch, size);
  const seconds = (performance.now() - started) / 1000;
  assert.ok(seconds < 8, `${seconds.toFixed(1)} s`);
});
