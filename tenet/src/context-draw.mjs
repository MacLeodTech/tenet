/**
 * The context view as a picture. Each area has its place: people on top, outside systems that call in on the left,
 * the solution in the middle, those it calls on the right, and what supports it below. Boxes stand in a grid of
 * cells, and lines run only in the gaps between cells, so none goes through a box.
 */
import {kindOf} from './kinds.mjs';
import {escapeXml, icon, textWidth, wrap} from './shapes.mjs';
import {STATUSES} from './context.mjs';

const BOX = 210, GAP = 48, TRACK = 14, MARGIN = 24, TOP = 56, SIDE_ROWS = 6, MID = 4;
const INK = '#1C1C1C', GREY = '#555555', LINE = '#6B7280', RED = '#C0392B';
/** Told apart by dashes and by the word, so that none depends on colour. Red is for what is broken. */
export const LOOKS = {
  new: {word: 'New', colour: '#1E7B34', width: 3, dash: ''},
  retained: {word: 'Retained', colour: '#1D4ED8', width: 2, dash: ''},
  retiring: {word: 'Retiring', colour: '#B45309', width: 2.4, dash: '10 5'},
  planned: {word: 'Planned', colour: '#6D28D9', width: 2.4, dash: '2 4'},
  transitional: {word: 'Transitional', colour: '#0F766E', width: 2.4, dash: '10 4 2 4'},
  'out-of-scope': {word: 'Out of scope', colour: '#9CA3AF', width: 1.4, dash: '5 4'},
};
const PLAIN = {colour: LINE, width: 1.4, dash: ''};
/** How a line looks when what is on it is broken, or for a person to check. */
const RESULTS = {failed: {colour: RED, width: 2.4, dash: ''}, unsure: {colour: '#8A6D00', width: 1.8, dash: '4 3'}};
const round = n => Math.round(n * 10) / 10;
const sum = list => list.reduce((a, b) => a + b, 0);

export const text = (x, y, content, size = 11, attrs = `fill="${INK}"`) =>
  `<text x="${round(x)}" y="${round(y)}" font-family="sans-serif" font-size="${size}" ${attrs}>${escapeXml(content)}</text>`;
const lines = (value, size, width) => wrap(value, size, width, Infinity);
const said = inside => inside.map(([status, n]) => `${n} ${LOOKS[status].word.toLowerCase()}`).join(', ');

/** The part a box is drawn as. */
const nodeOf = box => box.node ?? {'node-type': box.type};

/** What a box says, a row at a time, and the height that takes. */
export function contents(box) {
  const rows = [
    ...lines(box.name, 13.5, BOX - 56).map(t => ({t, size: 12.5, x: 46, attrs: `font-weight="bold" fill="${INK}"`})),
    ...lines(kindOf(nodeOf(box)).word, 10.5, BOX - 56).map(t => ({t, size: 10.5, x: 46, attrs: `fill="${GREY}"`})),
    ...box.group ? lines(`in ${box.group}`, 10.5, BOX - 56).map(t => ({t, size: 10.5, x: 46, attrs: `fill="${GREY}"`})) : [],
    ...box.status ? [{t: LOOKS[box.status].word.toUpperCase(), size: 10.5, x: 46, attrs: `font-weight="bold" fill="${INK}"`}] : [],
    ...box.notes.flatMap(note => lines(note, 10.5, BOX - 28).map((t, i) => ({t: `${i ? '  ' : '• '}${t}`, size: 10.5, x: 12, attrs: `fill="${INK}"`}))),
    ...box.inside ? lines(`inside: ${said(box.inside)}`, 10.5, BOX - 28).map(t => ({t, size: 10.5, x: 12, attrs: `font-style="italic" fill="${GREY}"`})) : [],
  ];
  if (box.failed) rows.push({t: '✖ Fails a check', size: 10.5, x: 12, attrs: `font-weight="bold" fill="${RED}"`});
  return {rows, height: Math.max(60, rows.length * 15 + 18)};
}

