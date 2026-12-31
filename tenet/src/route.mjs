/**
 * The grid's lines. They run only in the gaps between rows and between columns, each on a track of its own, so
 * none goes through a box and no two lie on each other.
 */
import {place} from './grid.mjs';

const TRACK = 12, GUTTER = 24, CLEAR = 3, EDGE = 4, APART = 10;
const round = n => Math.round(n * 10) / 10;
const middle = box => box.x + box.width / 2;

/** How one connection gets from box to box: straight across, or through one or two row gutters. */
function plan(from, to, boxes) {
  if (from.row === to.row && from.column === to.column) {
    const [left, right] = [from, to].sort((a, b) => a.x - b.x);
    if (!boxes.some(b => b.row === from.row && b.x > left.x && b.x < right.x)) return {straight: true};
  }
  const down = to.row > from.row, up = to.row < from.row;
  return {out: up ? 'top' : 'bottom', in: down ? 'top' : 'bottom',
    first: up ? from.row : from.row + 1, last: down ? to.row : to.row + 1};
}

const nearest = (channels, x) => channels.reduce((best, c, i) =>
  Math.abs(c.x + c.width / 2 - x) < Math.abs(channels[best].x + channels[best].width / 2 - x) ? i : best, 0);

/** The x of each line's end on each side of each box, spread in the order of the other ends. */
function ports(routes) {
  const sides = new Map();
  const at = (box, side, other, route, end) => {
    const key = `${box.id} ${side}`;
    sides.set(key, [...sides.get(key) ?? [], {box, other: middle(other), route, end}]);
  };
  for (const r of routes.filter(r => !r.straight)) {
    at(r.from, r.out, r.to, r, 'start');
    at(r.to, r.in, r.from, r, 'end');
  }
  for (const list of sides.values())
    list.sort((a, b) => a.other - b.other || a.route.n - b.route.n)
      .forEach((port, k) => port.route[port.end] = port.box.x + port.box.width * (k + 1) / (list.length + 1));
}

/** Move line ends that would lie on a lane, or on another end in the same gutter. */
function separate(routes, lanes) {
  const used = new Map();
  const free = (gutter, x) => [...lanes, ...used.get(gutter) ?? []].every(other => Math.abs(other - x) >= CLEAR);
  for (const r of routes.filter(r => !r.straight))
    for (const [end, box, gutter] of [['start', r.from, r.first], ['end', r.to, r.last]]) {
      const [low, high] = [box.x + EDGE, box.x + box.width - EDGE];
      let x = r[end];
      for (let tried = 0; tried < high - low && !free(gutter, x); tried++) x = x + 1 > high ? low : x + 1;
      r[end] = x;
      used.set(gutter, [...used.get(gutter) ?? [], x]);
    }
}

/** Everything the lines need of the gutters: which each uses, and in which column gutter it climbs. */
function routesOf(placed, connections, lanes) {
  const boxes = new Map(placed.boxes.map(b => [b.id, b]));
  return connections.filter(c => boxes.has(c.from) && boxes.has(c.to)).map((c, n) => {
    const from = boxes.get(c.from), to = boxes.get(c.to);
    const route = {n, id: c.id, from, to, ...plan(from, to, placed.boxes)};
    if (!route.straight && route.first !== route.last) route.lane = lanes?.[n] ?? nearest(placed.channels.columns, middle(to));
    return route;
  });
}

/** Tracks in each gutter, given in the order the connections are written. */
function tracks(routes) {
  const rows = [], columns = [];
  const take = (list, i) => (list[i] = (list[i] ?? 0) + 1) - 1;
  for (const r of routes.filter(r => !r.straight)) {
    r.firstTrack = take(rows, r.first);
    if (r.first !== r.last) {
      r.lastTrack = take(rows, r.last);
      r.laneTrack = take(columns, r.lane);
    }
  }
  return {rows, columns};
}

export function layoutGrid(model, parts, connections, sizeOf, gap, rise = 0) {
  const rough = routesOf(place(model, parts, sizeOf, {gap}), connections);
  const counted = tracks(rough);
  const room = list => Array.from(list, n => Math.max(GUTTER, TRACK * ((n ?? 0) + 1)));
  const placed = place(model, parts, sizeOf, {rows: room(counted.rows).map(n => Math.max(n, rise)), columns: room(counted.columns), gap});
  const routes = routesOf(placed, connections, rough.map(r => r.lane));
  const count = tracks(routes);

  const y = (gutter, track) => {
    const c = placed.channels.rows[gutter];
    return round(c.y + c.height * (track + 1) / (count.rows[gutter] + 1));
  };
  const x = (gutter, track) => {
    const c = placed.channels.columns[gutter];
    return round(c.x + c.width * (track + 1) / (count.columns[gutter] + 1));
  };
  ports(routes);
  separate(routes, routes.filter(r => r.lane !== undefined).map(r => x(r.lane, r.laneTrack)));

  // Lines both ways between neighbours lie side by side.
  const pairs = new Map();
  const pairOf = r => [r.from.id, r.to.id].sort().join(' ');
  for (const r of routes.filter(r => r.straight)) pairs.set(pairOf(r), [...pairs.get(pairOf(r)) ?? [], r]);

  const lines = routes.map(r => {
    if (r.straight) {
      const list = pairs.get(pairOf(r));
      const height = round(r.from.y + r.from.height / 2 + (list.indexOf(r) - (list.length - 1) / 2) * APART);
      const [a, b] = r.from.x < r.to.x ? [r.from.x + r.from.width, r.to.x] : [r.from.x, r.to.x + r.to.width];
      return {id: r.id, points: [{x: a, y: height}, {x: b, y: height}]};
    }
    const edge = (box, side) => side === 'top' ? box.y : box.y + box.height;
    const start = {x: round(r.start), y: edge(r.from, r.out)}, end = {x: round(r.end), y: edge(r.to, r.in)};
    const first = y(r.first, r.firstTrack);
    const through = r.first === r.last ? [{x: start.x, y: first}, {x: end.x, y: first}]
      : [{x: start.x, y: first}, {x: x(r.lane, r.laneTrack), y: first},
        {x: x(r.lane, r.laneTrack), y: y(r.last, r.lastTrack)}, {x: end.x, y: y(r.last, r.lastTrack)}];
    return {id: r.id, points: [start, ...through, end]};
  });
  return {...placed, lines};
}
