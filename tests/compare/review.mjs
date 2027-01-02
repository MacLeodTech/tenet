#!/usr/bin/env node
// Runs today's `render`, `check`, `watch` and `render --views` and the Rust ones on the same designs, and compares
// every file each leaves beside them. Development only, while tenet is being rewritten in Rust.
// Needs `npm ci --prefix tenet`, and the Python the old tool uses (PY).
//   cargo build --release && node tests/compare/review.mjs [--only <text>] [--show <n>] [--seed <n>] [--broken <n>]
import {execFile, spawn} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {filesDiffer, snapshot} from './files.mjs';
import {random} from './random.mjs';
import {CASES} from './review_cases.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {parse, stringify} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const RUST = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const NODE = join(ROOT, 'tenet/bin/tenet.mjs');
const {values} = parseArgs({options: {only: {type: 'string'}, show: {type: 'string', default: '5'}, seed: {type: 'string', default: '1'},
  broken: {type: 'string', default: '120'}}});

const work = mkdtempSync(join(tmpdir(), 'tenet-review-'));
process.env.TENET_CACHE = join(work, 'cache');
for (const folder of ['examples', 'standards', 'controls', 'templates'])
  cpSync(join(ROOT, folder), join(work, folder), {recursive: true});

const next = random(Number(values.seed));
const pick = list => list[Math.floor(next() * list.length)];

const cases = [];
const write = (dir, files) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(resolve(dir, name)), {recursive: true});
    writeFileSync(resolve(dir, name), text);
  }
};
const FOREIGN = /\.(svg|md|json)$/;
/** A folder of its own for a design; an example keeps its place, so that the paths it names still lead somewhere. */
const folder = (name, example, files = {}) => {
  const dir = join(work, 'cases', name.replace(/[^\w-]+/g, '-'), 'examples', example ?? 'case');
  mkdirSync(dir, {recursive: true});
  for (const shared of ['standards', 'controls', 'templates']) cpSync(join(ROOT, shared), join(dir, '../..', shared), {recursive: true});
  if (example) cpSync(join(ROOT, 'examples', example), dir, {recursive: true, filter: from => !FOREIGN.test(from)});
  write(dir, files);
  return dir;
};

// ---- the designs ------------------------------------------------------------------------------------------------------

const designs = [];
for (const entry of readdirSync(join(ROOT, 'examples'), {withFileTypes: true})) {
  if (entry.isDirectory() && existsSync(join(ROOT, 'examples', entry.name, 'design.tenet.yaml')))
    designs.push({name: `example ${entry.name}`, example: entry.name, file: 'design.tenet.yaml'});
  if (entry.isFile() && entry.name.endsWith('.tenet.yaml'))
    designs.push({name: `example ${entry.name}`, file: entry.name, files: {[entry.name]: readFileSync(join(ROOT, 'examples', entry.name), 'utf8')}});
}
for (const c of CASES) if (c.design) designs.push({name: `case ${c.name}`, file: 'design.tenet.yaml', files: {...c.files, 'design.tenet.yaml': c.design}});
// What is beside a design is named after it, and marked with its name.
const journey = CASES.find(c => c.name === 'a journey in each style');
designs.push({name: 'a name with a hyphen', file: 'my-app_v2.tenet.yaml', files: {'my-app_v2.tenet.yaml': journey.design}});

// A name with characters that a marker escapes, unlike the `design` of every other one.
{
  const c = CASES.find(c => c.name === 'a journey in each style');
  designs.push({name: 'case a hyphenated name', file: 'my-app_v2.tenet.yaml', files: {'my-app_v2.tenet.yaml': c.design}});
}

// ---- broken copies ----------------------------------------------------------------------------------------------------

function* slots(value, path = []) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    yield [...path, key];
    yield* slots(child, [...path, key]);
  }
}

const AIMED = ['context', 'flows', 'flow-style', 'zones', 'environments', 'nodes', 'connects', 'title', 'blocks', 'controls'];

