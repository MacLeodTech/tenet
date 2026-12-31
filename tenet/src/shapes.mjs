/** One box of a picture: its shape, icon and words, and the size that holds them. */
import {initAllPacks, resolvePackNode} from '../vendor/calm-diagram.mjs';
import {KINDS, kindOf} from './kinds.mjs';

initAllPacks();

const NOT_XML = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;
const INK = '#1C1C1C', GREY = '#555555';
const PLAIN = {shape: 'box', edge: '#4B5563', fill: '#F3F4F6'};
const MIN = {width: 180, height: 60}, MAX_WIDTH = 260;
/** Room for the icon, from the shape's own edge to the words. */
const ICON = 44;
/** What each shape takes for itself at each side. */
const INSETS = {pill: [0, 0, 14, 14], window: [12, 0, 0, 0], box: [0, 0, 0, 0], cylinder: [14, 6, 0, 0], pipe: [0, 0, 10, 20],
  folder: [8, 0, 0, 0], hexagon: [0, 0, 14, 14], page: [0, 0, 0, 14]};

export const escapeXml = s => String(s).replace(NOT_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const round = n => Math.round(n * 10) / 10;
const clean = s => String(s).replace(NOT_XML, '').replace(/\s+/g, ' ').trim();

/** A generous width in a sans-serif font: there is no font to measure with. */
export function textWidth(text, size) {
  let ems = 0;
  for (const c of String(text))
    ems += WIDE.test(c) ? 1 : /[MW@%]/.test(c) ? 0.92 : /[A-Zmw]/.test(c) ? 0.7 : /[ il.,:;|!'()[\]]/.test(c) ? 0.33 : 0.57;
  return ems * size;
}

/** `text` on at most `count` lines of `width`; what does not fit ends in "…". */
export function wrap(text, size, width, count) {
  const lines = [];
  let rest = [...clean(text)];
  while (rest.length && lines.length < count) {
    let n = 0;
    while (n < rest.length && textWidth(rest.slice(0, n + 1).join(''), size) <= width) n++;
    n ||= 1;
    if (n < rest.length) {
      if (lines.length === count - 1) {
        while (n > 1 && textWidth(`${rest.slice(0, n).join('')}…`, size) > width) n--;
        lines.push(`${rest.slice(0, n).join('').trimEnd()}…`);
        break;
      }
      const space = rest.slice(0, n + 1).lastIndexOf(' ');
      if (space > 0) n = space;
    }
    lines.push(rest.slice(0, n).join('').trim());
    rest = rest.slice(n);
    while (rest[0] === ' ') rest.shift();
  }
  return lines;
}

/** Control ids, as many to a line as fit. */
function packed(controls, width) {
  const lines = [];
  for (const id of controls.map(clean)) {
    const joined = lines.length ? `${lines.at(-1)} · ${id}` : id;
    if (lines.length && textWidth(joined, 9.5) <= width) lines[lines.length - 1] = joined;
    else lines.push(id);
  }
  return lines;
}

function styleOf(node) {
  const {kind, word, external} = kindOf(node);
  const style = kind ? KINDS[kind] : PLAIN;
  // The kind's own word comes after the style, which has the plain one.
  return {...style, kind, word, external, ...(external && {fill: '#FFFFFF', edge: '#666666'})};
}

function measure(node, controls) {
  const style = styleOf(node);
  const [top, bottom, left, right] = INSETS[style.shape];
  const room = MAX_WIDTH - left - right - ICON - 10;
  const name = wrap(node.name ?? node['unique-id'], 12.5 * 1.08, room, 2);
  const [word] = wrap(style.word, 10.5, room, 1);
  const ids = packed(controls, room);
  const content = Math.max(...name.map(l => textWidth(l, 12.5 * 1.08)), textWidth(word ?? '', 10.5),
    ...ids.map(l => textWidth(l, 9.5)));
  const lines = name.length * 15 + 13 + ids.length * 12;
  return {style, name, word, ids, room, lines, left, right, top, bottom,
    width: Math.ceil(Math.min(MAX_WIDTH, Math.max(MIN.width, left + ICON + content + 10 + right))),
    height: Math.ceil(Math.max(MIN.height, top + bottom + lines + 18))};
}

export function sizeOf(node, controls) {
  const {width, height} = measure(node, controls);
  return {width, height};
}

const OWN_ICONS = {
  person: '<circle cx="8" cy="5" r="2.8"/><path d="M2.8 14c0-3 2.3-5 5.2-5s5.2 2 5.2 5"/>',
  webapp: '<rect x="1.5" y="3" width="13" height="10" rx="1.5"/><path d="M1.5 6h13M3.5 4.5h.1M5.5 4.5h.1"/>',
  service: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2.4M8 11.8v2.4M1.8 8h2.4M11.8 8h2.4M3.6 3.6l1.7 1.7M10.7 10.7l1.7 1.7M3.6 12.4l1.7-1.7M10.7 5.3l1.7-1.7"/>',
  function: '<path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z"/>',
  database: '<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>',
  cache: '<ellipse cx="7" cy="5" rx="4.5" ry="2"/><path d="M2.5 5v6c0 1.1 2 2 4.5 2M11.5 5v1.5M12 7.5l-3 4h2.5l-1 3 3.5-4.5h-2.5z"/>',
  storage: '<path d="M2 4h4l1.5 2H14v7H2z"/>',
  gateway: '<path d="M2 8h12M10 4l4 4-4 4M5 3v10"/>',
  directory: '<rect x="3" y="2" width="10" height="12" rx="1"/><circle cx="8" cy="6.5" r="1.8"/><path d="M5.5 12c0-1.7 1.1-2.5 2.5-2.5s2.5.8 2.5 2.5"/>',
  data: '<path d="M4 2h6l3 3v9H4zM10 2v3h3M6 8h5M6 11h5"/>',
  network: '<circle cx="8" cy="3.5" r="1.8"/><circle cx="3.5" cy="12" r="1.8"/><circle cx="12.5" cy="12" r="1.8"/><path d="M7.2 5.1l-2.9 5.3M8.8 5.1l2.9 5.3M5.3 12h5.4"/>',
  router: '<circle cx="8" cy="8" r="6.2"/><path d="M3.5 8h9M5.5 6l-2 2 2 2M10.5 6l2 2-2 2"/>',
  switch: '<rect x="1.5" y="4" width="13" height="8" rx="1"/><path d="M4 6.8h8M10.5 5.6L12 6.8M4 9.2h8M5.5 10.4L4 9.2"/>',
  firewall: '<path d="M2 3h12v10H2zM2 6.3h12M2 9.7h12M6 3v3.3M10 6.3v3.4M6 9.7V13"/>',
  identity: '<circle cx="5.5" cy="8" r="3.2"/><path d="M8.7 8H15M12.5 8v2.5M14.5 8v2"/>',
  registry: '<path d="M8 1.5l6 3v7l-6 3-6-3v-7zM2 4.5l6 3 6-3M8 7.5v7"/>',
  dns: '<circle cx="8" cy="8" r="6.2"/><path d="M1.8 8h12.4M8 1.8c-4 3.5-4 9 0 12.4M8 1.8c4 3.5 4 9 0 12.4"/>',
  vpn: '<path d="M8 1.5l5.5 2v4c0 3.5-2.3 5.8-5.5 7-3.2-1.2-5.5-3.5-5.5-7v-4zM5.8 8h4.4v3H5.8zM6.5 8V6.8a1.5 1.5 0 0 1 3 0V8"/>',
  job: '<circle cx="8" cy="8" r="6.2"/><path d="M8 4.5V8l2.5 2"/>',
  system: '<rect x="2" y="2" width="12" height="12" rx="2"/><rect x="5" y="5" width="6" height="6"/>',
};
const PACK_ICONS = {secrets: 'azure:key-vault', queue: 'messaging:message-queue', logs: 'ai:observability', cluster: 'azure:aks'};
const packIcon = type => resolvePackNode(String(type))?.icon.replace(/<svg[^>]*>|<\/svg>/g, '');

export function icon(node, kind, x, y, colour) {
  // A type from the icon packs that is not one of ours keeps its own drawing.
  const drawing = (kind ? (PACK_ICONS[kind] ? packIcon(PACK_ICONS[kind]) : OWN_ICONS[kind]) : packIcon(node['node-type']))
    ?? OWN_ICONS.system;
  return `<g transform="translate(${round(x)} ${round(y)}) scale(1.5)" fill="none" stroke="${colour}" color="${colour}" ` +
    `stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" class="tenet-icon">${drawing}</g>`;
}

/** The outline, and what a shape draws on itself. */
function outline(shape, x, y, w, h) {
  const rect = (rx, extra = '') => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}"${extra}/>`;
  const at = (dx, dy) => `${round(x + dx)} ${round(y + dy)}`;
  switch (shape) {
    case 'pill': return rect(round(Math.min(h / 2, 30)));
    case 'window': {
      const [bar, dot, gap] = w < 60 ? [7, 2, 4.5] : [12, 3.5, 7];
      return `${rect(w < 60 ? 3 : 5)}<path d="M${at(0, bar)}h${w}" fill="none"/>` +
        `<path d="${[1, 2, 3].map(n => `M${at(n * gap + 1, bar / 2)}h.1`).join('')}" stroke-width="${dot}" stroke-linecap="round"/>`;
    }
    case 'cylinder': return `<path d="M${at(0, 8)}v${h - 16}a${w / 2} 8 0 0 0 ${w} 0v${16 - h}"/><ellipse cx="${round(x + w / 2)}" cy="${y + 8}" rx="${w / 2}" ry="8"/>`;
    case 'pipe': return `<path d="M${at(w - 9, 0)}h${18 - w}a9 ${h / 2} 0 0 0 0 ${h}h${w - 18}"/><ellipse cx="${x + w - 9}" cy="${round(y + h / 2)}" rx="9" ry="${h / 2}"/>`;
    case 'folder': {
      const [tab, slope, step] = w < 60 ? [12, 4, 5] : [44, 9, 8];
      return `<path d="M${at(0, 4)}a4 4 0 0 1 4 -4h${tab}l${slope} ${step}h${w - tab - slope - 8}a4 4 0 0 1 4 4v${h - step - 8}` +
        `a4 4 0 0 1 -4 4h${8 - w}a4 4 0 0 1 -4 -4z"/>`;
    }
    case 'hexagon': return `<path d="M${at(14, 0)}h${w - 28}l14 ${h / 2}l-14 ${h / 2}h${28 - w}l-14 ${-h / 2}z"/>`;
    case 'page': return `<path d="M${at(0, 0)}h${w - 14}l14 14v${h - 14}h${-w}z"/><path d="M${at(w - 14, 0)}v14h14" fill="none"/>`;
    default: return rect(6);
  }
}

const shapeGroup = (style, x, y, w, h) =>
  `<g class="tenet-shape" fill="${style.fill}" stroke="${style.edge}" stroke-width="1.6" stroke-linejoin="round"` +
  `${style.external ? ' stroke-dasharray="6 4"' : ''}>${outline(style.shape, x, y, w, h)}</g>`;

const text = (x, y, size, content, attrs) =>
  `<text x="${round(x)}" y="${round(y)}" font-family="sans-serif" font-size="${size}" ${attrs}>${escapeXml(content)}</text>`;

/** A line of control ids; one too long for its room is squeezed rather than cut. */
const badge = (node, line, x, y, room, colour, extra = '') => text(x, y, 9.5, line,
  `class="tenet-badge" data-for="${escapeXml(node['unique-id'])}" fill="${colour}"${extra}` +
  (textWidth(line, 9.5) > room ? ` textLength="${room}" lengthAdjust="spacingAndGlyphs"` : ''));

export function box(node, controls, {x, y, width, height, failed}) {
  const m = measure(node, controls);
  const textX = x + m.left + ICON;
  let line = y + m.top + (height - m.top - m.bottom - m.lines) / 2;
  const next = (step, baseline) => { const at = line + baseline; line += step; return at; };
  return [`<g class="calm-node" data-node-id="${escapeXml(node['unique-id'])}">`,
    `<title>${escapeXml(node.name ?? node['unique-id'])}</title>`,
    shapeGroup(m.style, x, y, width, height),
    icon(node, m.style.kind, x + m.left + 12, y + m.top + (height - m.top - m.bottom) / 2 - 12, m.style.edge),
    ...m.name.map(l => text(textX, next(15, 11), 12.5, l, `font-weight="bold" fill="${INK}"`)),
    text(textX, next(13, 10), 10.5, m.word ?? '', `fill="${GREY}"`),
    ...m.ids.map(l => badge(node, l, textX, next(12, 10), m.room, failed ? '#A93226' : m.style.edge)),
    '</g>'].join('');
}

const HEADING = {room: 420, side: 14};

/** What a group is, after its title. Most are systems, which goes without saying. */
function groupWord(node) {
  const {kind, word, external} = kindOf(node);
  return kind === 'system' && !external ? '' : wrap(word, 10.5, 160, 1)[0] ?? '';
}

export function headingOf(node, controls) {
  const word = groupWord(node);
  const [name] = wrap(node.name ?? node['unique-id'], 13 * 1.08, HEADING.room, 1);
  const ids = packed(controls, HEADING.room);
  const content = Math.max(textWidth(name ?? '', 13 * 1.08) + (word ? textWidth(word, 10.5) + 12 : 0), ...ids.map(l => textWidth(l, 9.5)));
  return {width: Math.ceil(content + 2 * HEADING.side), height: 40 + ids.length * 12};
}

/** A group in two parts: its frame goes under the lines, its title over them. */
export function group(node, controls, {x, y, width, height, failed}) {
  const [name] = wrap(node.name ?? node['unique-id'], 13 * 1.08, HEADING.room, 1);
  const {external} = kindOf(node);
  const word = groupWord(node);
  const halo = 'stroke="#F7F8FA" stroke-width="4" stroke-linejoin="round" paint-order="stroke"';
  return {
    frame: `<g class="calm-container" data-node-id="${escapeXml(node['unique-id'])}"><title>${escapeXml(node.name ?? node['unique-id'])}</title>` +
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="10" fill="#F7F8FA" stroke="#B8C0CC"` +
      `${external ? ' stroke-dasharray="6 4"' : ''}/></g>`,
    title: [text(x + HEADING.side, y + 24, 13, name ?? '', `font-weight="bold" fill="#333333" ${halo}`),
      ...word ? [text(x + HEADING.side + textWidth(name ?? '', 13 * 1.08) + 12, y + 24, 10.5, word, `fill="${GREY}" ${halo}`)] : [],
      ...packed(controls, HEADING.room).map((l, i) =>
        badge(node, l, x + HEADING.side, y + 40 + i * 12, HEADING.room, failed ? '#A93226' : '#4B5563', ` ${halo}`))
    ].join(''),
  };
}

/** A small shape for the key. */
export function sample(kind, external, x, y) {
  const style = {...(kind ? KINDS[kind] : PLAIN), external, ...(external && {fill: '#FFFFFF', edge: '#666666'})};
  return `<g class="tenet-shape" fill="${style.fill}" stroke="${style.edge}" stroke-width="1.2" stroke-linejoin="round"` +
    `${external ? ' stroke-dasharray="4 3"' : ''}>${outline(style.shape, x, y, 34, 22)}</g>`;
}
