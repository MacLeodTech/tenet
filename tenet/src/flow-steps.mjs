/**
 * A journey read down the page: its parts stand across the top, grouped by zone, with a line down the page where a
 * firewall stands, and each step is an arrow of its own with its words above it.
 */
import {boxSvg, circle, contents, LOOKS, text} from './context-draw.mjs';
import {STATUSES} from './context.mjs';
import {boxesOf, marksOf, SIGNS} from './flow-context.mjs';
import {textWidth, wrap} from './shapes.mjs';
import {zonesOf} from './zones.mjs';

const BOX = 210, GAP = 32, TRACK = 14, MARGIN = 24, WORDS = 300;
const INK = '#1C1C1C', GREY = '#555555', LINE = '#6B7280', RED = '#C0392B', AMBER = '#8A6D00', WALL = '#374151';
const LOOK = {failed: {colour: RED, width: 2.4, dash: ''}, 'to validate': {colour: AMBER, width: 1.8, dash: '4 3'}};
const PLAIN = {colour: LINE, width: 1.6, dash: ''};
const round = n => Math.round(n * 10) / 10;
const lines = (value, size, width) => wrap(value, size, width, Infinity);
const wide = (rows, size) => Math.max(0, ...rows.map(row => textWidth(row, size)));
/** Text that a dashed line or a firewall may pass behind. */
const HALO = 'stroke="#FFFFFF" stroke-width="4" paint-order="stroke"';

/** The groups of the columns: by environment and zone, in the order the design declares them, outside first. */
function groupsOf(arch, boxes) {
  const model = zonesOf(arch);
  if (!model) return [{name: null, boxes}];
  const zones = model.zones.map(z => z.id);
  const environments = model.environments.map(e => e.id);
  const groups = new Map();
  const at = box => model.places[box.id] ?? {zone: null, environment: null};
  // People first and third parties last, whichever environments stand between them.
  const order = box => at(box).zone === 'internet' ? -1 : at(box).zone === 'external' ? Infinity
    : environments.indexOf(at(box).environment) * zones.length + zones.indexOf(at(box).zone);
  const several = new Set(boxes.map(b => at(b).environment).filter(e => e !== null)).size > 1;
  for (const box of [...boxes].sort((a, b) => order(a) - order(b))) {
    const {zone, environment} = at(box);
    const zoneName = model.zones.find(z => z.id === zone)?.name ?? zone;
    const env = model.environments.find(e => e.id === environment)?.name;
    const key = JSON.stringify([environment, zone]);
    if (!groups.has(key)) groups.set(key, {name: several && env ? `${env} · ${zoneName}` : zoneName, boxes: []});
    groups.get(key).boxes.push(box);
  }
  return [...groups.values()];
}

/**
 * Where each firewall's line stands, as the number of the column it comes before. A step passing it has columns on
 * both sides; the lines are as few as can be, and each is where the fewest arrows cross it without passing it.
 */
function placeWalls(arrows, edges, side) {
  const spans = arrows.map(a => ({low: Math.min(a.a, a.b), high: Math.max(a.a, a.b), names: a.step.firewalls}));
  const walls = [];
  for (const name of new Set(spans.flatMap(s => s.names))) {
    let left = spans.filter(s => s.names.includes(name) && s.low !== s.high);
    while (left.length) {
      const covers = edge => left.filter(s => s.low < edge && edge <= s.high).length;
      const strays = edge => spans.filter(s => !s.names.includes(name) && s.low < edge && edge <= s.high).length;
      // Next to the outside party it guards against: further in, it would draw protected parts as exposed.
      const [edge] = edges.filter(covers).sort((p, q) => covers(q) - covers(p) || (p - q) * side(name) || strays(p) - strays(q) || q - p);
      if (edge === undefined) break;
      walls.push({name, edge});
      left = left.filter(s => !(s.low < edge && edge <= s.high));
    }
  }
  return walls.sort((a, b) => a.edge - b.edge);
}

