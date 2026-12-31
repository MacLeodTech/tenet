import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {drawContext, layoutContext} from '../src/context-draw.mjs';

const box = (id, area, more = {}) => ({id, name: id, type: 'service', area, external: false, status: null, inside: null,
  notes: [], failed: false, ...more});
const line = (n, from, to, more = {}) => ({n, from, to, heads: {from: false, to: true}, status: null,
  entries: [{says: 'HTTPS', from, to, status: null}], ...more});
const model = (boxes, lines = [], more = {}) => ({title: 'T', banner: null, boxes, lines, walls: null, errors: 0, unverified: 0, ...more});
const many = (area, n) => Array.from({length: n}, (_, i) => box(`${area}${i}`, area));
const every = () => [...many('people', 2), ...many('inbound', 3), ...many('solution', 5), ...many('outbound', 3), ...many('supporting', 2)];

/** Pieces of different lines that run along each other, so that neither can be followed. */
function onTop(lines) {
  const pieces = lines.flatMap(l => l.points.slice(1).map((b, i) => ({n: l.n, a: l.points[i], b})));
  return pieces.flatMap((p, i) => pieces.slice(i + 1).filter(q => q.n !== p.n && ['x', 'y'].some(axis => {
    const other = axis === 'x' ? 'y' : 'x';
    return p.a[axis] === p.b[axis] && q.a[axis] === q.b[axis] && Math.abs(p.a[axis] - q.a[axis]) < 2
      && Math.min(Math.max(p.a[other], p.b[other]), Math.max(q.a[other], q.b[other]))
        - Math.max(Math.min(p.a[other], p.b[other]), Math.min(q.a[other], q.b[other])) > 1;
  })).map(q => `${p.n} and ${q.n}`));
}

/** True when a straight piece of line goes through the inside of a box. */
const through = (a, b, r) => Math.max(a.x, b.x) > r.x + 0.5 && Math.min(a.x, b.x) < r.x + r.width - 0.5
  && Math.max(a.y, b.y) > r.y + 0.5 && Math.min(a.y, b.y) < r.y + r.height - 0.5;
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
function sound(layout) {
  for (const [i, a] of layout.boxes.entries()) for (const b of layout.boxes.slice(i + 1)) assert.ok(!overlap(a, b), `${a.id} on ${b.id}`);
  for (const l of layout.lines) l.points.slice(1).forEach((p, i) => {
    const from = l.points[i];
    assert.ok(from.x === p.x || from.y === p.y, `line ${l.n} is not square`);
    for (const r of layout.boxes) assert.ok(!through(from, p, r), `line ${l.n} goes through ${r.id}`);
  });
  assert.deepEqual(onTop(layout.lines), []);
}

test('each area sits where it should', () => {
  const {boxes} = layoutContext(model(every()));
  const of = area => boxes.filter(b => b.area === area);
  const most = (area, f) => Math.max(...of(area).map(f)), least = (area, f) => Math.min(...of(area).map(f));
  assert.ok(most('people', b => b.y + b.height) < least('solution', b => b.y));
  assert.ok(most('solution', b => b.y + b.height) < least('supporting', b => b.y));
  assert.ok(most('inbound', b => b.x + b.width) < least('solution', b => b.x));
  assert.ok(most('solution', b => b.x + b.width) < least('outbound', b => b.x));
});

test('no line crosses a box and no box overlaps another, whatever is connected', () => {
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 60; round++) {
    const boxes = ['people', 'inbound', 'solution', 'outbound', 'supporting'].flatMap(a => many(a, random(round < 40 ? 4 : 9)));
    if (boxes.length < 2) continue;
    const pairs = new Map();
    for (let i = random(boxes.length * 2) + 1; i > 0; i--) {
      const a = boxes[random(boxes.length)].id, b = boxes[random(boxes.length)].id;
      if (a !== b) pairs.set(JSON.stringify([a, b].sort()), [a, b]);
    }
    sound(layoutContext(model(boxes, [...pairs.values()].map(([a, b], i) => line(i + 1, a, b)))));
  }
});