/** The cell of each box. */
function cells(boxes) {
  const of = area => boxes.filter(b => b.area === area);
  const [people, inbound, solution, outbound, supporting] = ['people', 'inbound', 'solution', 'outbound', 'supporting'].map(of);
  const mid = Math.max(1, Math.min(MID, Math.max(people.length, supporting.length, Math.ceil(Math.sqrt(solution.length)))));
  const [left, right] = [inbound, outbound].map(list => Math.min(2, Math.ceil(list.length / SIDE_ROWS)));
  const tall = (list, across) => across ? Math.ceil(list.length / across) : 0;
  const top = tall(people, mid);
  const middle = Math.max(tall(solution, mid), tall(inbound, left), tall(outbound, right));
  const at = new Map();
  const fill = (list, across, column, row, centred) => list.forEach((b, i) => {
    const inRow = Math.min(across, list.length - Math.floor(i / across) * across);
    at.set(b.id, {column: column + i % across + (centred ? Math.floor((across - inRow) / 2) : 0), row: row + Math.floor(i / across)});
  });
  fill(people, mid, left, 0, true);
  fill(inbound, left, 0, top);
  fill(solution, mid, left, top);
  fill(outbound, right, left + mid, top);
  fill(supporting, mid, left, top + middle, true);
  return {at, columns: left + mid + right, rows: top + middle + tall(supporting, mid),
    solution: solution.length ? {column: left, row: top, columns: Math.min(mid, solution.length), rows: tall(solution, mid)} : null};
}

/** Which gaps a line uses. Neighbours in a row are joined straight across. */
function plan(a, b) {
  if (a.row === b.row && Math.abs(a.column - b.column) === 1) return {straight: true};
  const out = b.row < a.row ? 'top' : 'bottom', into = b.row > a.row ? 'top' : 'bottom';
  const first = out === 'top' ? a.row : a.row + 1, last = into === 'top' ? b.row : b.row + 1;
  return {out, into, first, last, ...first !== last && {lane: b.column < a.column ? b.column + 1 : b.column}};
}

/** How far a point is from a box. */
const away = (p, r) => Math.hypot(p.x - Math.max(r.x, Math.min(p.x, r.x + r.width)), p.y - Math.max(r.y, Math.min(p.y, r.y + r.height)));

/** Places along a line, the likeliest first: the middles of its longest pieces, then every few units of them. */
function* along(points) {
  const pieces = points.slice(1).map((p, i) => [points[i], p])
    .map(([a, b]) => ({a, b, length: Math.hypot(b.x - a.x, b.y - a.y)})).sort((p, q) => q.length - p.length);
  const at = ({a, b}, f) => ({x: round(a.x + (b.x - a.x) * f), y: round(a.y + (b.y - a.y) * f)});
  for (const f of [0.5, 0.35, 0.65, 0.2, 0.8]) for (const piece of pieces) yield at(piece, f);
  for (const piece of pieces) for (let d = 3; d < piece.length; d += 6) yield at(piece, d / piece.length);
}

/** What a line carries: its number, or those of the steps that use it, and the room that takes. */
export function labelOf(line) {
  const label = line.label ?? String(line.n);
  if (/^\d+$/.test(label)) return {label, rows: [label], width: 18, height: 18};
  const rows = wrap(label, 10, 90, Infinity);
  return {label, rows, width: Math.ceil(Math.max(...rows.map(r => textWidth(r, 10)))) + 12, height: rows.length * 13 + 5};
}

