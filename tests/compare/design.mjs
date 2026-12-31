#!/usr/bin/env node
// Reads designs as tenet does today and as the Rust program does, and prints every difference.
// Development only, while tenet is being rewritten in Rust.
//   cargo build --release && node tests/compare/design.mjs [--only <text>] [--show <n>] [--broken <n>] [--record]
// --record writes some of the cases to designs.json, each with a fingerprint of what the current
// code gives for it, which `cargo test` replays without Node.
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import {random} from './random.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {parse, stringify} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const TENET = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const {values} = parseArgs({options: {only: {type: 'string'}, show: {type: 'string', default: '5'}, broken: {type: 'string', default: '6000'}, record: {type: 'boolean'}}});

const work = mkdtempSync(join(tmpdir(), 'tenet-design-'));
process.env.TENET_CACHE = join(work, 'cache');
const {libraryFor} = await import(join(ROOT, 'tenet/src/pipeline.mjs'));
const {convert} = await import(join(ROOT, 'tenet/src/yaml-to-calm.mjs'));
const {evaluate, patternsFor} = await import(join(ROOT, 'tenet/src/standards.mjs'));

/** What the old code reads, in the shape `tenet design` prints. */
async function current(file) {
  const text = readFileSync(file, 'utf8');
  try {
    const {lib, standards, sets, warnings} = await libraryFor(file, text, {});
    const {arch, meta, findings, where} = convert(text, lib);
    const id = e => e?.['unique-id'] ?? null;
    const elements = [null, ...arch.nodes.map(id), ...arch.relationships.map(id),
      ...(Array.isArray(arch.flows) ? arch.flows.map(id) : [])];
    const controls = [null, ...lib.controls.keys()];
    const report = {arch, meta: {blocks: [...meta.blocks], pattern: meta.pattern, waivers: meta.waivers, accepted: meta.accepted},
      findings, where: elements.map(e => controls.map(c => where(e, c)))};
    for (const message of warnings)
      findings.push({severity: 'info', source: 'standards', element: null, control: null, message, file: null, line: null});
    if (standards) {
      findings.push(...evaluate(arch, standards, sets));
      report.patterns = patternsFor(standards, sets);
    }
    return JSON.parse(JSON.stringify(report));
  } catch (error) {
    if (error.name === 'DesignError') return {error: error.message, line: error.line};
    // A crash of the old code, or a mistake outside the design.
    return {failed: error.message, crashed: error instanceof TypeError || error instanceof RangeError};
  }
}

function* slots(value, path = []) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    yield [...path, key];
    yield* slots(child, [...path, key]);
  }
}

/** One thing of a design deleted, replaced, renamed or moved. */
function broken(data, next) {
  const copy = structuredClone(data);
  const all = [...slots(copy)];
  const pick = list => list[Math.floor(next() * list.length)];
  const path = pick(all);
  const holder = path.slice(0, -1).reduce((at, key) => at[key], copy);
  const key = path.at(-1);
  const names = Object.keys(copy.nodes ?? {});
  const how = pick(['delete', 'value', 'value', 'value', 'rename', 'twin']);
  if (how === 'delete') Array.isArray(holder) ? holder.splice(Number(key), 1) : delete holder[key];
  else if (how === 'twin' && Array.isArray(holder)) holder.push(structuredClone(holder[key]));
  else if (how === 'rename' && !Array.isArray(holder)) {
    holder[pick([key.slice(1), `${key}s`, key.toUpperCase(), 'status', 'says', 'contains', 'controls', 'guards', 'zone', '7', pick(names) ?? 'x'])] = holder[key];
    delete holder[key];
  } else holder[key] = pick([17, -1, '', 'zzz', null, true, {}, [], {q: 1}, ['zzz'], 'internet', 'new', 'SEC-TLS-01', 'SEC-FW-01',
    pick(names) ?? 'x', `${pick(names)} -> ${pick(names)}`, ['SEC-LOG-01'], [{'SEC-TLS-01': {enforcement: []}}],
    structuredClone(pick(all).reduce((at, k) => at?.[k], copy) ?? 1)]);
  return copy;
}

// The examples, copied so that nothing is written beside the originals. The standards and blocks
// they name by a path are inside the copy too.
const examples = join(work, 'examples');
for (const folder of ['examples', 'standards', 'controls', 'templates'])
  cpSync(join(ROOT, folder), join(work, folder), {recursive: true});
const designs = execFileSync('git', ['ls-files', 'examples/*.tenet.yaml', 'examples/*design.addresses.yaml', 'skills/*.tenet.yaml'],
  {cwd: ROOT, encoding: 'utf8'}).trim().split('\n').filter(f => !f.includes('addresses'));
const extra = join(ROOT, 'tests/compare/designs');
const cases = designs.map(f => [f, f.startsWith('examples/') ? join(work, f) : join(ROOT, f)]);
for (const name of readdirSync(extra, {withFileTypes: true}).filter(d => d.isFile())) {
  const at = join(work, 'designs', name.name);
  mkdirSync(dirname(at), {recursive: true});
  cpSync(join(extra, name.name), at);
  cases.push([`designs/${name.name}`, at]);
}
// As an editor on Windows may save them: the same result, on the same lines.
for (const [name, file] of cases.filter(([n]) => n.startsWith('examples/'))) {
  const at = join(dirname(file), `windows-${basename(file)}`);
  writeFileSync(at, `\uFEFF${readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n')}`);
  cases.push([`${name} as Windows saves it`, at]);
}
const next = random(7);
const seeds = cases.filter(([name]) => name.startsWith('examples/') && !name.includes('Windows')).map(([name, file]) => [name, file, parse(readFileSync(file, 'utf8'))]);
for (let i = 0; i < Number(values.broken); i++) {
  const [name, file, data] = seeds[i % seeds.length];
  let copy = broken(data, next);
  if (i % 4 === 0) copy = broken(copy, next);
  const at = join(dirname(file), `broken-${i}.tenet.yaml`);
  writeFileSync(at, stringify(copy, {lineWidth: 0}));
  cases.push([`${name} broken ${i}`, at]);
}

