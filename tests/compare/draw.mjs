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
import {pictures, selfCheck, shapesCheck} from './picture.mjs';
import {random} from './random.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {parse, stringify} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const RUST = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const NODE = join(ROOT, 'tenet/bin/tenet.mjs');
const {values} = parseArgs({options: {only: {type: 'string'}, show: {type: 'string', default: '5'}, seed: {type: 'string', default: '1'},
  broken: {type: 'string', default: '200'}, made: {type: 'string', default: '100'}, keep: {type: 'boolean'}}});
const NOT_YET = /^tenet: this build does not yet write the (zone|context|flow) pictures and lists$/;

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