/** One thing deleted, replaced, renamed, moved or added, mostly in what the lists and pictures read. */
function broken(data) {
  const copy = structuredClone(data);
  const all = [...slots(copy)];
  const aimed = all.filter(path => AIMED.includes(path[0]));
  const path = pick(next() < 0.8 && aimed.length ? aimed : all);
  if (!path) return copy;
  const holder = path.slice(0, -1).reduce((at, key) => at[key], copy);
  const key = path.at(-1);
  const how = pick(['delete', 'value', 'value', 'value', 'rename', 'twin', 'add']);
  if (how === 'delete') Array.isArray(holder) ? holder.splice(Number(key), 1) : delete holder[key];
  else if (how === 'twin' && Array.isArray(holder)) holder.push(structuredClone(holder[key]));
  else if (how === 'add' && holder[key] && typeof holder[key] === 'object' && !Array.isArray(holder[key]))
    Object.assign(holder[key], pick([{status: 'new'}, {status: 'retiring'}, {area: 'supporting'}, {notes: ['A <note> | `here`']},
      {says: 'Says a great deal about what it does, more than one line can hold'}, {name: 'Same'}, {icon: 'none'}]));
  else if (how === 'rename' && !Array.isArray(holder)) {
    holder[pick([key.slice(1), `${key}s`, key.toUpperCase(), 'a/b', '..', 'ü', 'x'.repeat(80)])] = holder[key];
    delete holder[key];
  } else holder[key] = pick([17, -1, '', 'zzz', null, true, {}, [], {q: 1}, ['zzz'], 'new', 'internet', 'a -> b', '‮<&|`*_']);
  return copy;
}

const sources = designs.flatMap(design => {
  const text = design.files?.[design.file] ?? readFileSync(join(ROOT, 'examples', design.example, design.file), 'utf8');
  try {
    return [{...design, data: parse(text)}];
  } catch {
    return [];
  }
});
for (let i = 0; i < Number(values.broken); i++) {
  const from = pick(sources);
  let data = broken(from.data);
  if (next() < 0.3) data = broken(data);
  // A raw byte order mark inside the text is read past today and refused here: the YAML reader's difference, not
  // one of the files compared.
  const text = stringify(data, {lineWidth: 0}).replaceAll('\uFEFF', '');
  designs.push({...from, name: `broken ${i} of ${from.name}`, files: {...from.files, [from.file]: text}});
}

// ---- running both -----------------------------------------------------------------------------------------------------

for (const design of designs) {
  const dir = folder(design.name, design.example, design.files);
  const add = (what, steps) => cases.push({name: `${design.name}: ${what}`, dir, file: design.file, steps});
  add('render', [['render']]);
  add('check', [['check']]);
  add('views', [['render', '--views']]);
  add('watch', [['watch']]);
  // A design that stops being right after a good run: everything the run left must say so.
  add('then broken', [['render', '--views'], {text: 'nodes: {a: {type: service}}\nconnects: [a -> gone: HTTPS]\n'}, ['render', '--views'], ['check']]);
}

const run = (program, args, cwd) => new Promise(done => execFile(program, args, {cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 28},
  (error, stdout, stderr) => done({code: error ? (error.killed ? 'timed out' : error.code) : 0, stdout, stderr})));

/** `watch` until it has said what it found and its files have stopped changing. */
const once = (program, args, cwd) => new Promise(done => {
  const child = spawn(program, args, {cwd});
  let stdout = '', stderr = '', last = Date.now(), seen = '';
  child.stdout.on('data', d => { stdout += d; last = Date.now(); });
  child.stderr.on('data', d => { stderr += d; last = Date.now(); });
  const started = Date.now();
  const look = setInterval(() => {
    const files = JSON.stringify([...snapshot(cwd)].map(([name, text]) => [name, text.length]));
    if (files !== seen) [seen, last] = [files, Date.now()];
    const answered = stdout.split('\n').length > 2 || stderr;
    if (!(answered && Date.now() - last > 1200) && Date.now() - started < 60_000) return;
    clearInterval(look);
    child.on('exit', () => done({code: 0, stdout, stderr}));
    child.kill();
  }, 100);
});

