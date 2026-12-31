/** The grid of a zoned design as SVG, and the grid files a design gets. */
import {badge, circle, drawContext, labelOf as numbersOf, placeLabels} from './context-draw.mjs';
import {contextModel, STATUSES} from './context.mjs';
import {flowContext, keyOf, marksOf, ranges, worst} from './flow-context.mjs';
import {flowSteps} from './flow-steps.mjs';
import {flowModel, flowsMarkdown} from './flow-model.mjs';
import {stylesOf} from './flows.mjs';
import {markdown} from './text.mjs';
import {existsSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {crossingRows, findingsOf, writeCrossings} from './crossings.mjs';
import {controlIds, svgText, withBanner, wrap} from './diagram.mjs';
import {outputsFor} from './pipeline.mjs';
import {layoutGrid} from './route.mjs';
import {box, escapeXml, sizeOf, textWidth} from './shapes.mjs';
import {isLink, writeOwn} from './write.mjs';
import {hopsOf, zonesOf} from './zones.mjs';

const MARGIN = 20;
const INK = '#111111', GREY = '#555555';
/** How a connection looks by its result: the dashes and the sign tell them apart without the colour. */
const STYLE = {
  failed: {colour: '#C0392B', width: 2.4, dash: '', sign: '✖ '},
  'to validate': {colour: '#8A6D00', width: 1.8, dash: '4 3', sign: '? '},
  waived: {colour: '#6B7280', width: 1.6, dash: '9 3', sign: 'waived: '},
  added: {colour: '#1E7D32', width: 2.4, dash: '', sign: '+ '},
  removed: {colour: '#C0392B', width: 2.4, dash: '7 4', sign: '− '},
  changed: {colour: '#1F5FBF', width: 2.4, dash: '', sign: '~ '},
  plain: {colour: '#6B7280', width: 1.4, dash: '', sign: ''},
};
const RANK = {failed: 3, 'to validate': 2, waived: 1};
const OWN_WALL = 'A firewall of one environment is solid there and dashed beyond, where connections from outside pass it.';
/** What differs from the approved design. "moved" is for parts and firewalls. */
const MARKS = {added: {colour: '#1E7D32', sign: '+'}, removed: {colour: '#C0392B', sign: '−'},
  moved: {colour: '#1F5FBF', sign: '→'}, changed: {colour: '#1F5FBF', sign: '~'}};
const styleOf = result => STYLE[result] ?? STYLE.plain;
const worse = (a, b) => (RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a;

/** Each connection of the design, hop by hop, with its result. */
function connectionsOf(arch, findings, ran) {
  const crossed = new Map();
  const keyOf = (id, ends) => [id, ...ends].join(' ');
  for (const row of crossingRows(arch, findings, ran)) crossed.set(keyOf(row.id, row.ends), row.result);
  return (arch.relationships ?? []).flatMap(r => hopsOf(r).map(hop => {
    const id = r['unique-id'];
    const here = findingsOf(r, hop, findings);
    const own = here.some(f => f.severity === 'error') ? 'failed'
      : here.some(f => f.unverified) ? 'to validate'
        : here.some(f => f.message.includes('(waived by ')) ? 'waived' : 'met';
    return {id, from: hop.from.id, to: hop.to.id, firewalls: hop.firewalls, protocol: typeof r.protocol === 'string' ? r.protocol : '',
      result: worse(crossed.get(keyOf(id, [hop.from.id, hop.to.id])) ?? 'met', own)};
  }));
}

/** Arrowheads. Those that mark a change are defined only in a picture of changes. */
const arrows = changes => `<defs>${Object.entries(STYLE).filter(([name]) => changes || !(name in MARKS)).map(([name, {colour}]) =>
  `<marker id="grid-${name.replace(' ', '-')}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse">` +
  `<path d="M0 0L9 4.5L0 9z" fill="${colour}"/></marker>`).join('')}</defs>`;

/** Where a line goes through the bar of a firewall it passes. Crossing any other bar is only the page. */
function passes(points, bars, firewalls) {
  const between = (v, a, b) => v > Math.min(a, b) && v < Math.max(a, b);
  const found = bars.filter(b => firewalls.includes(b.id)).flatMap(b => {
    const reach = b.reach ?? b;
    for (const [k, to] of points.slice(1).entries()) {
      const from = points[k];
      const middle = b.vertical ? b.x + b.width / 2 : b.y + b.height / 2;
      if (!b.vertical && from.x === to.x && between(middle, from.y, to.y) && between(from.x, reach.x, reach.x + reach.width))
        return [{id: b.id, x: from.x, y: middle}];
      if (b.vertical && from.y === to.y && between(middle, from.x, to.x) && between(from.y, b.y, b.y + b.height))
        return [{id: b.id, x: middle, y: from.y}];
    }
    return [];
  });
  return [...new Map(found.map(d => [d.id, d])).values()];
}

/** The protocol stands beside the arrowhead; arrows that end near each other take turns at two heights. */
function labelOf(points, text, colour, turn) {
  const [before, end] = points.slice(-2);
  const [x, y, anchor] = points.length === 2 ? [(before.x + end.x) / 2, end.y - 4, 'middle']
    : [end.x + 4, end.y + (end.y > before.y ? -5 - 11 * (turn % 2) : 12 + 11 * (turn % 2)), 'start'];
  return svgText(x, y, text, `text-anchor="${anchor}" fill="${colour}" stroke="#fff" stroke-width="3" paint-order="stroke"`, 9.5);
}

const HOP = 5;

/** A line's path, with a small hop wherever its level run crosses another line's upright one. */
function pathOf(points, uprights) {
  let d = `M${points[0].x} ${points[0].y}`;
  for (const [k, to] of points.slice(1).entries()) {
    const from = points[k];
    if (from.y === to.y) {
      const way = to.x > from.x ? 1 : -1;
      const [low, high] = [Math.min(from.x, to.x) + HOP, Math.max(from.x, to.x) - HOP];
      const crossed = uprights.filter(u => u.x > low && u.x < high && from.y > u.low && from.y < u.high)
        .map(u => u.x).sort((a, b) => way * (a - b));
      let last = null;
      for (const x of crossed) {
        if (last !== null && Math.abs(x - last) < 2 * HOP) continue;
        d += ` L${x - way * HOP} ${from.y} a${HOP} ${HOP} 0 0 ${way > 0 ? 1 : 0} ${way * 2 * HOP} 0`;
        last = x;
      }
    }
    d += ` L${to.x} ${to.y}`;
  }
  return d;
}

function drawLines(lines, connections, bars, names) {
  const turns = new Map();
  const uprights = lines.map(line => line.points.slice(1).flatMap((to, k) => {
    const from = line.points[k];
    return from.x === to.x ? [{x: from.x, low: Math.min(from.y, to.y), high: Math.max(from.y, to.y)}] : [];
  }));
  return lines.map((line, i) => {
    const {protocol, result, from, to, firewalls} = connections[i];
    const style = styleOf(result);
    const dots = passes(line.points, bars, firewalls ?? []).map(d =>
      `<circle class="tenet-pass" data-for="${escapeXml(d.id)}" cx="${d.x}" cy="${d.y}" r="4" fill="${style.colour}" stroke="#fff" stroke-width="1.5"/>`).join('');
    const turn = turns.get(to) ?? 0;
    turns.set(to, turn + 1);
    const name = result in STYLE ? result.replace(' ', '-') : 'plain';
    const words = `${style.sign}${protocol}`.trim();
    const d = pathOf(line.points, uprights.filter((_, k) => k !== i).flat());
    const title = `${names.get(from) ?? from} → ${names.get(to) ?? to}${protocol && ` (${protocol})`}`;
    const mark = result in MARKS ? ` data-mark="${result}"` : '';
    return `<g class="tenet-line" data-for="${escapeXml(line.id)}"${mark} data-result="${escapeXml(result)}"><title>${escapeXml(title)}</title>` +
      `<path d="${d}" fill="none" stroke="transparent" stroke-width="9"/>` +
      `<path class="tenet-run" d="${d}" fill="none" stroke="${style.colour}" ` +
      `stroke-width="${style.width}"${style.dash && ` stroke-dasharray="${style.dash}"`} marker-end="url(#grid-${name})"${connections[i].back ? ` marker-start="url(#grid-${name})"` : ''}/>` +
      `${dots}${words ? labelOf(line.points, words, style.colour, turn) : ''}</g>`;
  });
}

const reach = b => b.reach && b.reach.width > b.width
  ? `<line class="tenet-reach" data-for="${escapeXml(b.id)}" x1="${b.reach.x}" x2="${b.reach.x + b.reach.width}" ` +
    `y1="${b.y + b.height / 2}" y2="${b.y + b.height / 2}" stroke="#B4453B" stroke-dasharray="3 4"/>` : '';

const bar = (b, label, mark) => {
  const name = mark ? `${MARKS[mark].sign} ${label} ${mark}` : label;
  const edge = mark ? `stroke="${MARKS[mark].colour}" stroke-width="2.4"${mark === 'removed' ? ' stroke-dasharray="7 4"' : ''}` : 'stroke="#B4453B"';
  return `<g class="tenet-bar" data-for="${escapeXml(b.id)}"${mark ? ` data-mark="${mark}"` : ''}>` +
  `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="3" fill="#FDE8E8" ${edge}/>` +
  (b.vertical ? svgText(0, 0, name, `transform="translate(${b.x + 11} ${b.y + 8}) rotate(90)" fill="#8A2F27" font-weight="bold"`, 10)
    : svgText(b.x + b.width - 8, b.y + 11, name, 'text-anchor="end" fill="#8A2F27" font-weight="bold"', 10)) + '</g>';
};

/** A part that differs from the approved design: an outline and the word for it. */
const flag = (at, {mark, word}) => `<g class="tenet-mark" data-for="${escapeXml(at.id)}" data-mark="${mark}">` +
  `<rect x="${at.x - 3}" y="${at.y - 3}" width="${at.width + 6}" height="${at.height + 6}" rx="9" fill="none" stroke="${MARKS[mark].colour}" ` +
  `stroke-width="3"${mark === 'removed' ? ' stroke-dasharray="7 4"' : ''}/>` +
  svgText(at.x, at.y - 6, `${MARKS[mark].sign} ${word}`, `font-weight="bold" fill="${MARKS[mark].colour}" stroke="#fff" stroke-width="3" paint-order="stroke"`, 10.5) + '</g>';

/** One grid: the parts and connections given, placed by the model. */
function picture({model, parts, connections, names, title, subtitle, findings, ran, holds = new Map(), marks, walls = new Map(), legend, journey}) {
  const size = node => sizeOf(node, controlIds(node));
  const placed = layoutGrid(model, parts, connections, size, journey?.gap, journey?.rise);
  const byId = new Map(parts.map(n => [n['unique-id'], n]));
  const failing = journey ? new Set(parts.map(n => n['unique-id']).filter(journey.failed))
    : new Set(findings.filter(f => f.severity === 'error').map(f => holds.get(f.element) ?? f.element));

  const frames = [
    ...placed.columns.map(c => {
      const production = model.environments.find(e => e.id === c.id)?.production;
      return `<rect x="${c.x}" y="0" width="${c.width}" height="${placed.height}" rx="10" fill="${production ? '#EEF2FF' : '#F7F8FA'}" stroke="#D1D5DB"/>` +
        svgText(c.x + c.width / 2, 20, c.name, `text-anchor="middle" font-weight="bold" fill="${INK}"`, 14);
    }),
    ...placed.rows.map(r => svgText(0, r.y + r.height / 2, r.name, `font-weight="bold" fill="${INK}"`, 12) +
      (r.cloud ? svgText(0, r.y + r.height / 2 + 14, r.cloud, `fill="${GREY}"`, 10.5) : '')),
  ];
  const boxes = placed.boxes.map(at => box(byId.get(at.id), controlIds(byId.get(at.id)), {...at, failed: failing.has(at.id)}) +
    (marks?.has(at.id) ? flag(at, marks.get(at.id)) : '') +
    (failing.has(at.id) ? `<rect class="tenet-fail" data-for="${escapeXml(at.id)}" x="${at.x - 3}" y="${at.y - 3}" width="${at.width + 6}" height="${at.height + 6}" rx="9" fill="none" stroke="#C0392B" stroke-width="3"/>` : ''));
  const bars = placed.bars.map(b => bar(b, names.get(b.id) ?? b.id, walls.get(b.id)));

  const rows = legend ? [...legend] : [['Red ✖ breaks a rule. Amber dashed ? is for a person to validate. A firewall\'s own rules are not read.', GREY],
    ['A dot is where a connection passes a firewall. A line without one only crosses that firewall on the page.', GREY],
    [OWN_WALL, GREY]];
  // A journey says what is wrong above and in its key, not as a list of the design's findings.
  for (const f of journey ? [] : findings)
    rows.push([[f.severity === 'error' ? '✖' : '⚠', f.element && `${f.element}:`, f.control, f.message].filter(Boolean).join(' '),
      f.severity === 'error' ? '#C0392B' : '#8A6D00']);
  if (!ran && !journey) rows.push(['Design not checked', '#8A6D00']);
  const wrapped = rows.flatMap(([row, colour]) => wrap(row).map(part => [part, colour]));

  const top = 62;
  const width = Math.ceil(Math.max(placed.width + 2 * MARGIN, textWidth(title, 21) + 2 * MARGIN, journey ? 640 : 0,
    ...wrapped.map(([part]) => textWidth(part, 11) + 2 * MARGIN)));
  const bottom = top + placed.height + 20;
  const under = journey?.under(placed, width, bottom + wrapped.length * 16 + 12);
  const height = under?.height ?? bottom + wrapped.length * 16 + 12;
  // A line a reply also uses has a head at each end.
  const heads = journey ? arrows(false).replaceAll('orient="auto"', 'orient="auto-start-reverse"') : arrows(marks !== undefined);
  return [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    heads, '<style>.tenet-line:hover .tenet-run{stroke-width:4}.tenet-line:hover text{font-weight:bold}</style>', '<rect width="100%" height="100%" fill="#fff"/>',
    svgText(MARGIN, 30, title, `class="tenet-title" font-weight="bold" fill="${INK}"`, 19),
    svgText(MARGIN, 48, subtitle, `class="tenet-subtitle" fill="${GREY}"`, 12),
    `<g transform="translate(${MARGIN} ${top})">`, ...frames, ...placed.bars.map(reach), ...bars, ...drawLines(placed.lines, connections, placed.bars, names), ...boxes,
    ...under?.badges ?? [], '</g>',
    ...wrapped.map(([part, colour], i) => svgText(MARGIN, bottom + 12 + i * 16, part, `fill="${colour}"`)),
    ...under?.text ?? [],
    '</svg>'].join('\n');
}

/** The design as parts and connections, and the block each part came from. */
function whole(arch, findings, {blocks = new Map(), ran = true}) {
  const model = zonesOf(arch);
  const parts = arch.nodes.filter(n => model.places[n['unique-id']]);
  const names = new Map(arch.nodes.map(n => [n['unique-id'], String(n.name)]));
  const short = n => {
    const id = n['unique-id'];
    return blocks.has(id) && n.name === id ? id.slice(id.lastIndexOf('.') + 1) : String(n.name);
  };
  const reads = n => `${model.places[n['unique-id']].environment} ${short(n)}`;
  const count = new Map();
  for (const n of parts) count.set(reads(n), (count.get(reads(n)) ?? 0) + 1);
  const labelled = parts.map(n => count.get(reads(n)) === 1 ? {...n, name: short(n)} : n);
  const used = [...new Set(parts.map(n => blocks.get(n['unique-id'])).filter(Boolean))];
  return {model, parts: labelled, names, used, blocks, connections: connectionsOf(arch, findings, ran), findings, ran,
    title: String(arch.title ?? 'Design')};
}

export function drawGrid(arch, findings, options = {}) {
  return picture({...whole(arch, findings, options), subtitle: options.subtitle ?? 'Environments and zones'});
}

/** A journey on the zone grid: its own parts, one line for each pair a step joins, numbered, and the steps said below. */
export function flowZones(arch, model, journey) {
  const all = whole(arch, [], {ran: model.ran});
  const named = new Set(journey.steps.flatMap(s => [s.from, s.to]));
  const status = new Map(arch.nodes.map(n => [n['unique-id'], n.status]));
  const parts = all.parts.filter(n => named.has(n['unique-id'])).map(n => STATUSES.includes(status.get(n['unique-id']))
    ? {...n, name: `${n.name} (${status.get(n['unique-id']).replaceAll('-', ' ')})`} : n);
  const shown = new Set(parts.map(n => n['unique-id']));
  const relationships = new Map((arch.relationships ?? []).map(r => [r['unique-id'], r]));

  const pairs = new Map();
  for (const step of journey.steps.filter(s => shown.has(s.from) && shown.has(s.to) && s.from !== s.to)) {
    const pair = JSON.stringify([step.from, step.to].sort());
    const line = pairs.get(pair) ?? {id: step.id, from: step.from, to: step.to, steps: [], firewalls: new Set(), back: false};
    pairs.set(pair, line);
    line.back ||= step.from !== line.from;
    line.steps.push(step);
    for (const hop of hopsOf(relationships.get(step.id) ?? {}))
      if (shown.has(hop.from.id) && JSON.stringify([hop.from.id, hop.to.id].sort()) === pair) for (const wall of hop.firewalls) line.firewalls.add(wall);
  }
  const connections = [...pairs.values()].map(line => ({...line, firewalls: [...line.firewalls], protocol: '',
    result: {failed: 'failed', unsure: 'to validate'}[worst(line.steps)] ?? 'plain'}));

  const {failed, warnings} = marksOf(model, journey, shown);
  const own = journey.steps.filter(s => shown.has(s.from) && s.from === s.to).length;
  if (own) warnings.splice(-1, 0, [`? ${own} step${own > 1 ? 's' : ''} from a part to itself ${own > 1 ? 'have' : 'has'} no number on the grid`, '#8A6D00']);
  // Parts side by side stand far enough apart for the numbers between them and their arrowheads.
  const sizes = connections.map(c => numbersOf({label: ranges(c.steps.map(s => s.n))}));
  const widest = Math.max(0, ...sizes.map(s => s.width)), tallest = Math.max(0, ...sizes.map(s => s.height));
  let layout;
  const under = (placed, width, from) => {
    const dots = placed.lines.flatMap((line, i) => passes(line.points, placed.bars, connections[i].firewalls))
      .map(d => ({x: d.x - 4, y: d.y - 4, width: 8, height: 8}));
    const badges = placeLabels(placed.lines.map((line, i) => ({points: line.points, label: ranges(connections[i].steps.map(s => s.n))})),
      [...placed.boxes, ...placed.bars, ...dots]).map((place, i) => ({...place, label: ranges(connections[i].steps.map(s => s.n))}));
    layout = {boxes: placed.boxes, bars: placed.bars, lines: placed.lines, badges};
    const text = [];
    let y = from + 4;
    const put = (content, x, attrs, size) => {
      for (const row of wrap(content, size, width - x - MARGIN, Infinity)) {
        text.push(svgText(x, y, row, attrs, size));
        y += 16;
      }
    };
    for (const [content, colour] of warnings) put(content, MARGIN, `font-weight="bold" fill="${colour}"`, 12);
    y += 8;
    for (const item of keyOf(model, journey)) {
      text.push(circle(MARGIN + 9, y - 4, item.n, item.colour));
      for (const row of item.rows) put(row.text, MARGIN + 26, `fill="${row.colour ?? INK}"`, 11.5);
      y += 4;
    }
    return {height: Math.ceil(y + 12), text,
      badges: badges.map((b, i) => badge(b, connections[i].result !== 'plain' ? styleOf(connections[i].result).colour : INK))};
  };
  const svg = picture({...all, parts, connections, title: journey.name, subtitle: 'Environments and zones: this journey', findings: [],
    legend: [['A dot is where a step passes a firewall. A line without one only crosses that firewall on the page.', GREY],
      ...all.model.firewalls.some(f => f.environment) ? [[OWN_WALL, GREY]] : []],
    journey: {failed, under, gap: widest > 18 ? Math.max(48, widest + 28) : undefined, rise: tallest > 18 ? tallest + 8 : undefined}});
  return {svg: `${svg}\n`, layout};
}

/** One block's parts, what they connect to, and every firewall. */
function ofBlock(all, block) {
  const own = new Set(all.parts.map(n => n['unique-id']).filter(id => all.blocks.get(id) === block));
  const direct = all.connections.filter(c => own.has(c.from) || own.has(c.to));
  const path = new Set(direct);
  // Upstream stays upstream and downstream downstream, so a shared part does not pull in the whole design.
  for (const [near, far] of [['to', 'from'], ['from', 'to']]) {
    const queue = direct.filter(c => own.has(c[near])).map(c => c[far]);
    const seen = new Set();
    while (queue.length) {
      const id = queue.pop();
      if (seen.has(id) || all.blocks.has(id)) continue;
      seen.add(id);
      for (const c of all.connections) if (c[near] === id) {
        path.add(c);
        queue.push(c[far]);
      }
    }
  }
  const connections = all.connections.filter(c => path.has(c));
  const shown = new Set([...own, ...connections.flatMap(c => [c.from, c.to])]);
  const about = new Set([...shown, ...connections.map(c => c.id)]);
  return {...all, parts: all.parts.filter(n => shown.has(n['unique-id'])), connections,
    findings: all.findings.filter(f => !f.element || about.has(f.element)), subtitle: `Environments and zones: ${block}`};
}

/** Each block as one box for each environment and zone it is in. */
function summary(all) {
  const places = {...all.model.places}, merged = new Map(), stands = new Map();
  for (const node of all.parts) {
    const id = node['unique-id'], block = all.blocks.get(id);
    if (!block) continue;
    const {zone, environment} = places[id];
    // A use is named for its block's title unless the design names it.
    const use = id.slice(0, id.lastIndexOf('.'));
    const as = `summary ${use} ${zone} ${environment}`;
    stands.set(id, as);
    places[as] = places[id];
    if (!merged.has(as)) merged.set(as, {'unique-id': as, 'node-type': 'system', name: all.names.get(use) ?? block});
  }
  const links = new Map();
  for (const c of all.connections) {
    const from = stands.get(c.from) ?? c.from, to = stands.get(c.to) ?? c.to;
    if (from === to) continue;
    const key = `${from} ${to}`;
    const held = links.get(key);
    const mixed = (a, b) => a === b ? a : a in MARKS || b in MARKS ? 'changed' : worse(a, b);
    links.set(key, held ? {...held, result: mixed(held.result, c.result), protocol: held.protocol === c.protocol ? c.protocol : '',
      firewalls: held.firewalls.filter(f => c.firewalls.includes(f))}
      : {...c, from, to});
  }
  return {...all, holds: stands, model: {...all.model, places}, parts: [...all.parts.filter(n => !stands.has(n['unique-id'])), ...merged.values()],
    connections: [...links.values()], subtitle: 'Environments and zones: every app'};
}

const stemOf = file => basename(outputsFor(file).svg, '.svg');
const GRID = {output: 'zonesSvg', infix: '.zones', tag: 'tenet-grid'};
const CHANGES = {output: 'changesSvg', infix: '.changes.zones', tag: 'tenet-changes-grid'};
const CONTEXT = {output: 'contextSvg', infix: '.context', tag: 'tenet-context', draw: ({model, options}) => drawContext(model, options)};
/** Written into each grid: whose it is, so a copy or another design's grid is never taken for it. */
const markerFor = (file, key, kind) => `<!--${kind.tag} ${[stemOf(file), key].map(t => encodeURIComponent(t).replaceAll('-', '%2D')).join(' ')}-->`;
const fileOf = (file, key, kind) => outputsFor(file)[kind.output].replace(/\.svg$/, key ? `${kind.sep ?? '-'}${key}.svg` : '.svg');
/** One picture of each journey in each style. A style with no kind here is not drawn. */
const FLOWS = {context: {output: 'flowSvg', infix: '.flow', sep: '.', tag: 'tenet-flow', draw: ({arch, model, journey}) => flowContext(arch, model, journey).svg},
  steps: {output: 'flowStepsSvg', infix: '.flow-steps', sep: '.', tag: 'tenet-flow-steps', draw: ({arch, model, journey}) => flowSteps(arch, model, journey).svg},
  zones: {output: 'flowZonesSvg', infix: '.flow-zones', sep: '.', tag: 'tenet-flow-zones', draw: ({arch, model, journey}) => flowZones(arch, model, journey).svg}};

/** The grid files of a design that tenet wrote itself. */
function owned(file, kind) {
  const folder = dirname(file), prefix = `${stemOf(file)}${kind.infix}`, sep = kind.sep ?? '-';
  return readdirSync(folder, {withFileTypes: true})
    .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith('.svg')
      && (entry.name === `${prefix}.svg` || entry.name[prefix.length] === sep))
    .map(entry => ({path: join(folder, entry.name), key: entry.name.slice(prefix.length + 1, -'.svg'.length)}))
    .filter(({path, key}) => readFileSync(path, 'utf8').includes(markerFor(file, key, kind)));
}

const marked = (svg, marker) => svg.replace(/<\/svg>\s*$/, () => `${marker}\n</svg>\n`);

/** Write the pictures wanted of one kind, and remove those of ours no longer wanted. */
function writeSet(file, kind, wanted) {
  const mine = owned(file, kind);
  const removed = mine.filter(({key}) => !wanted.some(([k]) => k === key)).map(({path}) => path);
  removed.forEach(path => rmSync(path));
  let failed;
  const written = wanted.flatMap(([key, view]) => {
    const path = fileOf(file, key, kind);
    try {
      if (!isLink(path) && existsSync(path) && !mine.some(m => m.path === path))
        throw new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
      writeOwn(path, marked((kind.draw ?? picture)(view), markerFor(file, key, kind)));
    } catch (error) {
      failed ??= error;
      return [];
    }
    return [path];
  });
  if (failed) throw failed;
  return {written, removed};
}

function stale(file, kind, lines) {
  for (const {path, key} of owned(file, kind)) {
    const marker = markerFor(file, key, kind);
    writeOwn(path, marked(withBanner(readFileSync(path, 'utf8').replace(`${marker}\n`, ''), lines), marker));
  }
}

/** A file name ending for each thing: two never share one, even where only case would tell them apart. */
function keys(things, nameOf) {
  const taken = new Set();
  return things.map(thing => {
    const base = nameOf(thing);
    let key = base;
    for (let n = 2; taken.has(key.toLowerCase()); n++) key = `${base}-${n}`;
    taken.add(key.toLowerCase());
    return [key, thing];
  });
}
/** A block in a folder is named for the folder and itself. */
const ofBlocks = blocks => keys([...blocks].sort(), block => block.replaceAll('/', '-'));
/** A journey of CALM's own list may have any id: keep what can name a file, and not too much of it. */
const ofJourneys = journeys => keys(journeys, ({id}) => id.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/^\.+/, '').slice(0, 60) || 'journey');

