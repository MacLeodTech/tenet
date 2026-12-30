import {isNestedContainment} from '../vendor/calm-diagram.mjs';
import {KINDS, kindOf} from './kinds.mjs';
import {layout} from './layout.mjs';
import {rows as inRows} from './rows.mjs';
import {box, escapeXml, group, headingOf, sample, sizeOf, textWidth} from './shapes.mjs';

const RED = '#C0392B', GREEN = '#1E7B34', LINE = '#6B7280';
/** How an added or removed part or line looks: the dashes and the word tell them apart without the colour. */
const MARKS = {added: {word: 'Added', colour: GREEN, dash: ''}, removed: {word: 'Removed', colour: RED, dash: '8 5'}};
/** The dashes upstream gives each sort of relationship. */
const DASHES = {interacts: '6 3', 'deployed-in': '2 3', 'composed-of': '8 2 2 2'};
const MARGIN = 20;
const WRAP = 110;
const CHAR = 6.6; // rough width of an 11px sans-serif character
const BANNER = /<!--tenet-banner-->[\s\S]*?<!--\/tenet-banner-->\n?/;

export const controlIds = element => Object.values(element.controls ?? {})
  .flatMap(domain => domain.requirements ?? []).map(r => r.config?.['control-id']).filter(Boolean);
export const wrap = line => line.match(new RegExp(`.{1,${WRAP}}(\\s|$)|.{1,${WRAP}}`, 'g')) ?? [];
const text = (x, y, content, attrs = '', size = 11) =>
  `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" ${attrs}>${escapeXml(content)}</text>`;

export {text as svgText};

function relationshipLabel(relationship) {
  const c = relationship['relationship-type']?.connects;
  return c ? `${c.source.node} → ${c.destination.node}` : relationship['unique-id'];
}

/** One line for each control on connections, naming whichever is fewer: those that have it or those that do not. */
export function controlLines(arch) {
  const relationships = arch.relationships ?? [];
  const connections = relationships.filter(r => r['relationship-type']?.connects || r['relationship-type']?.interacts);
  const having = new Map();
  for (const r of connections)
    for (const id of new Set(controlIds(r))) having.set(id, [...having.get(id) ?? [], r]);
  // Two connections between the same parts are told apart by their protocol.
  const uses = new Map();
  for (const r of connections) uses.set(relationshipLabel(r), (uses.get(relationshipLabel(r)) ?? 0) + 1);
  const name = r => uses.get(relationshipLabel(r)) > 1 && r.protocol ? `${relationshipLabel(r)} (${r.protocol})` : relationshipLabel(r);
  const names = list => list.map(name).join(', ');
  const total = connections.length;
  const lines = [...having].map(([id, has]) => {
    if (has.length === 1) return `${id}: ${names(has)}`;
    if (has.length === total) return `${id}: all ${total} connections`;
    const lacks = connections.filter(r => !has.includes(r));
    return `${id}: ${has.length} of ${total} connections` +
      (lacks.length <= has.length ? `, not ${names(lacks)}` : `: ${names(has)}`);
  });
  const containments = relationships.filter(r => isNestedContainment(r) && controlIds(r).length);
  return [...lines, ...containments.map(r => `${relationshipLabel(r)}: ${controlIds(r).join(', ')}`)];
}

const outline = (name, id, {x, y, width, height}, colour, dash = '') =>
  `<rect class="tenet-${name}" data-for="${escapeXml(id)}" x="${x - 3}" y="${y - 3}" width="${width + 6}" height="${height + 6}" ` +
  `rx="9" fill="none" stroke="${colour}" stroke-width="3"${dash && ` stroke-dasharray="${dash}"`}/>`;

const arrows = `<defs>${[['', LINE], ['-added', GREEN], ['-removed', RED]].map(([name, colour]) =>
  `<marker id="tenet-arrow${name}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse">` +
  `<path d="M0 0L9 4.5L0 9z" fill="${colour}"/></marker>`).join('')}</defs>`;

