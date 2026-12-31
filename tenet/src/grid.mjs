/**
 * Where each part of a zoned design goes: environments are columns, zones are rows, and a firewall is a bar on the
 * border it guards. Nothing is solved for: a part's place in the design decides its place in the picture.
 */
import {textWidth} from './shapes.mjs';
import {OUTSIDE} from './zones.mjs';

const LEFT = 130, HEADER = 34, PAD = 16, GAP = 48, GUTTER = 24, BAR = 14, LEVEL = 18, MIN_COLUMN = 200;

const sum = list => list.reduce((a, b) => a + b, 0);

/** The rows a name stands for: a zone's own, or all of a cloud's. */
const rowsOf = (rows, name) => rows.flatMap((r, i) => r.id === name || r.cloud === name ? [i] : []);

/**
 * The gap a firewall stands in. `axis` is "rows" or "columns"; `gap` counts from before the first. Next to the
 * first of the two names, on the side of the second.
 */
function barsOf(model, rows) {
  const environments = model.environments.map(e => e.id);
  return model.firewalls.flatMap(({id, guards: [a, b], environment}) => {
    if (environments.includes(a)) {
      const [i, j] = [environments.indexOf(a), environments.indexOf(b)];
      return [{id, axis: 'columns', gap: j > i ? i + 1 : i, column: null}];
    }
    const [first, second] = [rowsOf(rows, a), rowsOf(rows, b)];
    if (!first.length || !second.length) return [];
    const [low, high] = [first, second].sort((x, y) => x[0] - y[0]);
    // Two clouds meet wherever rows of one give way to rows of the other; two zones meet beside the first named.
    const cloud = !rows.some(r => r.id === a);
    const ordered = [...low, ...high].sort((x, y) => x - y);
    const gaps = cloud ? ordered.filter((row, k) => k && first.includes(row) !== first.includes(ordered[k - 1]))
      : [second[0] > first[0] ? first[0] + 1 : first[0]];
    return gaps.map(gap => ({id, axis: 'rows', gap, column: environment}));
  });
}

/** Bars that would cover each other are stacked. */
function stack(bars) {
  const levels = new Map();
  for (const bar of bars) {
    const key = `${bar.axis} ${bar.gap}`;
    const taken = levels.get(key) ?? [];
    bar.level = taken.push(bar.id) - 1;
    levels.set(key, taken);
  }
  return (axis, gap) => (levels.get(`${axis} ${gap}`)?.length ?? 0) * LEVEL;
}

export function place(model, parts, sizeOf, gutters = {}) {
  const sizes = new Map(parts.map(n => [n['unique-id'], sizeOf(n)]));
  const inZone = id => parts.filter(n => model.places[n['unique-id']].zone === id).map(n => n['unique-id']);
  const guarded = new Set(model.firewalls.flatMap(f => f.guards));
  const all = [{id: 'internet', name: 'Internet', cloud: null}, ...model.zones, {id: 'external', name: 'Third parties', cloud: null}];
  const rows = all.filter(z => inZone(z.id).length || guarded.has(z.id) || (z.cloud && guarded.has(z.cloud)))
    .map(({id, name, cloud}) => ({id, name, cloud}));
  const bars = barsOf(model, rows);
  const reserved = stack(bars);

  const lineWidth = ids => sum(ids.map(id => sizes.get(id).width)) + (gutters.gap ?? GAP) * Math.max(0, ids.length - 1);
  const cell = (zone, environment) => inZone(zone).filter(id => model.places[id].environment === environment);
  const columns = model.environments.map(e => ({id: e.id, name: e.name,
    width: Math.max(MIN_COLUMN, ...rows.map(r => lineWidth(cell(r.id, e.id)) + 2 * PAD))}));
  // A long line of third parties widens the grid under it.
  const outside = Math.max(0, ...OUTSIDE.map(z => lineWidth(inZone(z)) + 2 * PAD));
  const short = outside - sum(columns.map(c => c.width));
  if (short > 0) columns.forEach(c => c.width += Math.ceil(short / columns.length));

  const channels = {columns: [], rows: []};
  const left = Math.max(LEFT, ...rows.map(r => Math.ceil(textWidth(r.name, 13)) + GUTTER));
  let x = left;
  for (let i = 0; i <= columns.length; i++) {
    const free = gutters.columns?.[i] ?? GUTTER, taken = reserved('columns', i);
    channels.columns.push({x: x + taken, width: free, start: x});
    x += free + taken;
    if (i < columns.length) {
      columns[i].x = x;
      x += columns[i].width;
    }
  }
  let y = HEADER;
  for (let i = 0; i <= rows.length; i++) {
    const free = gutters.rows?.[i] ?? GUTTER, taken = reserved('rows', i);
    channels.rows.push({y: y + taken, height: free, start: y});
    y += free + taken;
    if (i < rows.length) {
      rows[i].y = y;
      rows[i].height = Math.max(36, ...inZone(rows[i].id).map(id => sizes.get(id).height)) + 2 * PAD;
      y += rows[i].height;
    }
  }

  const span = {x: columns[0].x, width: columns.at(-1).x + columns.at(-1).width - columns[0].x};
  const boxes = rows.flatMap((r, i) => {
    const cells = OUTSIDE.includes(r.id) ? [{column: null, ...span, ids: inZone(r.id)}]
      : columns.map(c => ({column: c.id, x: c.x, width: c.width, ids: cell(r.id, c.id)}));
    return cells.flatMap(({column, x: left, width, ids}) => {
      let at = left + Math.round((width - lineWidth(ids)) / 2);
      return ids.map(id => {
        const box = {id, x: at, y: r.y + PAD, width: sizes.get(id).width, height: r.height - 2 * PAD, row: i, column};
        at += box.width + (gutters.gap ?? GAP);
        return box;
      });
    });
  });

  const drawn = bars.map(({id, axis, gap, column, level}) => {
    if (axis === 'columns')
      return {id, x: channels.columns[gap].start + level * LEVEL + 2, y: HEADER, width: BAR, height: y - HEADER, vertical: true};
    // A firewall for every environment reaches over the outer gutters too, so no line can seem to go round it.
    const reach = {x: channels.columns[0].start, width: x - channels.columns[0].start};
    const over = columns.find(c => c.id === column) ?? reach;
    return {id, x: over.x, y: channels.rows[gap].start + level * LEVEL + 2, width: over.width, height: BAR, vertical: false, reach};
  });
  return {width: x, height: y, columns, rows, boxes, bars: drawn, channels};
}
