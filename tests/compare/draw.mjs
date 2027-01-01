#!/usr/bin/env node
// Draws designs with today's `render` and with the Rust one, and prints every difference.
// Development only, while tenet is being rewritten in Rust.
//   cargo build --release && node tests/compare/draw.mjs [--only <text>] [--show <n>] [--seed <n>] [--broken <n>] [--made <n>] [--keep]
// Exit code, printed text and <name>.architecture.json must be the same. Pictures are compared by content, not by
// position: the two layout engines put boxes in different places.
import {execFile, execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {availableParallelism, tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {random} from './random.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {parse, stringify} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const RUST = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const NODE = join(ROOT, 'tenet/bin/tenet.mjs');
const {values} = parseArgs({options: {only: {type: 'string'}, show: {type: 'string', default: '5'}, seed: {type: 'string', default: '1'},
  broken: {type: 'string', default: '200'}, made: {type: 'string', default: '100'}, keep: {type: 'boolean'}}});
const NOT_YET = /^tenet: this build does not yet write the (zone|context|flow) pictures and lists$/;

// ---- reading a picture ----------------------------------------------------------------------------------------------

const entities = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
const plain = text => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => entities[e]);

/** The picture as a tree. It is tenet's own writing, so this need read nothing else. */
function tree(svg) {
  const root = {tag: '', attrs: {}, children: [], text: ''};
  const open = [root];
  for (const [, comment, closing, tag, rest, empty, text] of svg.matchAll(/(<!--[\s\S]*?--!?>)|<(\/?)([\w:-]+)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g)) {
    if (comment) continue;
    const top = open.at(-1);
    if (text !== undefined) top.text += plain(text);
    else if (closing) open.pop();
    else {
      const node = {tag, attrs: Object.fromEntries([...rest.matchAll(/([\w:-]+)="([^"]*)"/g)].map(m => [m[1], plain(m[2])])), children: [], text: ''};
      top.children.push(node);
      if (!empty) open.push(node);
    }
  }
  return root.children[0];
}

const all = node => [node, ...node.children.flatMap(all)];

/** The points a path goes through: the commands tenet's shapes use, and no others. */
function pathPoints(d) {
  const points = [];
  let x = 0, y = 0, start;
  for (const [, command, args] of d.matchAll(/([MmhvlaLz])([^MmhvlaLz]*)/g)) {
    const n = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (command === 'M') [x, y] = n, start = [x, y];
    else if (command === 'h') x += n[0];
    else if (command === 'v') y += n[0];
    else if (command === 'l') x += n[0], y += n[1];
    else if (command === 'a') {
      const [rx, ry, , , , dx, dy] = n;
      // Half an ellipse bulges past both its ends: under a cylinder, and at the left of a pipe.
      if (dy === 0) points.push([x + dx / 2, y + ry]);
      else if (dx === 0) points.push([x - rx, y + dy / 2]);
      x += dx, y += dy;
    }
    else if (command === 'z') [x, y] = start;
    else throw new Error(`path command ${command}`);
    points.push([x, y]);
  }
  return points;
}

/** The rectangle a box's shape takes. */
function bounds(shape) {
  const points = shape.children.flatMap(e => {
    const a = e.attrs;
    if (e.tag === 'rect') return [[+a.x, +a.y], [+a.x + +a.width, +a.y + +a.height]];
    if (e.tag === 'ellipse') return [[+a.cx - +a.rx, +a.cy - +a.ry], [+a.cx + +a.rx, +a.cy + +a.ry]];
    return pathPoints(a.d);
  });
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return {x: Math.min(...xs), y: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys)};
}

const holds = (outer, inner) => inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1;
const onBorder = ([x, y], b) => x >= b.x - 1.5 && x <= b.right + 1.5 && y >= b.y - 1.5 && y <= b.bottom + 1.5
  && [x - b.x, x - b.right, y - b.y, y - b.bottom].some(d => Math.abs(d) <= 1.5);
const sorted = list => list.map(v => JSON.stringify(v)).sort();

/** What a picture says, and what is wrong with it on its own. */
function read(svg) {
  const root = tree(svg);
  const drawing = root.children.find(c => c.tag === 'g' && c.attrs.transform);
  const inside = drawing ? drawing.children : [];
  const words = list => list.filter(c => c.tag === 'text').map(c => [c.attrs.class ?? '', c.attrs.fill, c.text]);
  const banner = root.children.filter(c => c.attrs.class === 'tenet-banner').flatMap(g => words(g.children));
  const key = root.children.filter(c => c.attrs.class === 'tenet-key').flatMap(g => words(g.children).map(w => w[2]));

  const frames = inside.filter(c => c.attrs.class === 'calm-container').map(g => {
    const rect = g.children.find(c => c.tag === 'rect');
    const a = rect.attrs;
    return {id: g.attrs['data-node-id'], group: true, dash: a['stroke-dasharray'] ?? '',
      x: +a.x, y: +a.y, right: +a.x + +a.width, bottom: +a.y + +a.height};
  });
  const parts = inside.filter(c => c.attrs.class === 'calm-node').map(g => {
    const shape = g.children.find(c => c.attrs.class === 'tenet-shape');
    const icon = g.children.find(c => c.attrs.class === 'tenet-icon');
    const {fill, stroke, 'stroke-dasharray': dash} = shape.attrs;
    return {id: g.attrs['data-node-id'], group: false, ...bounds(shape),
      look: [fill, stroke, dash ?? '', shape.children.map(c => c.tag + (c.attrs.d?.replace(/[-\d.\s,]+/g, ' ') ?? '')),
        JSON.stringify(icon.children.map(c => c.attrs))],
      words: g.children.filter(c => c.tag === 'text').map(c => [c.attrs.fill, c.text, c.attrs.textLength ?? '']),
      title: g.children.find(c => c.tag === 'title')?.text};
  });
  const boxes = [...frames, ...parts];
  const size = b => (b.right - b.x) * (b.bottom - b.y);
  const holders = b => frames.filter(f => f !== b && holds(f, b) && size(f) > size(b));
  const holder = b => holders(b).sort((a, c) => size(a) - size(c))[0];

  const faults = [];
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach(b => {
    if (holder(a) === holder(b) && a.x < b.right - 1 && b.x < a.right - 1 && a.y < b.bottom - 1 && b.y < a.bottom - 1)
      faults.push(`${a.id} overlaps ${b.id}`);
  }));

  const lines = [];
  inside.forEach((c, i) => {
    if (c.tag !== 'polyline') return;
    const points = c.attrs.points.split(' ').map(p => p.split(',').map(Number));
    // A group's border may run along a part's: the smallest box is the one meant.
    const end = point => boxes.filter(b => onBorder(point, b)).sort((a, b) => size(a) - size(b))[0]?.id;
    const [from, to] = [end(points[0]), end(points.at(-1))];
    if (from === undefined || to === undefined) faults.push(`a line from ${from} to ${to} misses a box`);
    const next = inside[i + 1]?.tag === 'rect' && inside[i + 2]?.tag === 'text' ? inside[i + 2].text : '';
    lines.push([from, to, c.attrs['stroke-dasharray'] ?? '', c.attrs.stroke, next]);
  });

  // The words over each group's frame: title, word and controls, in the order drawn.
  const headings = inside.filter(c => c.tag === 'text').map(c => [c.attrs.class ?? '', c.attrs['data-for'] ?? '', c.attrs.fill, c.text]);
  const outlines = inside.filter(c => c.tag === 'rect' && c.attrs.class).map(c => [c.attrs.class, c.attrs['data-for']]);
  return {faults, content: {
    heading: words(root.children.filter(c => /^tenet-(title|subtitle)$/.test(c.attrs.class ?? ''))),
    rows: words(root.children.filter(c => !/^tenet-(title|subtitle)$/.test(c.attrs.class ?? ''))),
    banner: banner.map(w => w[2]), key,
    frames: sorted(frames.map(f => [f.id, f.dash, sorted(holders(f).map(h => h.id))])),
    parts: sorted(parts.map(p => [p.id, p.title, p.look, p.words, sorted(holders(p).map(h => h.id))])),
    headings: sorted(headings), lines: sorted(lines), outlines: sorted(outlines),
  }};
}

/** What differs between two pictures, in the first part that does. */
function pictures(old, ours) {
  if (old === null || ours === null) return old === ours ? [] : [`picture: ${old === null ? 'only Rust wrote one' : 'Rust wrote none'}`];
  const [a, b] = [read(old), read(ours)];
  const differ = Object.keys(a.content).filter(k => JSON.stringify(a.content[k]) !== JSON.stringify(b.content[k])).map(k => {
    const [x, y] = [a.content[k], b.content[k]].map(list => list.map(v => typeof v === 'string' ? v : JSON.stringify(v)));
    return `${k}\n      now only:  ${x.filter(v => !y.includes(v)).slice(0, 3).join(' ').slice(0, 300)}\n      rust only: ${y.filter(v => !x.includes(v)).slice(0, 3).join(' ').slice(0, 300)}`;
  });
  // Where today's picture has a fault of the same kind, it is the design's, not the port's.
  return [...differ, ...b.faults.filter(() => !a.faults.length).slice(0, 3).map(f => `rust picture: ${f}`)];
}

// ---- running both ---------------------------------------------------------------------------------------------------

const run = (program, args) => new Promise(done => execFile(program, args, {encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28},
  (error, stdout, stderr) => done({code: error ? (error.killed ? 'timed out' : error.code) : 0, stdout, stderr})));

const outputs = file => {
  const stem = file.replace(/(\.tenet)?\.ya?ml$/i, '');
  return {svg: `${stem}.svg`, json: `${stem}.architecture.json`};
};
const text = file => existsSync(file) ? readFileSync(file, 'utf8') : null;

/** The ways a command is written, taken in turn. */
const WAYS = [file => ['render', file], file => ['render', file, '--format', 'json'], file => ['render', file, '--format=markdown'],
  file => ['--format', 'json', 'render', file], file => ['--locked', 'render', '--', file]];

async function compare([name, file, before], i) {
  const results = [];
  const way = WAYS[i % WAYS.length](file);
  for (const [program, args] of [[process.execPath, [NODE, ...way]], [RUST, way]]) {
    const {svg, json} = outputs(file);
    for (const output of [svg, json]) rmSync(output, {force: true});
    // A picture from before, for an error to sit its banner on.
    if (before) writeFileSync(svg, before);
    results.push({...await run(program, args), svg: text(svg), json: text(json)});
  }
  const [old, ours] = results;
  const notYet = ours.stderr.split('\n').filter(line => NOT_YET.test(line));
  const stderr = ours.stderr.split('\n').filter(line => !NOT_YET.test(line)).join('\n');
  // Where the old code crashed, any error will do.
  if (/TypeError|RangeError|Cannot read prop|is not a function|is not iterable/.test(old.stdout + old.stderr) && ours.code !== 0)
    return {name, file, kind: 'crashed'};
  const differ = [];
  // Each says in its own words that it loads no URL: the verdict is what must agree.
  if (name.startsWith('url ')) {
    const passes = r => r.svg?.includes('All design checks pass') ?? false;
    if (old.code !== 1 || ours.code !== 1 || passes(old) || passes(ours)) differ.push(`exit ${old.code}, rust ${ours.code}`);
    return {name, file, kind: differ.length ? 'differ' : 'refused', differ};
  }
  if (old.code !== ours.code && !(notYet.length && ours.code === 2)) differ.push(`exit ${old.code}, rust ${ours.code}`);
  if (old.stdout !== ours.stdout) differ.push(`stdout\n      now:  ${old.stdout.slice(0, 500)}\n      rust: ${ours.stdout.slice(0, 500)}`);
  if (old.stderr !== stderr) differ.push(`stderr\n      now:  ${old.stderr.slice(0, 400)}\n      rust: ${stderr.slice(0, 400)}`);
  if (old.json !== ours.json) differ.push('architecture.json');
  differ.push(...pictures(old.svg, ours.svg));
  const kind = differ.length ? 'differ' : ours.code === 0 || ours.code === 2 && notYet.length ? 'same' : 'refused';
  return {name, file, kind, differ};
}

/** The whole of a cylinder and of a pipe counts: lines end on the curve. */
function shapesCheck() {
  const of = d => bounds({children: [{tag: 'path', attrs: {d}}]});
  if (of('M0 8v84a90 8 0 0 0 180 0v-84').bottom !== 100) throw new Error('self-check: the foot of a cylinder is not seen');
  if (of('M171 0h-162a9 30 0 0 0 0 60h162').x !== 0) throw new Error('self-check: the end of a pipe is not seen');
}

/** The runner must see what it is for: a box moved onto another, and a label changed. */
function selfCheck(svg) {
  const shapes = [...svg.matchAll(/<g class="tenet-shape"[^>]*><rect x="([\d.]+)" y="([\d.]+)"/g)];
  if (shapes.length < 2) throw new Error('self-check: the design needs two plain boxes');
  const moved = svg.replace(shapes[1][0], shapes[1][0].replace(/x="[\d.]+" y="[\d.]+"/, `x="${shapes[0][1]}" y="${shapes[0][2]}"`));
  const relabelled = svg.replace(/>HTTPS<\/text>/, '>HTTP</text>');
  if (!pictures(svg, moved).some(d => d.includes('overlaps'))) throw new Error('self-check: a box moved onto another was not seen');
  if (!pictures(svg, relabelled).some(d => d.startsWith('lines'))) throw new Error('self-check: a changed label was not seen');
  if (pictures(svg, svg).length) throw new Error('self-check: a picture differs from itself');
}

// ---- the designs ----------------------------------------------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'tenet-draw-'));
process.env.TENET_CACHE = join(work, 'cache');
for (const folder of ['examples', 'standards', 'controls', 'templates'])
  cpSync(join(ROOT, folder), join(work, folder), {recursive: true});
execFileSync('git', ['init', '-q'], {cwd: work});
const designs = execFileSync('git', ['ls-files', 'examples/*.tenet.yaml', 'skills/*.tenet.yaml'], {cwd: ROOT, encoding: 'utf8'}).trim().split('\n');
for (const file of designs.filter(f => f.startsWith('skills/'))) cpSync(join(ROOT, file), join(work, file), {recursive: true});
mkdirSync(join(work, 'designs'), {recursive: true});
const cases = designs.map(f => [f, join(work, f)]);
for (const entry of readdirSync(join(ROOT, 'tests/compare/designs'), {withFileTypes: true}).filter(d => d.isFile() && /\.ya?ml$/.test(d.name))) {
  cpSync(join(ROOT, 'tests/compare/designs', entry.name), join(work, 'designs', entry.name));
  cases.push([`designs/${entry.name}`, join(work, 'designs', entry.name)]);
}

const next = random(Number(values.seed));
const pick = list => list[Math.floor(next() * list.length)];
const below = n => Math.floor(next() * n);

/** A made-up design: nested groups, parts in two groups, self-connections, long and non-Latin names. */
function made(i) {
  const size = i % 25 === 0 ? 300 + below(200) : i % 7 === 0 ? 40 + below(80) : 2 + below(14);
  const types = ['service', 'database', 'webclient', 'system', 'network', 'actor', 'data-asset', 'ldap', 'aws:lambda', 'azure:key-vault', 'mainframe'];
  const names = ['a much longer name that will need to wrap onto a second line and then some more', '支払い処理サービス'.repeat(3),
    'Ünïcode ✓ "quoted" <angle> & ampersand', '🚀 launch', 'W'.repeat(60)];
  const nodes = {};
  for (let k = 0; k < size; k++)
    nodes[`n${k}`] = {type: pick(types), ...next() < 0.2 && {name: `${pick(names)} ${k}`},
      ...next() < 0.15 && {controls: [pick(['SEC-LOG-01', 'SEC-AUTHN-01', 'SEC-DATA-01', 'SEC-SECRET-01'])]}};
  for (let g = below(1 + size / 3); g > 0; g--) {
    const container = below(size);
    // Only later parts go inside, so nothing holds itself; a part may be inside two groups.
    const members = [...new Set(Array.from({length: 1 + below(5)}, () => container + 1 + below(size)))].filter(m => m < size);
    if (members.length) nodes[`n${container}`].contains = [...new Set([...nodes[`n${container}`].contains ?? [], ...members.map(m => `n${m}`)])];
  }
  const connects = [];
  for (let e = below(Math.min(size * 2, 300)); e > 0; e--) {
    const a = below(size), b = next() < 0.05 ? a : below(size);
    const how = pick(['HTTPS', 'JDBC', 'mTLS', 'LDAP', '', '']);
    const ends = `n${a} -> n${b}`;
    connects.push(how ? {[ends]: next() < 0.3 ? {protocol: how, controls: ['SEC-TLS-01']} : how} : ends);
  }
  return {title: `Made up ${i}`, nodes, connects};
}

for (let i = 0; i < Number(values.made); i++) {
  const file = join(work, 'designs', `made-${i}.tenet.yaml`);
  writeFileSync(file, stringify(made(i), {lineWidth: 0}));
  cases.push([`made ${i}`, file]);
}

function* slots(value, path = []) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    yield [...path, key];
    yield* slots(child, [...path, key]);
  }
}