test('lines from above and below into one gap do not lie on each other', () => {
  const boxes = [box('s', 'solution'), ...many('outbound', 3)];
  sound(layoutContext(model(boxes, [line(1, 's', 'outbound0'), line(2, 's', 'outbound1'), line(3, 's', 'outbound2')])));
});

test('a connection moves no box to another place in its area', () => {
  const places = lines => layoutContext(model(every(), lines)).boxes.map(b => [b.id, b.area]);
  assert.deepEqual(places([line(1, 'people0', 'outbound2')]), places([]));
});

test('a full area wraps', () => {
  for (const area of ['people', 'inbound', 'solution', 'outbound', 'supporting']) {
    const layout = layoutContext(model(many(area, 40)));
    sound(layout);
    assert.ok(layout.width <= 1600, `${area}: ${layout.width}`);
  }
});

test('long words are wrapped, not squeezed or run out of their box', () => {
  const long = 'x'.repeat(200);
  const layout = layoutContext(model([box('a', 'solution', {name: long, notes: [long]})]));
  const svg = drawContext(model([box('a', 'solution', {name: long, notes: [long]})], [], {banner: long}), {checked: true});
  assert.ok(layout.boxes[0].height > 100);
  const visible = svg.replace(/<title>[^<]*<\/title>/g, '');
  assert.ok(!visible.includes(long) && !visible.includes('textLength') && !visible.includes('…'));
});

test('every text is escaped', () => {
  const bad = '<script>"&';
  const svg = drawContext(model([box(bad, 'solution', {name: bad, notes: [bad]}), box('b', 'solution')],
    [line(1, bad, 'b', {entries: [{says: bad, from: bad, to: 'b', status: null}]})], {title: bad, banner: bad}), {checked: true, zones: bad});
  assert.ok(!svg.includes('<script>'));
});

test('the page shows statuses, the key, the banner and what is wrong', () => {
  const svg = drawContext(model([box('a', 'solution', {name: 'Orders', status: 'new', failed: true}),
    box('b', 'outbound', {name: 'Warehouse', status: 'out-of-scope', inside: [['new', 1], ['retiring', 2]]})],
  [line(1, 'a', 'b', {entries: [{says: 'Sends pick lists', from: 'a', to: 'b', status: 'retiring'}]})],
  {banner: 'Proposed', errors: 1, unverified: 2, walls: [['retiring', 1]]}), {checked: false, zones: 'd.zones.svg'});
  for (const text of ['Proposed', 'NEW', 'OUT OF SCOPE', 'inside: 1 new, 2 retiring', 'Orders → Warehouse: Sends pick lists (retiring)',
    '1 error in the design', 'd.zones.svg', '2 to validate', 'not checked', '1 firewall retiring'])
    assert.ok(svg.includes(text), text);
  assert.ok(svg.includes('class="tenet-fail"'));
  const legend = svg.slice(svg.indexOf('tenet-legend'));
  assert.ok(legend.includes('Retiring') && !legend.includes('Planned'), 'the legend lists only what is used');
});

test('a clean page says nothing is wrong', () => {
  const svg = drawContext(model([box('a', 'solution')]), {checked: true});
  assert.ok(!/error|to validate|not checked|tenet-fail/.test(svg));
});

const hub = n => model([box('s', 'solution'), ...many('outbound', n)],
  Array.from({length: n}, (_, i) => line(i + 1, 's', `outbound${i}`)));

test('many connections from one box stay apart', () => {
  for (const n of [45, 60, 100]) sound(layoutContext(hub(n)));
});

test('a number covers no other number and no box', () => {
  for (const drawn of [hub(100), model(every(), every().slice(1).map((b, i) => line(i + 1, 'people0', b.id)))]) {
    const layout = layoutContext(drawn);
    for (const [i, {at}] of layout.lines.entries()) {
      for (const other of layout.lines.slice(i + 1))
        assert.ok(Math.hypot(at.x - other.at.x, at.y - other.at.y) >= 18, `numbers ${i + 1} and ${other.n}`);
      for (const r of layout.boxes)
        assert.ok(Math.hypot(at.x - Math.max(r.x, Math.min(at.x, r.x + r.width)), at.y - Math.max(r.y, Math.min(at.y, r.y + r.height))) >= 9,
          `number ${i + 1} on ${r.id}`);
    }
  }
});