/** A place on each line for its label, on no box and no other label. */
export function placeLabels(drawn, boxes) {
  // Labels already placed, by the square of the page they are in, so that only near ones are looked at.
  const taken = new Map(), SQUARE = 20;
  const squares = (p, {width, height}) => {
    const found = [];
    for (let i = Math.floor((p.x - width / 2) / SQUARE) - 1; i <= Math.floor((p.x + width / 2) / SQUARE) + 1; i++)
      for (let j = Math.floor((p.y - height / 2) / SQUARE) - 1; j <= Math.floor((p.y + height / 2) / SQUARE) + 1; j++)
        found.push(`${i} ${j}`);
    return found;
  };
  const round9 = size => size.width === 18 && size.height === 18;
  const apart = (p, size, o) => round9(size) && round9(o.size) ? Math.hypot(o.x - p.x, o.y - p.y) >= 19
    : Math.abs(o.x - p.x) >= (size.width + o.size.width) / 2 + 1 || Math.abs(o.y - p.y) >= (size.height + o.size.height) / 2 + 1;
  const free = (p, size) => squares(p, size).every(key => (taken.get(key) ?? []).every(o => apart(p, size, o)));
  // A label of several numbers is big enough to hide which way a line goes, so it keeps off the ends too.
  const ends = drawn.flatMap(({points}) => [[points[0], points[1]], [points.at(-1), points.at(-2)]].map(([end, next]) => {
    const length = Math.hypot(next.x - end.x, next.y - end.y) || 1;
    return {x: end.x + (next.x - end.x) / length * 4.5 - 4.5, y: end.y + (next.y - end.y) / length * 4.5 - 4.5, width: 9, height: 9};
  }));
  const apartFrom = (p, {width, height}) => r => p.x + width / 2 < r.x || p.x - width / 2 > r.x + r.width || p.y + height / 2 < r.y || p.y - height / 2 > r.y + r.height;
  const clear = (p, size) => round9(size) ? boxes.every(r => away(p, r) >= 10) : boxes.every(apartFrom(p, size)) && ends.every(apartFrom(p, size));
  const find = (points, fits) => {
    for (const p of along(points)) if (fits(p)) return p;
    return null;
  };
  return drawn.map(({points, ...line}) => {
    const size = labelOf(line);
    const at = find(points, p => free(p, size) && clear(p, size)) ?? find(points, p => clear(p, size)) ?? along(points).next().value;
    for (const key of squares(at, size)) taken.set(key, [...taken.get(key) ?? [], {...at, size}]);
    return {at, ...size};
  });
}

