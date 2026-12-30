import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {place} from '../src/grid.mjs';
import {libraryFor} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';
import {zonesOf} from '../src/zones.mjs';
import {write} from './zones-fixture.mjs';

const file = write();
const text = readFileSync(file, 'utf8');
const {arch} = convert(text, (await libraryFor(file, text, {})).lib);
const model = zonesOf(arch);
const parts = arch.nodes.filter(n => model.places[n['unique-id']]);
const size = () => ({width: 120, height: 50});
const placed = place(model, parts, size);
const at = (p, id) => p.boxes.find(b => b.id === id);
const row = (p, id) => p.rows.find(r => r.id === id);
const bar = (p, id) => p.bars.find(b => b.id === id);

test('the same part lines up across environments', () => {
  assert.equal(at(placed, 'shop-staging.web').y, at(placed, 'shop-prod.web').y);
  assert.deepEqual(placed.rows.map(r => r.id), ['internet', 'dmz', 'app', 'data', 'fraud', 'external']);
  assert.deepEqual(placed.columns.map(c => c.id), ['staging', 'prod']);
});

test('each part is inside its column and no two overlap', () => {
  for (const box of placed.boxes.filter(b => b.column)) {
    const column = placed.columns.find(c => c.id === box.column);
    assert.ok(box.x >= column.x && box.x + box.width <= column.x + column.width, box.id);
  }
  for (const a of placed.boxes)
    for (const b of placed.boxes)
      if (a !== b)
        assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `${a.id} ${b.id}`);
});

test('each firewall stands between the rows it guards', () => {
  for (const [id, above, below] of [['edge', 'internet', 'dmz'], ['inner', 'dmz', 'app'], ['datafw', 'app', 'data']]) {
    assert.ok(bar(placed, id).y >= row(placed, above).y + row(placed, above).height, id);
    assert.ok(bar(placed, id).y + bar(placed, id).height <= row(placed, below).y, id);
  }
});

test('a wider gutter moves what is below it', () => {
  const wider = place(model, parts, size, {rows: [24, 60]});
  assert.equal(row(wider, 'dmz').y - row(placed, 'dmz').y, 36);
  assert.equal(row(wider, 'data').y - row(placed, 'data').y, 36);
});

test('a firewall between environments stands between their columns', () => {
  const between = place({...model, firewalls: [{id: 'x', guards: ['staging', 'prod'], environment: null}]}, parts, size);
  const [staging, prod] = between.columns;
  assert.ok(bar(between, 'x').vertical);
  assert.ok(bar(between, 'x').x >= staging.x + staging.width && bar(between, 'x').x + bar(between, 'x').width <= prod.x);
});

test('the same design is always placed the same way', () => {
  assert.deepEqual(place(model, parts, size), placed);
});