/** The crossing list and the grids. One that cannot be written does not hold the other back. */
export function writeReview(file, result) {
  let failed;
  try {
    writeCrossings(file, result.arch, result.findings, result.ran);
  } catch (error) {
    failed = error;
  }
  for (const write of [writeGrids, writeContext, writeFlows]) try {
    write(file, result);
  } catch (error) {
    failed ??= error;
  }
  if (failed) throw failed;
}

/** Draw the context view of a design that asks for one, and remove one no longer asked for. */
export function writeContext(file, {arch, findings, blocks, ran = true, repoChecks = false}) {
  const zones = zonesOf(arch) ? basename(outputsFor(file).zonesSvg) : null;
  return writeSet(file, CONTEXT, arch.context
    ? [['', {model: contextModel(arch, findings, blocks), options: {checked: ran, repo: repoChecks, zones}}]] : []);
}

const listMarker = file => `<!-- tenet-flows ${encodeURIComponent(stemOf(file))} -->`;
/** Whether the journey list may be written over: not one somebody else wrote. */
const ourList = (file, path) => isLink(path) || !existsSync(path) || readFileSync(path, 'utf8').startsWith(listMarker(file));

/** A picture of each journey in each style asked for, and the list of them. What is no longer asked for goes. */
export function writeFlows(file, {arch, findings, blocks, ran = true, repoChecks = false}) {
  const styles = stylesOf(arch);
  const model = styles.length ? flowModel(arch, findings, {ran, repoChecks, blocks}) : null;
  const journeys = model?.journeys.length ? ofJourneys(model.journeys) : [];
  let failed;
  for (const [style, kind] of Object.entries(FLOWS)) try {
    writeSet(file, kind, styles.includes(style) ? journeys.map(([key, journey]) => [key, {arch, model, journey}]) : []);
  } catch (error) {
    failed ??= error;
  }
  const path = outputsFor(file).flowsMd;
  if (!journeys.length) {
    if (existsSync(path) && !isLink(path) && ourList(file, path)) rmSync(path);
  } else if (ourList(file, path)) writeOwn(path, `${listMarker(file)}\n${flowsMarkdown(model)}`);
  else failed ??= new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
  if (failed) throw failed;
}

