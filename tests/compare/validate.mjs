#!/usr/bin/env node
// Runs `calm validate` and `tenet validate` on the same documents and prints every difference.
// Development only, while tenet is being rewritten in Rust; `calm` stays the reference for validation.
//   cargo build --release && node tests/compare/validate.mjs [--only <text>] [--show <n>]
// Needs `npm ci --prefix tenet`, Python with PyYAML, and a built target/release/tenet.
import {execFile} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {availableParallelism, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs, promisify} from 'node:util';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CALM = join(ROOT, 'tenet/node_modules/@finos/calm-cli/dist/index.js');
const TENET = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const run = promisify(execFile);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const {values} = parseArgs({options: {only: {type: 'string'}, show: {type: 'string', default: '10'}, record: {type: 'boolean'}}});

const work = mkdtempSync(join(tmpdir(), 'tenet-compare-'));
const home = join(work, 'home');
mkdirSync(home);

/** A URL map of the repository, with absolute paths. */
const urlMap = file => Object.fromEntries(Object.entries(read(join(ROOT, file))).map(([url, path]) => [url, resolve(ROOT, dirname(file), path)]));
const CONTROLS = urlMap('controls/url-map.json');
// The workshop's documents add their own controls, and their own version of a shared schema.
const WORKSHOP = {...CONTROLS, ...urlMap('models/governance/url-map.json')};
const mapFor = name => name.includes('models/') ? WORKSHOP : CONTROLS;

/** A seeded random number, so that every run makes the same broken copies. */
function random(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function* slots(value, path = []) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    yield [...path, key];
    yield* slots(child, [...path, key]);
  }
}

/** One thing deleted or replaced. Half the time inside a control's settings or a pattern's rules. */
function broken(document, next) {
  const copy = structuredClone(document);
  const all = [...slots(copy)].filter(p => p[0] !== '$schema');
  const deep = all.filter(p => p.includes('config') || p.includes('prefixItems'));
  const from = deep.length && next() < 0.4 ? deep : all;
  const path = from[Math.floor(next() * from.length)];
  const holder = path.slice(0, -1).reduce((at, key) => at[key], copy);
  const key = path.at(-1);
  const how = ['delete', 'number', 'minus', 'string', 'placeholder', 'object', 'empty', 'list', 'twin'][Math.floor(next() * 9)];
  if (how === 'delete') Array.isArray(holder) ? holder.splice(Number(key), 1) : delete holder[key];
  else if (how === 'twin' && Array.isArray(holder)) holder.push(structuredClone(holder[key]));
  else holder[key] = {number: 17, minus: -1, string: 'zzz', placeholder: '[[ NAME ]]', object: {q: 1}, empty: '', list: [], twin: true}[how];
  return {document: copy, how: `${how} ${path.join('/')}`};
}

/** The architectures the examples' designs make. */
async function rendered() {
  const copy = join(work, 'examples');
  cpSync(join(ROOT, 'examples'), copy, {recursive: true});
  const found = [];
  for (const name of readdirSync(copy)) {
    const design = join(copy, name, 'design.tenet.yaml');
    if (!existsSync(design)) continue;
    rmSync(join(copy, name, 'design.architecture.json'), {force: true});
    await run(process.execPath, [join(ROOT, 'tenet/bin/tenet.mjs'), 'render', design]).catch(() => {});
    const made = join(copy, name, 'design.architecture.json');
    if (existsSync(made)) found.push([`example ${name}`, read(made)]);
  }
  return found;
}

async function cases() {
  const next = random(7);
  const architectures = [...await rendered(), ...[
    'controls/tests/fixture/repo/architecture/sample.architecture.json', 'templates/starter/architecture/architecture.json',
    'models/opsdeck.governed.architecture.json', 'models/opsdeck.enforced.architecture.json',
    'models/network/network.architecture.json'].map(file => [file, read(join(ROOT, file))])];
  const patterns = [['templates/starter/baseline.pattern.json', 'templates/starter/architecture/architecture.json'],
    ['models/governance/secure.pattern.json', 'models/opsdeck.governed.architecture.json'],
    ['models/network/require-waf.pattern.json', 'models/network/network.architecture.json']]
    .map(([pattern, natural]) => [pattern, read(join(ROOT, pattern)), read(join(ROOT, natural))]);
  const all = [];
  for (const [name, document] of architectures) {
    all.push({name: `${name} as is`, architecture: document});
    for (let n = 0; n < 30; n++) {
      const copy = broken(document, next);
      all.push({name: `${name} #${n} ${copy.how}`, architecture: copy.document});
    }
    for (const [pattern, body] of patterns) all.push({name: `${name} against ${pattern}`, architecture: document, pattern: body});
  }
  for (const [name, pattern, natural] of patterns) {
    for (let n = 0; n < 30; n++) {
      const copy = broken(pattern, next);
      all.push({name: `${name} #${n} ${copy.how}`, architecture: natural, pattern: copy.document});
    }
    for (let n = 0; n < 15; n++) {
      const copy = broken(natural, next);
      all.push({name: `against ${name} #${n} ${copy.how}`, architecture: copy.document, pattern});
    }
  }
  // Written by hand, for what no example holds. Each folder: arch.json, and maybe pattern.json.
  const hand = join(ROOT, 'tests/compare/cases');
  for (const name of readdirSync(hand).filter(n => !n.startsWith('.')).sort()) {
    const has = file => existsSync(join(hand, name, file));
    all.push({name: `case ${name}`, dir: join(hand, name), architecture: read(join(hand, name, 'arch.json')),
      pattern: has('pattern.json') ? read(join(hand, name, 'pattern.json')) : undefined});
  }
  return all.filter(c => !values.only || c.name.includes(values.only));
}