/** Where every box and line goes. */
export function layoutContext(model) {
  const grid = cells(model.boxes);
  const content = new Map(model.boxes.map(b => [b.id, contents(b)]));
  const routes = model.lines.map(l => ({n: l.n, label: l.label, a: l.from, b: l.to, ...plan(grid.at.get(l.from), grid.at.get(l.to))}));

  // Each line has a track of its own in every gap it uses.
  const used = {rows: [], columns: []};
  const track = (list, i) => (list[i] = (list[i] ?? 0) + 1) - 1;
  for (const r of routes.filter(r => !r.straight)) {
    r.firstTrack = track(used.rows, r.first);
    if (r.lane === undefined) continue;
    r.lastTrack = track(used.rows, r.last);
    r.laneTrack = track(used.columns, r.lane);
  }
  const room = (n, count) => Array.from({length: count + 1}, (_, i) => Math.max(GAP, TRACK * ((n[i] ?? 0) + 1)));
  const across = room(used.columns, grid.columns), down = room(used.rows, grid.rows);
  // Several numbers between neighbours need room beside the arrowheads.
  model.lines.forEach((line, i) => {
    const size = labelOf(line);
    if (!routes[i].straight || size.width === 18) return;
    const gap = Math.max(grid.at.get(line.from).column, grid.at.get(line.to).column);
    across[gap] = Math.max(across[gap], size.width + 28);
  });
  // And a tall one needs height in the gap a short up-down line runs through.
  model.lines.forEach((line, i) => {
    const size = labelOf(line), {straight, first, lane} = routes[i];
    if (!straight && lane === undefined && size.height > 18) down[first] = Math.max(down[first], size.height + 30);
  });
  // A box with very many lines is wider, and its column with it, so that their ends stay apart.
  const ends = new Map();
  for (const r of routes.filter(r => !r.straight)) for (const [box, gap] of [[r.a, r.first], [r.b, r.last]]) {
    const key = `${grid.at.get(box).column} ${gap}`;
    ends.set(key, (ends.get(key) ?? 0) + 1);
  }
  const widths = Array.from({length: grid.columns}, () => BOX);
  for (const [key, n] of ends) widths[parseInt(key, 10)] = Math.max(widths[parseInt(key, 10)], (n + 2) * 6);
  const heights = Array.from({length: grid.rows}, (_, row) =>
    Math.max(60, ...model.boxes.filter(b => grid.at.get(b.id).row === row).map(b => content.get(b.id).height)));
  const x = column => MARGIN + sum(widths.slice(0, column)) + sum(across.slice(0, column + 1));
  const y = row => TOP + sum(heights.slice(0, row)) + sum(down.slice(0, row + 1));
  const gapX = (i, n) => x(i) - across[i] + across[i] * (n + 1) / ((used.columns[i] ?? 0) + 1);
  const gapY = (i, n) => y(i) - down[i] + down[i] * (n + 1) / ((used.rows[i] ?? 0) + 1);

  const boxes = model.boxes.map(b => {
    const {column, row} = grid.at.get(b.id);
    return {...b, x: x(column), y: y(row), width: widths[column], height: heights[row], rows: content.get(b.id).rows};
  });
  const byId = new Map(boxes.map(b => [b.id, b]));

  // The ends on one side of a box are spread along it, in the order of the boxes they go to.
  const sides = new Map();
  for (const r of routes.filter(r => !r.straight)) for (const [end, box, side, other] of [['start', r.a, r.out, r.b], ['end', r.b, r.into, r.a]]) {
    const key = JSON.stringify([box, side]);
    sides.set(key, [...sides.get(key) ?? [], {r, end, box: byId.get(box), other: byId.get(other).x}]);
  }
  for (const list of sides.values())
    list.sort((a, b) => a.other - b.other || a.r.n - b.r.n).forEach((p, i) => p.r[p.end] = p.box.x + p.box.width * (i + 1) / (list.length + 1));

  // The loop of a part to itself is wider than its numbers, so that both its sides show.
  routes.forEach((r, i) => {
    const {width} = labelOf(model.lines[i]);
    if (r.a !== r.b || width === 18) return;
    const middle = (r.start + r.end) / 2, half = Math.max(Math.abs(r.end - r.start), width + 24) / 2;
    [r.start, r.end] = r.start < r.end ? [middle - half, middle + half] : [middle + half, middle - half];
  });

  // A box above a gap and one below it must not put their ends on one upright line.
  const taken = new Map();
  for (const r of routes.filter(r => !r.straight)) for (const [end, box, gap] of [['start', r.a, r.first], ['end', r.b, r.last]]) {
    const {x: left, width} = byId.get(box);
    const [low, high] = [left + 6, left + width - 6];
    const near = taken.get(gap) ?? [];
    let at = r[end];
    // Well apart where there is room, apart at all in a crowded gap.
    const clear = [10, 4].find(gap => Array.from({length: width - 12}, (_, i) => low + i).some(x => near.every(o => Math.abs(o - x) >= gap))) ?? 4;
    for (let tried = 0; tried < high - low && near.some(other => Math.abs(other - at) < clear); tried++) at = at + 1 > high ? low : at + 1;
    r[end] = at;
    taken.set(gap, [...near, at]);
  }

  const drawn = routes.map(r => {
    const [a, b] = [byId.get(r.a), byId.get(r.b)];
    let points;
    if (r.straight) {
      const height = a.y + a.height / 2;
      points = a.x < b.x ? [{x: a.x + a.width, y: height}, {x: b.x, y: height}] : [{x: a.x, y: height}, {x: b.x + b.width, y: height}];
    } else {
      const edge = (box, side) => side === 'top' ? box.y : box.y + box.height;
      const first = gapY(r.first, r.firstTrack);
      const between = r.lane === undefined ? [{x: r.start, y: first}, {x: r.end, y: first}]
        : [{x: r.start, y: first}, {x: gapX(r.lane, r.laneTrack), y: first},
          {x: gapX(r.lane, r.laneTrack), y: gapY(r.last, r.lastTrack)}, {x: r.end, y: gapY(r.last, r.lastTrack)}];
      points = [{x: r.start, y: edge(a, r.out)}, ...between, {x: r.end, y: edge(b, r.into)}];
    }
    return {n: r.n, label: r.label, points: points.map(p => ({x: round(p.x), y: round(p.y)}))};
  });

  const s = grid.solution;
  const solution = s && {x: x(s.column) - 14, y: y(s.row) - 20, width: x(s.column + s.columns - 1) + widths[s.column + s.columns - 1] - x(s.column) + 28,
    height: y(s.row + s.rows - 1) + heights[s.row + s.rows - 1] - y(s.row) + 32};
  const places = placeLabels(drawn, boxes);
  return {width: Math.max(640, x(grid.columns - 1) + widths[grid.columns - 1] + across[grid.columns] + MARGIN),
    height: y(grid.rows - 1) + heights[grid.rows - 1] + down[grid.rows], boxes,
    lines: drawn.map((l, i) => ({...l, ...places[i]})), solution};
}