function line({relationship, variant, points, label}, mark) {
  const style = MARKS[mark];
  const id = escapeXml(relationship['unique-id']);
  const dash = style?.dash || DASHES[variant] || '';
  return [`<polyline${style ? ` class="tenet-${mark}" data-for="${id}"` : ''} points="${points.map(p => `${p.x},${p.y}`).join(' ')}" ` +
    `fill="none" stroke="${style?.colour ?? LINE}" stroke-width="${style ? 2.4 : 1.4}"${dash && ` stroke-dasharray="${dash}"`} ` +
    `marker-end="url(#tenet-arrow${style ? `-${mark}` : ''})"/>`,
  ...label ? [`<rect x="${label.x}" y="${label.y}" width="${label.width}" height="${label.height}" fill="#fff" fill-opacity="0.9"/>`,
    text(label.x + 3, label.y + 9.5, label.text, `fill="${style?.colour ?? '#444444'}"`, 9.5)] : []].join('');
}

/** Samples and words for only what this picture uses, in rows no wider than `room`. */
function keyOf(entries, top, room) {
  let x = MARGIN, y = top;
  const parts = entries.map(([word, draw]) => {
    const width = 42 + Math.ceil(textWidth(word, 11)) + 22;
    if (x > MARGIN && x + width > room) [x, y] = [MARGIN, y + 34];
    const item = `${draw(x, y)}${text(x + 42, y + 15, word, 'fill="#333333"')}`;
    x += width;
    return item;
  });
  return {svg: `<g class="tenet-key">${parts.join('')}</g><!--/key-->`, height: y - top + 22};
}

function keyEntries(nodes, outlined, marked) {
  const kinds = nodes.map(kindOf);
  const entries = Object.keys(KINDS).filter(kind => kinds.some(k => k.kind === kind && !k.external))
    .map(kind => [KINDS[kind].word, (x, y) => sample(kind, false, x, y)]);
  if (kinds.some(k => k.external)) entries.push(['Outside system', (x, y) => sample('system', true, x, y)]);
  const frame = (name, colour, dash) => (x, y) => outline(name, 'key', {x: x + 3, y: y + 3, width: 28, height: 16}, colour, dash)
    .replace(/class="tenet-[a-z]+" data-for="key" /, '');
  if (outlined) entries.push(['Fails a check', frame('fail', RED)]);
  for (const [mark, {word, colour, dash}] of Object.entries(MARKS))
    if (marked.has(mark)) entries.push([word, frame(mark, colour, dash)]);
  return entries;
}