async function compare({name, dir, file, steps}) {
  const before = snapshot(dir);
  const restore = () => {
    for (const found of readdirSync(dir, {withFileTypes: true}))
      if (found.isFile() && !before.has(found.name)) rmSync(join(dir, found.name));
    for (const [found, text] of before) writeFileSync(join(dir, found), text);
  };
  const results = [];
  for (const [program, first] of [[process.execPath, [NODE]], [RUST, []]]) {
    restore();
    const said = [];
    for (const step of steps) {
      if (step.text !== undefined) writeFileSync(join(dir, file), step.text);
      else said.push(await (step[0] === 'watch' ? once : run)(program, [...first, ...step, file], dir));
    }
    results.push({said, files: snapshot(dir)});
  }
  restore();
  const [old, ours] = results;
  // `watch` says the time of each pass, each tool in its own way.
  for (const s of [...old.said, ...ours.said]) s.stdout = s.stdout.replace(/^\[[\d: APM]+\] /gm, '[time] ');
  const all = r => r.said.map(s => s.stdout + s.stderr).join('');
  const where = `${name} (${dir})`;
  // Where the checker crashed the words differ, so the files are held to one thing: no more passes than today's show.
  const passes = text => text?.split('class="tenet-pass"').length - 1 || 0;
  const passed = [...ours.files].some(([found, text]) => passes(text) > passes(old.files.get(found)));
  if (/Traceback|TypeError|RangeError|URIError|Cannot read prop|is not a function|is not iterable|did not run.*\b\w+Error\b/.test(all(old))) {
    const refused = ours.said.some(s => s.code === 2 || s.code === 1 || /did not run/.test(s.stdout));
    return refused && !passed ? {kind: 'crashed'} : {kind: 'differ', where, differ: [`today's tool crashed; rust: ${all(ours).slice(0, 400)}`]};
  }
  const differ = filesDiffer(old.files, ours.files);
  old.said.forEach((a, i) => {
    const b = ours.said[i];
    if (a.code !== b.code) differ.push(`step ${i + 1}: exit ${a.code}, rust ${b.code}`);
    for (const stream of ['stdout', 'stderr']) if (a[stream] !== b[stream]) {
      const [x, y] = [a[stream], b[stream]].map(t => t.split('\n'));
      differ.push(`step ${i + 1} ${stream}\n      now only:  ${x.filter(l => !y.includes(l)).slice(0, 3).join(' / ').slice(0, 400)}` +
        `\n      rust only: ${y.filter(l => !x.includes(l)).slice(0, 3).join(' / ').slice(0, 400)}`);
    }
  });
  return {kind: differ.length ? 'differ' : ours.said.every(s => s.code === 0) ? 'same' : 'refused', where, differ};
}

// The cases of one design share its folder, so a folder is worked on by one at a time.
const chosen = Map.groupBy(cases.filter(({name}) => !values.only || name.includes(values.only)), c => c.dir);
if (!chosen.size) throw new Error(`no case holds "${values.only}"`);
const queue = [...chosen.values()];
const results = [];
await Promise.all(Array.from({length: 3}, async () => {
  while (queue.length) for (const one of queue.shift()) results.push(await compare(one));
}));
const of = kind => results.filter(r => r.kind === kind).length;
const differ = results.filter(r => r.kind === 'differ');
console.log(`${results.length} runs in ${chosen.size} designs: ${of('same')} passed the same, ${of('refused')} failed the same, ` +
  `${of('crashed')} crashed the old code and are refused, ${differ.length} differ`);
for (const {where, differ: why} of differ.slice(0, Number(values.show))) console.log(`-- ${where}\n   ${why.join('\n   ')}`);
if (!differ.length) rmSync(work, {recursive: true});
else console.log(`kept ${work}`);
process.exitCode = differ.length ? 1 : 0;
