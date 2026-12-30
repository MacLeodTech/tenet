import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {draw} from '../src/diagram.mjs';
import {rows} from '../src/rows.mjs';
import {viewsOf} from '../src/views.mjs';

const size = () => ({width: 200, height: 60});
const part = id => ({'unique-id': id, 'node-type': 'service', name: id});
const link = (a, b) => ({'unique-id': `r-${a}-${b}`, protocol: 'HTTPS',
  'relationship-type': {connects: {source: {node: a}, destination: {node: b}}}});
const holds = (container, ...nodes) => ({'unique-id': `c-${container}`, 'relationship-type': {'composed-of': {container, nodes}}});
const names = n => Array.from({length: n}, (_, i) => `stack-${i}`);

/** A front door to 20 boxes, four boxes it does not reach, and connections that go up, down and along. */
function busy() {
  const reached = names(20), others = ['tunnel', 'vpn', 'runners', 'dns'];
  const arch = {nodes: ['door', ...reached, ...others].map(part), relationships: [
    ...reached.map(id => link('door', id)), link('tunnel', 'door'), link('stack-0', 'stack-1'), link('stack-1', 'stack-0'),
    link('stack-19', 'stack-0'), link('stack-0', 'stack-19'), link('runners', 'stack-3'), link('stack-7', 'door'), link('vpn', 'dns')]};
  return {arch, bands: [{caption: 'Front door', ids: ['door']}, {caption: 'What it connects to', ids: reached},
    {caption: 'Everything else', ids: others}]};
}

const inner = (box, a, b) => {   // does the segment a-b enter the box, edges apart?
  const lo = {x: Math.min(a.x, b.x), y: Math.min(a.y, b.y)}, hi = {x: Math.max(a.x, b.x), y: Math.max(a.y, b.y)};
  return lo.x < box.x + box.width - 0.5 && hi.x > box.x + 0.5 && lo.y < box.y + box.height - 0.5 && hi.y > box.y + 0.5;
};
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function sound(arch, placed) {
  assert.equal(placed.boxes.length, arch.nodes.length);
  assert.equal(placed.lines.length, arch.relationships.length);
  for (const [i, a] of placed.boxes.entries()) for (const b of placed.boxes.slice(i + 1)) assert.ok(!overlap(a, b), `${a.id} on ${b.id}`);
  const at = new Map(placed.boxes.map(b => [b.id, b]));
  const touches = (box, p) => p.x >= box.x && p.x <= box.x + box.width && (Math.abs(p.y - box.y) < 0.5 || Math.abs(p.y - box.y - box.height) < 0.5);
  for (const {relationship: r, points, label} of placed.lines) {
    const {source, destination} = r['relationship-type'].connects;
    assert.ok(touches(at.get(source.node), points[0]), `${r['unique-id']} starts at its source`);
    assert.ok(touches(at.get(destination.node), points.at(-1)), `${r['unique-id']} ends at its destination`);
    for (let i = 1; i < points.length; i++) {
      assert.ok(points[i].x === points[i - 1].x || points[i].y === points[i - 1].y, `${r['unique-id']} is square`);
      for (const box of placed.boxes) assert.ok(!inner(box, points[i - 1], points[i]), `${r['unique-id']} crosses ${box.id}`);
    }
    assert.ok(points.every(p => p.x >= 0 && p.x <= placed.width && p.y >= 0 && p.y <= placed.height), r['unique-id']);
    for (const box of placed.boxes) assert.ok(!overlap(label, box), `the label of ${r['unique-id']} lies on ${box.id}`);
  }
  for (const [i, a] of placed.lines.entries()) for (const b of placed.lines.slice(i + 1))
    assert.ok(!overlap(a.label, b.label), `${a.relationship['unique-id']} and ${b.relationship['unique-id']} labels`);
}

/** Lines from different sources never run along each other, so none reads as a connection the design does not have. */
function apart(placed) {
  const segments = placed.lines.flatMap(({relationship, points}) => points.slice(1).map((b, i) =>
    ({from: relationship['relationship-type'].connects.source.node, a: points[i], b})));
  for (const s of segments) for (const t of segments) {
    if (s.from >= t.from) continue;
    for (const [fixed, along] of [['x', 'y'], ['y', 'x']]) {
      if (s.a[fixed] !== s.b[fixed] || t.a[fixed] !== t.b[fixed] || Math.abs(s.a[fixed] - t.a[fixed]) >= 3) continue;
      const shared = Math.min(Math.max(s.a[along], s.b[along]), Math.max(t.a[along], t.b[along]))
        - Math.max(Math.min(s.a[along], s.b[along]), Math.min(t.a[along], t.b[along]));
      assert.ok(shared < 0.5, `${s.from} and ${t.from} run together`);
    }
  }
}

test('rows wrap, keep every connection and cross no box', () => {
  const {arch, bands} = busy();
  const placed = rows(arch, size, bands);
  sound(arch, placed);
  apart(placed);
  assert.ok(placed.width <= 1560, `${placed.width}`);
  assert.deepEqual(placed.captions.map(c => c.text), ['Front door', 'What it connects to', 'Everything else']);
  const y = id => placed.boxes.find(b => b.id === id).y;
  assert.ok(y('door') < y('stack-0') && y('stack-0') < y('stack-19') && y('stack-19') < y('tunnel'));
  assert.deepEqual(rows(arch, size, bands), placed);
});

test('a dense design still crosses no box', () => {
  const ids = names(14);
  const arch = {nodes: ids.map(part), relationships: ids.flatMap((a, i) => ids.filter((b, j) => i !== j && (i + j) % 3 === 0).map(b => link(a, b)))};
  const placed = rows(arch, size, [{ids}]);
  sound(arch, placed);
  apart(placed);
  assert.deepEqual(placed.captions, []);
});

const design = () => ({nodes: ['gate', 'a', 'b', 'c', 'x', 'y'].map(part).concat(['g1', 'g2', 'g3'].map(part)),
  relationships: [holds('g1', 'a'), holds('g2', 'b'), holds('g3', 'c'), link('gate', 'a'), link('gate', 'b'), link('gate', 'c'), link('x', 'gate')]});

test('the front door is the part outside every group that connects to the most boxes', () => {
  const [overview] = viewsOf(design(), []);
  assert.deepEqual(overview.bands, [{caption: 'Front door', ids: ['gate']}, {caption: 'What it connects to', ids: ['g1', 'g2', 'g3']},
    {caption: 'Everything else', ids: ['x', 'y']}]);
});

test('with no front door the boxes are only wrapped', () => {
  const a = design();
  a.relationships.splice(3, 1);
  const [overview] = viewsOf(a, []);
  assert.deepEqual(overview.bands, [{ids: ['gate', 'x', 'y', 'g1', 'g2', 'g3']}]);
});

test('the overview picture is no wider than 1600', async () => {
  const groups = names(24);
  const arch = {nodes: [part('door'), ...groups.map(part), ...groups.map(g => part(`${g}-app`))],
    relationships: [...groups.map(g => holds(g, `${g}-app`)), ...groups.map(g => link('door', `${g}-app`))]};
  const [overview] = viewsOf(arch, []);
  const svg = await draw(overview.arch, [], {checked: true, bands: overview.bands});
  assert.ok(Number(svg.match(/^<svg [^>]*width="(\d+)"/)[1]) <= 1600, svg.slice(0, 120));
  assert.equal(svg.match(/<polyline /g).length >= 24, true);
  assert.match(svg, /What it connects to/);
});
