import {renderELKDiagram} from '../vendor/calm-diagram.mjs';

const RED = '#C0392B';
const MARKS = {added: 'stroke="#1E7B34" stroke-width="3"', removed: 'stroke="#777" stroke-width="3" stroke-dasharray="6 4"'};
const WRAP = 110;
const CHAR = 6.6; // rough width of an 11px sans-serif character
const NOT_XML = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const BANNER = /<!--tenet-banner-->[\s\S]*?<!--\/tenet-banner-->\n?/;

const escapeXml = s => String(s).replace(NOT_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
export const controlIds = element => Object.values(element.controls ?? {})
  .flatMap(domain => domain.requirements ?? []).map(r => r.config?.['control-id']).filter(Boolean);
const wrap = line => line.match(new RegExp(`.{1,${WRAP}}(\\s|$)|.{1,${WRAP}}`, 'g')) ?? [];
const text = (x, y, content, attrs = '') =>
  `<text x="${x}" y="${y}" font-family="sans-serif" font-size="11" ${attrs}>${escapeXml(content)}</text>`;

/** Where the renderer drew each box of a node (a node in two containers is drawn twice). */
function boxes(svg, id) {
  const pattern = new RegExp(`<g class="calm-(?:node|container)"[^>]*? data-node-id="${
    escapeXml(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>\\s*<rect x="([-\\d.]+)" y="([-\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`, 'g');
  return [...svg.matchAll(pattern)].map(m => {
    const [x, y, width, height] = m.slice(1).map(Number);
    return {x, y, width, height};
  });
}

function relationshipLabel(relationship) {
  const c = relationship['relationship-type']?.connects;
  return c ? `${c.source.node} → ${c.destination.node}` : relationship['unique-id'];
}

/** The architecture as SVG, with controls labelled, failures marked and results listed underneath. */
export async function draw(arch, findings, {checked, passed = 'All design checks pass', marks = new Map(),
  failed: outlined = new Set(), labels = arch, note}) {
  const svg = await renderELKDiagram(arch);
  const errors = findings.filter(f => f.severity === 'error');
  const overlay = [];
  let bottom = 0;

  for (const node of arch.nodes ?? []) {
    const id = node['unique-id'];
    const ids = controlIds(node);
    const failed = outlined.has(id) || errors.some(f => f.element === id);
    for (const {x, y, width, height} of boxes(svg, id)) {
      const mark = marks.get(id);
      if (mark) overlay.push(`<rect class="tenet-${mark}" data-for="${escapeXml(id)}" x="${x - 3}" y="${y - 3}" width="${width + 6}" height="${height + 6}" rx="9" fill="none" ${MARKS[mark]}/>`);
      if (failed) overlay.push(`<rect class="tenet-fail" data-for="${escapeXml(id)}" x="${x - 3}" y="${y - 3}" width="${width + 6}" height="${height + 6}" rx="9" fill="none" stroke="${RED}" stroke-width="3"/>`);
      for (let i = 0; i < ids.length; i += 2) {
        const label = ids.slice(i, i + 2).join(', ');
        const top = y + height - 16 + i * 7; // first line inside the box, any more below it
        overlay.push(`<rect x="${x}" y="${top}" width="${label.length * 5.8 + 8}" height="13" rx="3" fill="#fff" stroke="${failed ? RED : '#888'}"/>`,
          `<text class="tenet-badge" data-for="${escapeXml(id)}" x="${x + 4}" y="${top + 10}" font-family="sans-serif" font-size="9" fill="#222">${escapeXml(label)}</text>`);
        bottom = Math.max(bottom, top + 13);
      }
    }
  }

  const lines = [];
  for (const r of arch.relationships ?? []) {
    const ids = controlIds(r);
    if (ids.length) lines.push([`${relationshipLabel(r)}: ${ids.join(', ')}`, '#222']);
  }
  const relationships = new Map((labels.relationships ?? []).map(r => [r['unique-id'], r]));
  for (const f of findings) {
    const where = relationships.has(f.element) ? relationshipLabel(relationships.get(f.element)) : f.element;
    lines.push([[f.severity === 'error' ? '✖' : '⚠', where && `${where}:`, f.control, f.message].filter(Boolean).join(' '),
      f.severity === 'error' ? RED : '#8a6d00']);
  }
  if (!checked) lines.push(['Design not checked', '#8a6d00']);
  else if (note) lines.push([note, RED]);
  else if (!errors.length && passed) lines.push([`✔ ${passed}`, '#1E7B34', 'tenet-pass']);

  const [, width, height] = /^<svg[^>]*? width="([\d.]+)" height="([\d.]+)"/.exec(svg).map(Number);
  const rows = lines.flatMap(([line, colour, name]) => wrap(line).map(part => [part, colour, name]));
  const start = Math.max(height, bottom + 8);
  const fullHeight = start + rows.length * 16 + 12;
  const fullWidth = Math.max(width, ...rows.map(([part]) => part.length * CHAR + 24));
  rows.forEach(([part, colour, name], i) =>
    overlay.push(text(12, start + 12 + i * 16, part, `fill="${colour}"${name ? ` class="${name}"` : ''}`)));

  return svg.replace(/^<svg[^>]*>/,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fullWidth}" height="${fullHeight}" viewBox="0 0 ${fullWidth} ${fullHeight}">\n` +
    `<rect width="100%" height="100%" fill="#fff"/>`)
    .replace(/<\/svg>\s*$/, () => `${overlay.join('\n')}\n</svg>`)
    .replace(NOT_XML, '');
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