/** Draw the grids beside the design, and remove those no longer wanted. */
export function writeGrids(file, {arch, findings, blocks, ran = true}) {
  let wanted = [];
  if (zonesOf(arch)) {
    const all = whole(arch, findings, {blocks, ran});
    wanted = all.used.length < 2 ? [['', {...all, subtitle: 'Environments and zones'}]]
      : [['', summary(all)], ...ofBlocks(all.used).map(([key, block]) => [key, ofBlock(all, block)])];
  }
  return writeSet(file, GRID, wanted);
}

/** Say on the existing grids that they are out of date. */
export const staleGrids = (file, lines) => {
  stale(file, GRID, lines);
  stale(file, CONTEXT, lines);
  for (const kind of Object.values(FLOWS)) stale(file, kind, lines);
  // A list cannot carry a banner, and an old result in it must not be read as this run's.
  const path = outputsFor(file).flowsMd;
  if (existsSync(path) && !isLink(path) && ourList(file, path))
    writeOwn(path, `${listMarker(file)}\n# Out of date\n\nThe design could not be checked: ${markdown(lines.join(' ').replace(/\s+/g, ' '))}\n`);
};
export const staleChangeGrids = (file, lines) => stale(file, CHANGES, lines);

const LEGEND = [['+ added (green). − removed (red, dashed, drawn where it was). → moved. ~ changed (blue).', '#555555'],
  ['A dot is where a connection passes a firewall. Every change is listed in the change list.', '#555555']];