export function flowSteps(arch, model, journey) {
  const found = boxesOf(arch, journey, model.label);
  const shown = new Set(found.map(b => b.id));
  const groups = groupsOf(arch, found);
  const boxes = groups.flatMap(g => g.boxes);
  const column = new Map(boxes.map((b, i) => [b.id, i]));
  const {failed, warnings} = marksOf(model, journey, shown);

  const drawable = s => shown.has(s.from) && shown.has(s.to);
  const arrows = journey.steps.filter(drawable).map(step => ({step, a: column.get(step.from), b: column.get(step.to)}));
  // A firewall stands between two groups, never inside one.
  const edges = groups.slice(0, -1).map((_, i) => groups.slice(0, i + 1).reduce((n, g) => n + g.boxes.length, 0));
  const sides = new Map((zonesOf(arch)?.firewalls ?? []).map(f =>
    [model.label(f.id), f.guards.includes('internet') ? 1 : f.guards.includes('external') ? -1 : 0]));
  const walls = placeWalls(arrows, edges, name => sides.get(name) ?? 0);

  // Columns, with more room where lines stand between them.
  let x = MARGIN;
  const placed = boxes.map((box, i) => {
    const here = walls.filter(w => w.edge === i);
    if (i) x += here.length ? Math.max(GAP, TRACK * (here.length + 1)) : GAP;
    here.forEach((w, n) => w.x = round(x - TRACK * (here.length - n)));
    const {rows, height} = contents({...box, failed: failed(box.id)});
    const at = {...box, failed: failed(box.id), x, width: BOX, rows, height};
    x += BOX;
    return at;
  });
  const width = Math.round(Math.max(640, x + MARGIN, ...walls.map(w => w.x + 8 + Math.min(WORDS, textWidth(w.name, 11)) + MARGIN)));

  const parts = ['<defs><marker id="flow-arrow-plain" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse">' +
    `<path d="M0 0L9 4.5L0 9z" fill="${LINE}"/></marker>${Object.entries(LOOK).map(([result, look]) =>
      `<marker id="flow-arrow-${result.replace(' ', '-')}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L9 4.5L0 9z" fill="${look.colour}"/></marker>`).join('')}</defs>`,
    '<rect width="100%" height="100%" fill="#FFFFFF"/>'];
  let y = 30;
  const put = (content, at, size, attrs, step, room = width - at - MARGIN) => {
    for (const row of lines(content, size, room)) {
      parts.push(text(at, y, row, size, attrs));
      y += step;
    }
  };
  put(journey.name, MARGIN, 19, `font-weight="bold" fill="${INK}"`, 22);
  for (const [content, colour] of warnings) put(content, MARGIN, 12, `font-weight="bold" fill="${colour}"`, 18);

  // Each firewall's name has a row of its own and starts at its line, so no other line passes through it.
  for (const wall of walls) {
    const rows = lines(wall.name, 11, Math.min(WORDS, width - wall.x - 8 - MARGIN));
    wall.top = y - 11;
    wall.label = {x: wall.x + 6, y: wall.top, width: Math.ceil(wide(rows, 11)), height: rows.length * 14};
    rows.forEach((row, i) => parts.push(text(wall.x + 6, y + i * 14, row, 11, `font-weight="bold" fill="${WALL}"`)));
    y += rows.length * 14 + 4;
  }

  const named = groups.map(g => {
    const first = placed[column.get(g.boxes[0]?.id)], last = placed[column.get(g.boxes.at(-1)?.id)];
    return first && {name: g.name, x: first.x, width: last.x + last.width - first.x};
  }).filter(g => g && g.name !== null);
  const headers = named.map(g => lines(g.name, 12, g.width - 12));
  const band = headers.length ? Math.max(...headers.map(h => h.length)) * 15 + 8 : 0;
  named.forEach((g, i) => parts.push(`<rect x="${round(g.x)}" y="${y - 6}" width="${g.width}" height="${band}" rx="6" fill="#EEF1F5"/>`,
    ...headers[i].map((row, n) => text(g.x + 6, y + 9 + n * 15, row, 12, `font-weight="bold" fill="${GREY}"`))));
  y += band ? band + 4 : 0;

  const top = y;
  const columns = placed.map(box => ({...box, y: top}));
  const under = top + Math.max(0, ...columns.map(c => c.height));
  const centre = i => round(columns[i].x + BOX / 2);

  // The steps, one block under another.
  y = under + 18;
  const drawn = [], texts = [], words = [];
  for (const step of journey.steps) {
    const arrow = arrows.find(a => a.step === step);
    const [from, to] = arrow ? [centre(arrow.a), centre(arrow.b)] : [MARGIN, MARGIN];
    const room = Math.min(width - 2 * MARGIN - 24, Math.max(WORDS, Math.abs(to - from) - 40));
    const said = arrow ? lines(step.says, 11.5, room)
      : lines(`${step.from === null ? '' : `${model.label(step.from) ?? step.from} → ${model.label(step.to) ?? step.to}: `}${step.says}`, 11.5, room);
    const detail = lines([step.protocol || 'no protocol stated', ...step.firewalls.length ? [`passes ${step.firewalls.join(', ')}`] : [],
      ...STATUSES.includes(step.status) ? [LOOKS[step.status].word.toLowerCase()] : [],
      ...step.result ? [SIGNS[step.result]] : [], ...arrow ? [] : step.why].join(' · '), 10.5, room);
    const block = Math.ceil(Math.max(wide(said, 11.5), wide(detail, 10.5))) + 24;
    const left = round(Math.max(MARGIN, Math.min(width - MARGIN - block, (from + to) / 2 - block / 2)));
    const look = LOOK[step.result] ?? PLAIN;
    const start = y;
    words.push(circle(left + 9, y + 8, step.n, step.result in LOOK ? look.colour : INK));
    for (const row of said) {
      words.push(text(left + 24, y + 12, row, 11.5, `fill="${INK}" ${HALO}`));
      y += 15;
    }
    let line = null;
    if (arrow) {
      line = y + 8;
      // A firewall drawn as two lines is still passed once.
      const dots = walls.filter(w => step.firewalls.includes(w.name) && w.x > Math.min(from, to) && w.x < Math.max(from, to))
        .filter((w, i, all) => all.findIndex(other => other.name === w.name) === i).map(w => w.x);
      // A part that calls itself gets a small loop.
      const path = arrow.a === arrow.b ? `M${from} ${line - 6}h34v12h-34` : `M${from} ${line}L${to} ${line}`;
      parts.push(`<path class="tenet-line" d="${path}" fill="none" stroke="${look.colour}" stroke-width="${look.width}"${look.dash && ` stroke-dasharray="${look.dash}"`} ` +
        `marker-end="url(#flow-arrow-${step.result in LOOK ? step.result.replace(' ', '-') : 'plain'})"/>`);
      words.push(...dots.map(at => `<circle cx="${at}" cy="${line}" r="4.5" fill="${WALL}"/>`));
      drawn.push({n: step.n, from, to, y: line, dots});
      y += 20;
    }
    for (const row of detail) {
      words.push(text(left + 24, y + 9, row, 10.5, `fill="${step.result in LOOK ? look.colour : GREY}" ${HALO}`));
      y += 14;
    }
    texts.push({x: left, y: start, width: block, height: y - start});
    y += 14;
  }
  const bottom = y;

  // Lines down the page go behind the arrows and words.
  const behind = [...columns.map((c, i) => `<line x1="${centre(i)}" y1="${round(c.y + c.height)}" x2="${centre(i)}" y2="${bottom}" stroke="#9AA4B2" stroke-dasharray="3 5"/>`),
    ...walls.map(w => `<line class="tenet-wall" x1="${w.x}" y1="${w.top}" x2="${w.x}" y2="${bottom}" stroke="${WALL}" stroke-width="3"/>`)];
  parts.splice(2, 0, ...behind);
  parts.push(...columns.map(boxSvg), ...words);
  if (walls.length) {
    y = bottom + 8;
    put('A thick line is a firewall. A dot is where a step passes it; an arrow without a dot only crosses it on the page.', MARGIN, 11, `fill="${GREY}"`, 15);
  }
  const height = Math.ceil(y + 16);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n${parts.join('\n')}\n</svg>\n`;
  return {svg, layout: {width, height, columns, groups: named, walls, arrows: drawn, texts}};
}