/** One thing of a design deleted, replaced, renamed or moved, as in design.mjs. */
function broken(data) {
  const copy = structuredClone(data);
  const everywhere = [...slots(copy)];
  const path = pick(everywhere);
  const holder = path.slice(0, -1).reduce((at, key) => at[key], copy);
  const key = path.at(-1);
  const names = Object.keys(copy.nodes ?? {});
  const how = pick(['delete', 'value', 'value', 'value', 'rename', 'twin']);
  if (how === 'delete') Array.isArray(holder) ? holder.splice(Number(key), 1) : delete holder[key];
  else if (how === 'twin' && Array.isArray(holder)) holder.push(structuredClone(holder[key]));
  else if (how === 'rename' && !Array.isArray(holder)) {
    holder[pick([key.slice(1), `${key}s`, 'status', 'contains', 'controls', 'zone', '7', pick(names) ?? 'x'])] = holder[key];
    delete holder[key];
  } else holder[key] = pick([17, -1, '', 'zzz', null, true, {}, [], {q: 1}, ['zzz'], 'SEC-TLS-01', pick(names) ?? 'x',
    `${pick(names)} -> ${pick(names)}`, ['SEC-LOG-01'], [{'SEC-TLS-01': {enforcement: []}}]]);
  return copy;
}