const stroke = look => `stroke="${look.colour}" stroke-width="${look.width}"${look.dash && ` stroke-dasharray="${look.dash}"`}`;
export const circle = (x, y, n, colour = INK) => `<circle cx="${round(x)}" cy="${round(y)}" r="9" fill="${colour}"/>` +
  text(x, y + 3.5, String(n), 10, 'text-anchor="middle" font-weight="bold" fill="#FFFFFF"');

/** The label on a line: a circle for one number, a pill for several. */
export const badge = ({at, rows, width, height}, colour) => width === 18 && height === 18 ? circle(at.x, at.y, rows[0], colour)
  : `<rect x="${round(at.x - width / 2)}" y="${round(at.y - height / 2)}" width="${width}" height="${height}" rx="9" fill="${colour}"/>` +
    rows.map((row, i) => text(at.x, at.y - height / 2 + 12.5 + i * 13, row, 10, 'text-anchor="middle" font-weight="bold" fill="#FFFFFF"')).join('');

export function boxSvg(box) {
  const look = box.status ? LOOKS[box.status] : PLAIN;
  const node = nodeOf(box);
  const fill = box.status === 'out-of-scope' ? '#F3F4F6' : '#FFFFFF';
  return `<g class="tenet-box" data-id="${escapeXml(box.id)}"><title>${escapeXml(box.name)}</title>` +
    `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="8" fill="${fill}" ${stroke(look)}/>` +
    icon(node, kindOf(node).kind, box.x + 12, box.y + 10, GREY) +
    box.rows.map((row, i) => text(box.x + row.x, box.y + 20 + i * 15, row.t, row.size, row.attrs)).join('') +
    (box.failed ? `<rect class="tenet-fail" x="${box.x - 4}" y="${box.y - 4}" width="${box.width + 8}" height="${box.height + 8}" rx="11" fill="none" stroke="${RED}" stroke-width="3"/>` : '') +
    '</g>';
}

const marker = (name, colour) => `<marker id="context-arrow-${name}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" ` +
  `orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 0L9 4.5L0 9z" fill="${colour}"/></marker>`;

const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/** What the page must not hide, one sentence each. */
function warnings(model, {checked, repo, zones}) {
  return [
    ...model.errors ? [[`✖ ${plural(model.errors, 'error')} in the design${zones ? `; see ${zones}` : ''}`, RED]] : [],
    ...model.unverified ? [[`? ${model.unverified} to validate${zones && !model.errors ? `; see ${zones}` : ''}`, '#8A6D00']] : [],
    ...(model.walls ?? []).map(([status, n]) => [`${plural(n, 'firewall')} ${LOOKS[status].word.toLowerCase()}, not drawn here`, INK]),
    ...(model.inner ?? []).map(([status, n]) =>
      [`${plural(n, 'connection')} ${LOOKS[status].word.toLowerCase()} inside a box, not drawn here`, INK]),
    ...checked ? [] : [['Design not checked', '#8A6D00']],
    ...repo === false ? [['The repository was not checked', GREY]] : [],
  ];
}