/** The two designs in one grid, with what differs marked. */
function compared(approved, asBuilt, list) {
  const [was, now] = [approved, asBuilt].map(side => whole(side.arch, [], {blocks: side.blocks}));
  const union = (mine, theirs) => [...mine, ...theirs.filter(x => !mine.some(y => y.id === x.id))];
  const model = {environments: union(now.model.environments, was.model.environments), zones: union(now.model.zones, was.model.zones),
    firewalls: union(now.model.firewalls, was.model.firewalls), places: {...was.model.places, ...now.model.places}};
  const byId = side => new Map(side.parts.map(n => [n['unique-id'], n]));
  const [before, after] = [byId(was), byId(now)];
  const parts = [...now.parts, ...was.parts.filter(n => !after.has(n['unique-id']))];

  const changed = new Set(list.filter(c => c.group !== 'noted').map(c => c.element));
  const named = (side, list_, id) => list_.find(x => x.id === id)?.name ?? id;
  const place = (side, id) => {
    const {environment, zone} = side.model.places[id];
    return [environment && named(side, side.model.environments, environment), named(side, side.model.zones, zone)].filter(Boolean).join(' ');
  };
  const marks = new Map();
  for (const {'unique-id': id} of parts) {
    const moved = before.has(id) && after.has(id) && ['zone', 'environment'].some(k => was.model.places[id][k] !== now.model.places[id][k]);
    const mark = !before.has(id) ? 'added' : !after.has(id) ? 'removed' : moved ? 'moved' : changed.has(id) ? 'changed' : null;
    if (mark) marks.set(id, {mark, word: moved ? `moved from ${place(was, id)}` : mark});
  }
  const walls = new Map();
  for (const {id} of model.firewalls) {
    const [old, new_] = [was, now].map(side => side.model.firewalls.find(f => f.id === id));
    if (!old) walls.set(id, 'added');
    else if (!new_) walls.set(id, 'removed');
    else if (JSON.stringify([[...old.guards].sort(), old.environment]) !== JSON.stringify([[...new_.guards].sort(), new_.environment])) walls.set(id, 'moved');
  }

  const key = c => JSON.stringify([c.from, c.to]);
  const sides = [was, now].map(side => new Map(side.connections.map(c => [key(c), c])));
  const differs = (a, b) => a.protocol !== b.protocol || a.firewalls.join() !== b.firewalls.join();
  const connections = [
    ...now.connections.map(c => {
      const old = sides[0].get(key(c));
      return {...c, result: !old ? 'added' : differs(old, c) || changed.has(c.id) ? 'changed' : 'met'};
    }),
    ...was.connections.filter(c => !sides[1].has(key(c))).map(c => ({...c, result: 'removed'})),
  ];
  const names = new Map([...was.names, ...now.names]);
  return {model, parts, connections, names, marks, walls, legend: LEGEND, findings: [], ran: true,
    blocks: new Map([...was.blocks, ...now.blocks]), used: [...new Set([...was.used, ...now.used])],
    title: now.title, subtitle: changed.size ? 'Changes from the approved design' : 'No change needs the board'};
}