const tidy = report => [...report.jsonSchemaValidationOutputs ?? [], ...report.spectralSchemaValidationOutputs ?? []]
  .map(o => ({code: o.code, severity: o.severity, path: o.path, message: o.message}))
  .map(o => JSON.stringify(o)).sort();

async function outcome(program, args, cwd, out) {
  let code = 0, stdout = '', stderr = '';
  try {
    ({stdout, stderr} = await run(program, args, {cwd, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
      env: {...process.env, HOME: home, USERPROFILE: home, CALM_ALLOWED_REMOTE_HOSTS: '127.0.0.1'}}));
  } catch (error) {
    ({code = -1, stdout = '', stderr = ''} = error);
  }
  try {
    return {code, outputs: tidy(JSON.parse(out ? readFileSync(out, 'utf8') : stdout)), stderr};
  } catch {
    return {code, outputs: null, stderr};
  }
}

async function compare({name, dir, architecture, pattern}, index) {
  const at = join(work, String(index));
  if (dir) cpSync(dir, at, {recursive: true});
  else mkdirSync(at);
  writeFileSync(join(at, 'arch.json'), JSON.stringify(architecture, null, 2));
  if (pattern) writeFileSync(join(at, 'pattern.json'), JSON.stringify(pattern, null, 2));
  const own = join(at, 'url-map.json');
  const added = dir && existsSync(own) ? Object.entries(read(own)).map(([url, path]) => [url, resolve(at, path)]) : [];
  writeFileSync(own, JSON.stringify({...mapFor(name), ...Object.fromEntries(added)}));
  const [calm, tenet] = await Promise.all([
    outcome(process.execPath, [CALM, 'validate', '-a', 'arch.json', '-u', 'url-map.json', ...(pattern ? ['-p', 'pattern.json'] : []),
      '--strict', '-f', 'json', '-o', 'calm.json'], at, join(at, 'calm.json')),
    outcome(TENET, ['validate', '--arch', 'arch.json', '--url-map', 'url-map.json', ...(pattern ? ['--pattern', 'pattern.json'] : []),
      '--strict', '--format', 'json'], at),
  ]);
  // The folder a case ran in is in some messages.
  for (const outputs of [calm.outputs, tenet.outputs]) outputs?.forEach((o, i) => outputs[i] = o.replaceAll(at, '<dir>'));
  if (values.record && dir) {
    const said = {code: calm.code, outputs: calm.outputs?.map(o => JSON.parse(o)) ?? null};
    writeFileSync(join(dir, 'expected.json'), JSON.stringify(said, null, 1) + '\n');
  }
  return {name, calm, tenet};
}

const where = outputs => outputs.map(o => JSON.parse(o)).map(o => o.path);
const near = (path, others) => others.some(o => o === path || o.startsWith(`${path}/`) || path.startsWith(`${o}/`));

/** What differs, from the worst kind to the least, or nothing. */
function difference({calm, tenet}) {
  if ((calm.outputs === null) !== (tenet.outputs === null)) return 'only one gave a report';
  if (calm.code !== tenet.code) return 'exit code';
  if (calm.outputs === null) return undefined;
  const [a, b] = [where(calm.outputs), where(tenet.outputs)];
  if (!a.every(p => near(p, b)) || !b.every(p => near(p, a))) return 'where the problems are';
  if (calm.outputs.join('\n') !== tenet.outputs.join('\n')) return 'codes, severities, paths or messages';
  return undefined;
}

const list = await cases();
const results = new Array(list.length);
let at = 0;
await Promise.all(Array.from({length: availableParallelism()}, async () => {
  for (let i = at++; i < list.length; i = at++) results[i] = await compare(list[i], i);
}));

/** Differences that are meant, with the exit code tenet gives. */
const MEANT = read(join(ROOT, 'tests/compare/meant.json'));
/** Whether a difference is one of those meant. */
function meant({name, calm, tenet}) {
  const entry = MEANT[name.replace(/^case /, '')];
  if (!entry?.wording) return entry?.exit === tenet.code;
  const places = run => run.outputs?.map(o => JSON.parse(o)).map(o => `${o.code} ${o.severity} ${o.path}`).sort();
  return calm.code === tenet.code && String(places(calm)) === String(places(tenet));
}
const differing = results.map(r => ({...r, kind: difference(r)})).filter(r => r.kind && !meant(r));
const count = kind => differing.filter(r => r.kind === kind).length;
for (const r of differing.slice(0, Number(values.show))) {
  const only = (from, other) => (from.outputs ?? []).filter(o => !(other.outputs ?? []).includes(o));
  console.log(`\n${r.kind}: ${r.name}\n  exit calm ${r.calm.code}, tenet ${r.tenet.code}`);
  for (const o of only(r.calm, r.tenet).slice(0, 4)) console.log(`  calm only  ${o}`);
  for (const o of only(r.tenet, r.calm).slice(0, 4)) console.log(`  tenet only ${o}`);
}
console.log(`\n${list.length} cases, ${list.length - differing.length} the same`);
for (const kind of [...new Set(differing.map(r => r.kind))]) console.log(`  ${count(kind)} differ in ${kind}`);
writeFileSync(join(ROOT, 'target/compare-validate.json'), JSON.stringify(differing, null, 1));
rmSync(work, {recursive: true, force: true});
process.exitCode = differing.length ? 1 : 0;
