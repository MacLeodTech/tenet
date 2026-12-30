import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {libraryFor} from '../src/pipeline.mjs';
import {layoutGrid} from '../src/route.mjs';
import {convert} from '../src/yaml-to-calm.mjs';
import {hopsOf, zonesOf} from '../src/zones.mjs';
import {write} from './zones-fixture.mjs';

const file = write();
const text = readFileSync(file, 'utf8');
const {arch} = convert(text, (await libraryFor(file, text, {})).lib);
const fixture = {model: zonesOf(arch), parts: arch.nodes.filter(n => zonesOf(arch).places[n['unique-id']]),
  connections: arch.relationships.flatMap(r => hopsOf(r).map(h => ({id: r['unique-id'], from: h.from.id, to: h.to.id})))};

/** 3 environments, 4 zones and 5 parts in each cell, with 60 connections picked by formula. */
function large() {
  const model = {environments: ['e1', 'e2', 'e3'].map(id => ({id, name: id})),
    zones: ['z1', 'z2', 'z3', 'z4'].map(id => ({id, name: id, cloud: null})), places: {}, firewalls: [
      {id: 'f1', guards: ['z1', 'z2'], environment: null}, {id: 'f2', guards: ['e1', 'e2'], environment: null}]};
  const parts = [];
  for (const z of model.zones)
    for (const e of model.environments)
      for (let n = 0; n < 5; n++) {
        const id = `${e.id}-${z.id}-${n}`;
        parts.push({'unique-id': id});
        model.places[id] = {zone: z.id, environment: e.id};
      }
  const connections = Array.from({length: 60}, (_, i) =>
    ({id: `c${String(i).padStart(2, '0')}`, from: parts[(i * 7) % 60]['unique-id'], to: parts[(i * 13 + 1) % 60]['unique-id']}))
    .filter(c => c.from !== c.to);
  return {model, parts, connections};
}

const size = () => ({width: 120, height: 50});
const segments = line => line.points.slice(1).map((b, i) => [line.points[i], b]);
const onEdge = (p, b) => p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height
  && (p.x === b.x || p.x === b.x + b.width || p.y === b.y || p.y === b.y + b.height);

for (const [name, {model, parts, connections}] of [['the fixture', fixture], ['a large design', large()]]) {
  const placed = layoutGrid(model, parts, connections, size);
  const boxes = new Map(placed.boxes.map(b => [b.id, b]));

  test(`${name}: every connection is drawn, from its source to its target`, () => {
    assert.equal(placed.lines.length, connections.length);
    placed.lines.forEach((line, i) => {
      assert.ok(onEdge(line.points[0], boxes.get(connections[i].from)), `${line.id} start`);
      assert.ok(onEdge(line.points.at(-1), boxes.get(connections[i].to)), `${line.id} end`);
    });
  });

  test(`${name}: lines run level or upright and never through a box`, () => {
    for (const line of placed.lines)
      for (const [a, b] of segments(line)) {
        assert.ok(a.x === b.x || a.y === b.y, line.id);
        for (const box of placed.boxes)
          assert.ok(Math.max(a.x, b.x) <= box.x || Math.min(a.x, b.x) >= box.x + box.width
            || Math.max(a.y, b.y) <= box.y || Math.min(a.y, b.y) >= box.y + box.height, `${line.id} through ${box.id}`);
      }
  });

  test(`${name}: no two lines run over each other`, () => {
    const all = placed.lines.flatMap((line, i) => segments(line).map(([a, b]) => ({i, a, b})));
    const overlap = (p, q, along, across) => p.a[across] === p.b[across] && q.a[across] === q.b[across]
      && Math.abs(p.a[across] - q.a[across]) < 1
      && Math.min(Math.max(p.a[along], p.b[along]), Math.max(q.a[along], q.b[along]))
        - Math.max(Math.min(p.a[along], p.b[along]), Math.min(q.a[along], q.b[along])) > 0.5;
    for (const p of all)
      for (const q of all)
        if (p.i < q.i) assert.ok(!overlap(p, q, 'x', 'y') && !overlap(p, q, 'y', 'x'),
          `${placed.lines[p.i].id} and ${placed.lines[q.i].id}`);
  });

  test(`${name}: drawn the same way every time`, () => {
    assert.deepEqual(layoutGrid(model, parts, connections, size), placed);
  });
}