// Every example must be read: one that fails for both would compare nothing.
for (const [name, file] of cases.filter(([n]) => n.startsWith('examples/') && !n.includes(' broken '))) {
  const read = await current(file);
  if (read.failed || read.error) throw new Error(`${name} is not read by the current code: ${read.failed ?? read.error}`);
}

const chosen = cases.filter(([name]) => !values.only || name.includes(values.only));
const recorded = [];
const results = [];
for (let i = 0; i < chosen.length; i += 200) {
  const run = spawnSync(TENET, ['design', ...chosen.slice(i, i + 200).map(([, f]) => f)], {encoding: 'utf8', maxBuffer: 1 << 29});
  const lines = run.stdout.trim().split('\n');
  if (run.status > 1 || lines.length !== Math.min(200, chosen.length - i))
    throw new Error(`tenet design stopped (${run.status} ${run.signal}) after ${lines.length} of the batch at ${chosen[i][1]}: ${run.stderr.slice(0, 500)}`);
  results.push(...lines);
}

/** A lock file and cache made by either program must serve the other, unchanged. */
async function shared() {
  const repo = join(work, 'shared-repo');
  cpSync(join(ROOT, 'controls'), join(repo, 'controls'), {recursive: true});
  writeFileSync(join(repo, 'standards.yaml'), 'library: controls\nsets: {s: [{control: SEC-TLS-01, on: {relationship: connects}}]}\n');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'standards'); git('tag', 'v1');
  const text = `standards: {source: "file://${repo}", version: v1, sets: [s]}\nnodes: {a: {type: service}, b: {type: service}}\nconnects: [a -> b]\n`;
  const ours = (file, ...options) => JSON.parse(spawnSync(TENET, ['design', file, ...options], {encoding: 'utf8'}).stdout);
  for (const first of ['the current code', 'the Rust program']) {
    const project = mkdtempSync(join(work, 'shared-'));
    const file = join(project, 'design.tenet.yaml');
    writeFileSync(file, text);
    process.env.TENET_CACHE = join(project, 'cache');
    const made = first === 'the current code' ? await current(file) : ours(file);
    const lock = readFileSync(join(project, 'tenet.lock'), 'utf8');
    renameSync(repo, `${repo}-gone`);   // so that only the cache can answer
    const read = first === 'the current code' ? ours(file, '--locked', '--offline') : await current(file);
    renameSync(`${repo}-gone`, repo);
    if (made.failed || !isDeepStrictEqual(made, read) || readFileSync(join(project, 'tenet.lock'), 'utf8') !== lock)
      throw new Error(`after ${first} fetched, the other read it differently: ${JSON.stringify([made, read]).slice(0, 600)}`);
  }
  process.env.TENET_CACHE = join(work, 'cache');
}
if (process.platform !== 'win32') await shared();

const differ = [];
let same = 0, refused = 0, crashed = 0, unread = 0;
for (const [i, [name, file]] of chosen.entries()) {
  const old = await current(file);
  const ours = JSON.parse(results[i]);
  // Where the old code crashed, any error will do.
  if (old.crashed && (ours.error || ours.failed)) { crashed++; continue; }
  delete old.crashed;
  if (values.record && (!name.includes(' broken ') || /broken (\d+)$/.exec(name)[1] % 100 === 1) && !name.includes('Windows')) {
    // The folder of the run is named by where it is, so that the record holds anywhere.
    const portable = value => JSON.parse(JSON.stringify(value).replaceAll(work, '<work>').replaceAll(ROOT.replace(/\/$/, ''), '<work>'));
    recorded.push({name, file: relative(file.startsWith(work) ? work : ROOT, file), text: readFileSync(file, 'utf8'), expected: createHash('sha256').update(JSON.stringify(portable(old))).digest('hex')});
  }
  // The order of keys counts too.
  if (isDeepStrictEqual(old, ours) && JSON.stringify(old.arch) === JSON.stringify(ours.arch)) {
    old.error ? refused++ : old.failed ? unread++ : same++;
  } else differ.push({name, file, old, ours});
}
console.log(`${chosen.length} designs: ${same} read the same, ${refused} refused the same, ${crashed} crashed the old code and are refused, ${unread} failed the same way for want of what they name, ${differ.length} differ`);
for (const {name, file, old, ours} of differ.slice(0, Number(values.show))) {
  console.log(`-- ${name} (${file})`);
  const keys = new Set([...Object.keys(old), ...Object.keys(ours)]);
  for (const key of keys) if (!isDeepStrictEqual(old[key], ours[key]) || key === 'arch' && JSON.stringify(old[key]) !== JSON.stringify(ours[key]))
    console.log(`   ${key}\n      now:  ${JSON.stringify(old[key])?.slice(0, 400)}\n      rust: ${JSON.stringify(ours[key])?.slice(0, 400)}`);
}
if (values.record && !differ.length)
  writeFileSync(join(ROOT, 'tests/compare/designs.json'), `[\n${recorded.map(c => JSON.stringify(c)).join(',\n')}\n]\n`);
if (!differ.length) rmSync(work, {recursive: true});
process.exitCode = differ.length ? 1 : 0;
