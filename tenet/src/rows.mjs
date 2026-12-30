/**
 * The overview's own placing: boxes in rows that wrap, and every line in the gaps between the rows or in the lanes
 * at the left, so none crosses a box. Lines from one source share their way; lines from different sources never do.
 */
import {textWidth} from './shapes.mjs';

const MAX_WIDTH = 1560;     // the picture adds its margins to this
const GAP = 24;             // between boxes in a row
const LANE = 9;             // between lines that run side by side
const PORT = 44;            // between lines that reach one side of a box: room for a protocol
const CAPTION = 18;
const round = n => Math.round(n * 10) / 10;

/** `bands` is [{caption?, ids}]: each starts a row of its own. */
export function rows(arch, sizeOf, bands) {
  const nodes = new Map((arch.nodes ?? []).map(n => [n['unique-id'], n]));
  const edges = (arch.relationships ?? []).flatMap(relationship => {
    const c = relationship['relationship-type']?.connects;
    return c && nodes.has(c.source.node) && nodes.has(c.destination.node)
      ? [{relationship, source: c.source.node, target: c.destination.node}] : [];
  });
  const sources = [...new Set(edges.map(e => e.source))];

  // Rows, leaving room at the left for a lane for every source.
  const room = Math.max(600, MAX_WIDTH - sources.length * LANE - 24);
  const boxes = new Map(), grid = [], captions = [];
  for (const {caption, ids} of bands) {
    let row;
    if (caption && ids.length) captions.push({text: caption, row: grid.length});
    for (const id of ids) {
      const size = sizeOf(nodes.get(id), false);
      const into = edges.filter(e => e.target === id).length;
      const width = Math.max(size.width, Math.min(room, (into + 2) * PORT));
      if (!row || row.width + GAP + width > room) grid.push(row = {boxes: [], width: -GAP, height: 0});
      const box = {id, width, height: size.height, row: grid.length - 1, depth: 0, group: false};
      row.boxes.push(box);
      row.width += GAP + width;
      row.height = Math.max(row.height, size.height);
      boxes.set(id, box);
    }
  }

  // Gap g is above row g. A line leaves its source downwards unless its target is higher up, and arrives from above
  // only when its target is lower down.
  for (const e of edges) {
    const [from, to] = [boxes.get(e.source).row, boxes.get(e.target).row];
    e.leaves = to < from ? 'top' : 'bottom';
    e.arrives = to > from ? 'top' : 'bottom';
    e.exitGap = e.leaves === 'top' ? from : from + 1;
    e.entryGap = e.arrives === 'top' ? to : to + 1;
  }
  const trunks = sources.filter(s => edges.some(e => e.source === s && e.exitGap !== e.entryGap));
  const left = trunks.length ? 16 + trunks.length * LANE : 0;
  const across = Math.max(0, ...grid.map(r => r.width), ...captions.map(c => textWidth(c.text, 12)));
  for (const row of grid) {
    let x = left + (across - row.width) / 2;
    for (const box of row.boxes) [box.x, x] = [x, x + box.width + GAP];
  }

  // Where on a box each line leaves and arrives: spread along the side, in the order of where they come from.
  const ports = new Map();
  const port = (id, side, key, towards) => {
    const at = `${id} ${side}`;
    if (!ports.has(at)) ports.set(at, {box: boxes.get(id), side, wanted: new Map()});
    ports.get(at).wanted.set(key, towards);
  };
  const middle = id => boxes.get(id).x + boxes.get(id).width / 2;
  for (const [i, e] of edges.entries()) {
    port(e.source, e.leaves, 'out', middle(e.target));
    port(e.target, e.arrives, i, e.exitGap === e.entryGap ? middle(e.source) : 0);
  }
  const used = grid.map(() => []).concat([[]]);
  for (const {box, side, wanted} of ports.values()) {
    const gap = used[side === 'top' ? box.row : box.row + 1];
    const order = [...wanted].sort((a, b) => a[1] - b[1]);
    order.forEach(([key], i) => {
      let x = box.x + box.width * (i + 1) / (order.length + 1);
      // Not on the line of a box in the other row.
      for (let n = 0; n < 20 && gap.some(other => Math.abs(other - x) < 6); n++) x += 6;
      gap.push(x);
      wanted.set(key, round(x));
    });
  }

  // The gaps: a caption, the protocols of lines arriving from below, the lanes, the protocols of lines arriving from above.
  const lanes = used.map((_, g) => sources.filter(s => edges.some(e => e.source === s && (e.exitGap === g || e.entryGap === g))));
  let top = 0;
  const laneTop = [];
  for (let g = 0; g <= grid.length; g++) {
    const caption = captions.find(c => c.row === g);
    const under = edges.some(e => e.entryGap === g && e.arrives === 'bottom');
    const over = edges.some(e => e.entryGap === g && e.arrives === 'top');
    const above = (caption ? CAPTION : 0) + (under ? 30 : g && lanes[g].length ? 12 : 0);
    if (caption) Object.assign(caption, {x: left, y: top + 12});
    laneTop[g] = top + above;
    const wide = lanes[g].length ? (lanes[g].length - 1) * LANE + (over ? 30 : 12) : 0;
    top += Math.max(above + wide, g && g < grid.length ? 24 : 0);
    if (g === grid.length) break;
    for (const box of grid[g].boxes) box.y = top;
    top += grid[g].height;
  }

  const lines = edges.map((e, i) => {
    const source = boxes.get(e.source), target = boxes.get(e.target);
    const from = ports.get(`${e.source} ${e.leaves}`).wanted.get('out');
    const to = ports.get(`${e.target} ${e.arrives}`).wanted.get(i);
    const lane = g => laneTop[g] + lanes[g].indexOf(e.source) * LANE;
    const edge = (box, side) => side === 'top' ? box.y : box.y + box.height;
    const trunk = 8 + trunks.indexOf(e.source) * LANE;
    const way = [[from, edge(source, e.leaves)], [from, lane(e.exitGap)],
      ...e.exitGap === e.entryGap ? [] : [[trunk, lane(e.exitGap)], [trunk, lane(e.entryGap)]],
      [to, lane(e.entryGap)], [to, edge(target, e.arrives)]];
    const text = e.relationship.protocol;
    const width = typeof text === 'string' && text ? Math.ceil(textWidth(text, 9.5)) + 8 : 0;
    return {relationship: e.relationship, points: way.map(([x, y]) => ({x: round(x), y: round(y)})),
      ...(width && {label: {text, x: round(to - width / 2), width, height: 12,
        y: round(e.arrives === 'top' ? target.y - 24 : target.y + target.height + 11)}})};
  });

  const placed = [...boxes.values()].map(({row, ...box}) => ({...box, x: round(box.x), y: round(box.y)}));
  return {width: Math.ceil(left + across), height: Math.ceil(top), boxes: placed, lines,
    captions: captions.map(({text, x, y}) => ({text, x: round(x), y: round(y)}))};
}