export function drawContext(model, options) {
  const layout = layoutContext(model);
  const names = new Map(model.boxes.map(b => [b.id, b.name]));
  const looks = model.lines.map(l => l.result ? RESULTS[l.result] : l.status ? LOOKS[l.status] : PLAIN);
  const results = Object.keys(RESULTS).filter(result => model.lines.some(l => l.result === result));
  const tint = i => model.lines[i].result ? RESULTS[model.lines[i].result].colour : INK;
  const width = layout.width;
  const parts = [`<defs>${marker('plain', LINE)}${STATUSES.map(s => marker(s, LOOKS[s].colour)).join('')}${
    results.map(r => marker(r, RESULTS[r].colour)).join('')}</defs>`,
    '<rect width="100%" height="100%" fill="#FFFFFF"/>'];

  const banner = model.banner ? lines(model.banner, 13, Math.min(360, width / 2)) : [];
  const title = lines(model.title, 21, width - 2 * MARGIN - (banner.length ? Math.min(360, width / 2) + 24 : 0));
  // A long title or banner pushes everything else down.
  const head = Math.max(0, title.length * 22 + 16, banner.length * 17 + 22) - TOP;
  const shift = Math.max(0, head);
  title.forEach((t, i) => parts.push(text(MARGIN, 30 + i * 22, t, 19, `font-weight="bold" fill="${INK}"`)));
  if (banner.length) {
    const wide = Math.max(...banner.map(t => textWidth(t, 13))) + 24, left = width - MARGIN - wide;
    parts.push(`<rect x="${round(left)}" y="10" width="${round(wide)}" height="${banner.length * 17 + 12}" rx="6" fill="#FFF7E0" stroke="#8A6D00"/>`,
      ...banner.map((t, i) => text(left + 12, 27 + i * 17, t, 13, `font-weight="bold" fill="${INK}"`)));
  }

  const picture = [];
  const s = layout.solution;
  if (s) picture.push(`<rect x="${s.x}" y="${s.y}" width="${s.width}" height="${s.height}" rx="12" fill="#F7F8FA" stroke="#9AA4B2"/>`,
    text(s.x + 10, s.y + 14, 'Solution', 11, `font-weight="bold" fill="${GREY}"`));
  layout.lines.forEach((l, i) => {
    const {heads} = model.lines[i], name = model.lines[i].result ?? model.lines[i].status ?? 'plain';
    picture.push(`<path class="tenet-line" d="M${l.points.map(p => `${p.x} ${p.y}`).join('L')}" fill="none" ${stroke(looks[i])}` +
      `${heads.to ? ` marker-end="url(#context-arrow-${name})"` : ''}${heads.from ? ` marker-start="url(#context-arrow-${name})"` : ''}/>`);
  });
  picture.push(...layout.boxes.map(boxSvg), ...layout.lines.map((l, i) => badge(l, tint(i))));
  parts.push(`<g transform="translate(0 ${shift})">${picture.join('')}</g>`);

  let y = layout.height + shift + 8;
  const put = (content, x, size, attrs, step = 16) => {
    for (const t of lines(content, size, width - x - MARGIN)) {
      parts.push(text(x, y, t, size, attrs));
      y += step;
    }
  };
  for (const [content, colour] of model.warnings ?? warnings(model, options)) put(content, MARGIN, 12, `font-weight="bold" fill="${colour}"`, 18);
  const key = model.key ?? model.lines.map(l => ({n: l.n, rows: l.entries.map(e =>
    ({text: `${names.get(e.from)} → ${names.get(e.to)}: ${e.says}${e.status ? ` (${LOOKS[e.status].word.toLowerCase()})` : ''}`}))}));
  if (key.length) y += 8;
  for (const item of key) {
    parts.push(circle(MARGIN + 9, y - 4, item.n, item.colour));
    for (const row of item.rows) put(row.text, MARGIN + 26, 11.5, `fill="${row.colour ?? INK}"`);
    y += 4;
  }

  const shown = new Set([...model.boxes.flatMap(b => [b.status, ...(b.inside ?? []).map(([status]) => status)]),
    ...model.lines.flatMap(l => [l.status, ...l.entries.map(e => e.status)]), ...(model.inner ?? []).map(([status]) => status)]);
  let x = MARGIN;
  const legend = [];
  y += 14;
  for (const status of STATUSES.filter(s => shown.has(s))) {
    const look = LOOKS[status], taken = 44 + textWidth(look.word, 11) + 20;
    if (x + taken > width - MARGIN) [x, y] = [MARGIN, y + 22];
    legend.push(`<rect x="${round(x)}" y="${y - 11}" width="34" height="14" rx="3" fill="none" ${stroke(look)}/>`, text(x + 42, y, look.word, 11));
    x += taken;
  }
  if (legend.length) parts.push(`<g class="tenet-legend">${legend.join('')}</g>`);
  const height = Math.ceil(y + 20);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n${parts.join('\n')}\n</svg>\n`;
}