/** A box of the summary takes its parts' mark when they share one, and "changed" when they do not. */
function summaryMarks(all, view) {
  const held = new Map();
  for (const n of all.parts) {
    const as = view.holds.get(n['unique-id']) ?? n['unique-id'];
    held.set(as, [...held.get(as) ?? [], all.marks.get(n['unique-id'])]);
  }
  return new Map([...held].filter(([, list]) => list.some(Boolean)).map(([id, list]) => {
    const same = list.every(m => m && m.mark === list[0].mark);
    return [id, same ? list[0] : {mark: 'changed', word: 'changed'}];
  }));
}

/** Draw what changed from the approved design. Both sides need zones; otherwise there is no grid. */
export function writeChangeGrids(file, {approved, asBuilt, changes}) {
  let wanted = [];
  if (zonesOf(approved.arch) && zonesOf(asBuilt.arch)) {
    const all = compared(approved, asBuilt, changes);
    if (all.used.length < 2) wanted = [['', all]];
    else {
      const view = summary(all);
      const touched = block => {
        const own = id => all.blocks.get(id) === block;
        return [...all.marks.keys()].some(own) || all.connections.some(c => c.result in MARKS && (own(c.from) || own(c.to)));
      };
      wanted = [['', {...view, marks: summaryMarks(all, view), subtitle: `${all.subtitle}: every app`}],
        ...ofBlocks(all.used).filter(([, block]) => touched(block))
          .map(([key_, block]) => [key_, {...ofBlock(all, block), subtitle: `${all.subtitle}: ${block}`}])];
    }
  }
  return writeSet(file, CHANGES, wanted);
}