const seeds = designs.filter(f => f.startsWith('examples/')).map(f => [f, join(work, f), parse(readFileSync(join(work, f), 'utf8'))]);
for (let i = 0; i < Number(values.broken); i++) {
  const [name, file, data] = seeds[i % seeds.length];
  let copy = broken(data);
  if (i % 4 === 0) copy = broken(copy);
  const at = join(dirname(file), `broken-${i}.tenet.yaml`);
  writeFileSync(at, stringify(copy, {lineWidth: 0}));
  // Every fifth has a picture from before, for the banner.
  cases.push([`${name} broken ${i}`, at, i % 5 === 0 ? '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">\n<text x="1" y="1" class="tenet-pass">ok</text>\n</svg>' : undefined]);
}

// A document named by a URL is loaded by neither.
for (let i = 0; i < 5; i++) {
  const file = join(work, 'designs', `url-${i}.tenet.yaml`);
  writeFileSync(file, 'nodes:\n  a: {type: service, details: {detailed-architecture: "https://example.invalid/d.json"}}\n');
  cases.push([`url ${i}`, file]);
}

// The self-check draws one design of its own.
const probe = join(work, 'designs', 'probe.tenet.yaml');
writeFileSync(probe, 'nodes:\n  a: {type: service}\n  b: {type: service}\nconnects:\n  - a -> b: HTTPS\n');
await run(RUST, ['render', probe]);
shapesCheck();
selfCheck(readFileSync(outputs(probe).svg, 'utf8'));

const chosen = cases.filter(([name]) => !values.only || name.includes(values.only));
const results = [];
let taken = 0;
await Promise.all(Array.from({length: Math.max(1, availableParallelism() - 2)}, async () => {
  while (taken < chosen.length) {
    const i = taken++;
    results.push(await compare(chosen[i], i));
  }
}));
const count = kind => results.filter(r => r.kind === kind).length;
const differ = results.filter(r => r.kind === 'differ');
console.log(`${chosen.length} designs: ${count('same')} drawn the same, ${count('refused')} refused the same, ${count('crashed')} crashed the old code and are refused, ${differ.length} differ`);
for (const {name, file, differ: why} of differ.slice(0, Number(values.show)))
  console.log(`-- ${name} (${file})\n   ${why.join('\n   ')}`);
if (!differ.length && !values.keep) rmSync(work, {recursive: true});
else console.log(`kept ${work}`);
process.exitCode = differ.length ? 1 : 0;