/** The architecture as SVG, with controls labelled, failures marked and results listed underneath. */
export async function draw(arch, findings, {checked, passed = 'All design checks pass', marks = new Map(),
  failed: outlined = new Set(), labels = arch, counted = arch, note, subtitle, bands}) {
  const nodes = new Map((arch.nodes ?? []).map(n => [n['unique-id'], n]));
  const errors = findings.filter(f => f.severity === 'error');
  const failing = new Set([...outlined, ...errors.map(f => f.element)]);
  const size = (node, isGroup) => isGroup ? headingOf(node, controlIds(node)) : sizeOf(node, controlIds(node));
  // With `bands`, the picture is placed in rows that wrap: an overview, which has no groups and no marks.
  const placed = bands ? inRows(arch, size, bands) : await layout(arch, size,
    r => [MARKS[marks.get(r['unique-id'])]?.word, typeof r.protocol === 'string' ? r.protocol : ''].filter(Boolean).join(' · '));

  const frames = [], titles = [], parts = [], outlines = [], marked = new Set();
  let anyFailed = false;
  for (const at of placed.boxes) {
    const node = nodes.get(at.id), failed = failing.has(at.id), mark = marks.get(at.id);
    if (at.group) {
      const {frame, title} = group(node, controlIds(node), {...at, failed});
      frames.push(frame);
      titles.push(title);
    } else parts.push(box(node, controlIds(node), {...at, failed}));
    if (MARKS[mark]) {
      const {word, colour, dash} = MARKS[mark];
      marked.add(mark);
      outlines.push(outline(mark, at.id, at, colour, dash),
        // On the top edge at the right: above the box it would cover the title of a group.
        text(at.x + at.width - 8, at.y + 4, word,
          `text-anchor="end" fill="${colour}" font-weight="bold" stroke="#fff" stroke-width="3" paint-order="stroke"`, 10.5));
    }
    if (failed) {
      anyFailed = true;
      outlines.push(outline('fail', at.id, at, RED));
    }
  }
  const lines = placed.lines.map(l => {
    const mark = marks.get(l.relationship['unique-id']);
    if (MARKS[mark]) marked.add(mark);
    return line(l, mark);
  });

  const captions = (placed.captions ?? []).map(c => text(c.x, c.y, c.text,
    'class="tenet-caption" font-weight="bold" fill="#555555" stroke="#fff" stroke-width="3" paint-order="stroke"', 12));

  // What is gone is not a connection that lacks anything.
  const rows = controlLines({relationships: (counted.relationships ?? []).filter(r => marks.get(r['unique-id']) !== 'removed')})
    .map(row => [row, '#222222']);
  const relationships = new Map((labels.relationships ?? []).map(r => [r['unique-id'], r]));
  for (const f of findings) {
    const where = relationships.has(f.element) ? relationshipLabel(relationships.get(f.element)) : f.element;
    rows.push([[f.severity === 'error' ? '✖' : '⚠', where && `${where}:`, f.control, f.message].filter(Boolean).join(' '),
      f.severity === 'error' ? RED : '#8a6d00']);
  }
  if (!checked) rows.push(['Design not checked', '#8a6d00']);
  else if (note) rows.push([note, RED]);
  else if (!errors.length && passed) rows.push([`✔ ${passed}`, GREEN, 'tenet-pass']);
  const wrapped = rows.flatMap(([row, colour, name]) => wrap(row).map(part => [part, colour, name]));

  const heading = [];
  let top = 16;
  if (typeof arch.title === 'string' && arch.title) {
    heading.push(text(MARGIN, top + 14, arch.title, 'class="tenet-title" font-weight="bold" fill="#111111"', 19));
    top += 26;
  }
  if (subtitle) {
    heading.push(text(MARGIN, top + 10, subtitle, 'class="tenet-subtitle" fill="#555555"', 12));
    top += 20;
  }
  if (heading.length) top += 14;

  const width = Math.ceil(Math.max(400, placed.width + 2 * MARGIN,
    typeof arch.title === 'string' ? textWidth(arch.title, 19 * 1.08) + 2 * MARGIN : 0,
    ...wrapped.map(([part]) => part.length * CHAR + 24)));
  const entries = keyEntries(placed.boxes.filter(b => !b.group).map(b => nodes.get(b.id)), anyFailed, marked);
  let bottom = top + placed.height + 20;
  const key = entries.length ? keyOf(entries, bottom, width - MARGIN) : null;
  if (key) bottom += key.height + 12;
  const height = bottom + wrapped.length * 16 + 12;

  // Frames under the lines, titles over them, so no line crosses a title.
  return [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    arrows, '<rect width="100%" height="100%" fill="#fff"/>', ...heading,
    `<g transform="translate(${MARGIN} ${top})">`, ...frames, ...lines, ...parts, ...titles, ...outlines, ...captions, '</g>',
    ...key ? [key.svg] : [],
    ...wrapped.map(([part, colour, name], i) =>
      text(MARGIN, bottom + 12 + i * 16, part, `fill="${colour}"${name ? ` class="${name}"` : ''}`)),
    '</svg>'].join('\n');
}

/** Lay an error banner over the last good diagram, or make a picture of the banner alone. */
export function withBanner(svg, lines) {
  const rows = lines.flatMap(wrap);
  const height = rows.length * 16 + 12;
  const width = Math.max(400, ...rows.map(r => r.length * CHAR + 24));
  let base = svg?.replace(BANNER, '').replace(/<text [^>]*class="tenet-pass"[^>]*>[^<]*<\/text>\n?/g, '') ??
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">\n</svg>`;
  // An existing picture may be too small to show the message.
  base = base.replace(/^<svg[^>]*? width="([\d.]+)" height="([\d.]+)"(?: viewBox="[^"]*")?/, (root, w, h) => {
    const [wide, tall] = [Math.max(width, Number(w)), Math.max(height, Number(h))];
    return root.replace(/ width="[\d.]+" height="[\d.]+".*$/, ` width="${wide}" height="${tall}" viewBox="0 0 ${wide} ${tall}"`);
  });
  const banner = `<!--tenet-banner--><g class="tenet-banner"><rect width="100%" height="${height}" fill="${RED}"/>${
    rows.map((row, i) => text(12, 18 + i * 16, row, 'fill="#fff"')).join('')}</g><!--/tenet-banner-->`;
  return base.replace(/<\/svg>\s*$/, () => `${banner}\n</svg>`);
}
