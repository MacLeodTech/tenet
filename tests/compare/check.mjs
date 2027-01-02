#!/usr/bin/env node
// Runs today's `check` and `compare` and the Rust ones on the same files, and prints every difference.
// Development only, while tenet is being rewritten in Rust. Needs `npm ci --prefix tenet`,
// and the Python the old tool uses (PY).
//   cargo build --release && node tests/compare/check.mjs [--only <text>] [--show <n>] [--seed <n>] [--broken <n>] [--keep]
// Exit code, printed text and every file beside the design must be the same; laid-out pictures are compared by content.
import {execFile, execFileSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {availableParallelism, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {MISTAKES} from '../../examples/azure-claims-platform/mistakes.mjs';
import {filesDiffer, snapshot} from './files.mjs';
import {random} from './random.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {parse, stringify} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const RUST = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const NODE = join(ROOT, 'tenet/bin/tenet.mjs');
const {values} = parseArgs({options: {only: {type: 'string'}, show: {type: 'string', default: '5'}, seed: {type: 'string', default: '1'},
  broken: {type: 'string', default: '120'}, keep: {type: 'boolean'}}});
const NOT_YET = /^tenet: this build does not yet run the pipeline rules of the standards$/;
const STEM = /(\.tenet)?\.ya?ml$/i;

const work = mkdtempSync(join(tmpdir(), 'tenet-check-'));
process.env.TENET_CACHE = join(work, 'cache');
for (const folder of ['examples', 'standards', 'controls', 'templates'])
  cpSync(join(ROOT, folder), join(work, folder), {recursive: true});
execFileSync('git', ['init', '-q'], {cwd: work});

const next = random(Number(values.seed));
const pick = list => list[Math.floor(next() * list.length)];

/** Each case: a folder of its own, the command as run in it, and the design among its arguments. */
const cases = [];
const write = (dir, files) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(resolve(dir, name)), {recursive: true});
    writeFileSync(resolve(dir, name), text);
  }
};
const folder = name => {
  const dir = join(work, 'cases', name.replace(/[^\w-]+/g, '-'), 'repo');
  mkdirSync(dir, {recursive: true});
  return dir;
};
/** Several commands may share a folder: they are run one after another. */
const add = (name, dir, commands) => cases.push({name, dir, commands});

const WAYS = [[], ['--format', 'json'], ['--format=markdown'], ['--strict']];
const ways = args => WAYS.map(way => [...args, ...way]);

// ---- the planted mistakes of the Azure example ------------------------------------------------------------------------

const AZURE = join(ROOT, 'examples/azure-claims-platform');
const azure = name => {
  const dir = folder(name);
  cpSync(AZURE, dir, {recursive: true, filter: from => !from.endsWith('.svg') && !from.endsWith('.architecture.json')});
  const standards = join(dir, 'standards/standards.yaml');
  writeFileSync(standards, readFileSync(standards, 'utf8').replace('../../../controls', join(work, 'controls')));
  return dir;
};
const CHECK = ['check', 'design.tenet.yaml', '--tfshow', 'plan.json', '--kubernetes', 'k8s'];
const TFSHOW = ['compare', 'design.tenet.yaml', '--tfshow', 'plan.json', '--tf-dir', 'infra'];
const KUBE = ['compare', 'design.tenet.yaml', '--kubernetes', 'k8s'];
for (const [id, mistake] of [['none', {plant: () => {}, run: CHECK}], ...Object.entries(MISTAKES)]) {
  const dir = azure(`mistake-${id}`);
  mistake.plant(dir);
  add(`mistake ${id}`, dir, [...ways(mistake.run), CHECK, TFSHOW, KUBE, ['--format', 'json', ...CHECK]]);
}

// ---- every way of writing an accepted quote ---------------------------------------------------------------------------

const HEADER = `-----BEGIN ${'PRIVATE'} KEY-----`;
const LINE = `key = ${HEADER} ;`;
const accepted = JSON.parse(readFileSync(join(ROOT, 'crates/tenet/tests/data/accepted.json'), 'utf8'));
for (const [i, c] of accepted.entries()) {
  if (c.links.length && process.platform === 'win32') continue;
  // The recorded designs with a line a check really reports: a key in a source file.
  const real = text => text.replaceAll('let verify = false; // accepted', LINE).replaceAll('let verify = false; accepted', `k = ${HEADER}`)
    .replaceAll('control: C1', 'control: SEC-SECRET-01').replaceAll('control: "C1"', 'control: SEC-SECRET-01')
    .replaceAll('control":"C1', 'control":"SEC-SECRET-01');
  const design = `${real(c.design)}\ncontrols: [SEC-SECRET-01]\nnodes:\n  api: {type: service}\n`;
  const dir = folder(`accepted-${i}`);
  write(dir, Object.fromEntries([...Object.entries(c.files).map(([name, text]) => [name, real(text)]), ['design.tenet.yaml', design]]));
  add(`accepted: ${c.name}`, dir, [['check', 'design.tenet.yaml'], ['check', 'design.tenet.yaml', '--format', 'json']]);
}

// ---- environments, and standards with and without pipeline rules ------------------------------------------------------

const SHOP = 'services:\n  web:\n    image: nginx:1.27\n    ports: ["443:443"]\n  api:\n    image: api\n  db:\n    image: postgres\n    ports: ["5432:5432"]\n';
{
  const dir = join(work, 'examples/landing-zones');
  write(dir, {'compose.yaml': SHOP.replace(/^  (web|api|db):/gm, '  shop-prod.$1:')});
  add('zones', dir, [['check', 'design.tenet.yaml'], ['compare', 'design.tenet.yaml', '--compose', 'compose.yaml'],
    ...['staging', 'preprod', 'prod', 'nowhere', ''].map(e => ['compare', 'design.tenet.yaml', '--compose', 'compose.yaml', '--environment', e])]);
}
{
  const dir = folder('order-system');
  for (const file of ['order-system.tenet.yaml', 'order-system-standards.tenet.yaml'])
    cpSync(join(ROOT, 'examples', file), join(dir, file));
  for (const shared of ['standards', 'controls', 'templates']) cpSync(join(ROOT, shared), join(dir, '..', shared), {recursive: true});
  write(dir, {'compose.yaml': SHOP, 'nothing.yaml': 'services: {}\n'});
  const design = 'order-system-standards.tenet.yaml';
  add('order system', dir, [...ways(['check', design]), ...ways(['compare', design, '--compose', 'compose.yaml']),
    ['compare', design, '--compose', 'nothing.yaml'], ['compare', design, '--compose', 'gone.yaml'], ['check', design, '--compose', 'gone.yaml'],
    ['check', design, '--repo', 'order-system-nowhere'], ['--repo', '.', 'compare', '--compose', 'compose.yaml', design],
    ['--format', 'json', 'check', design], ['check', design, '--tfshow', 'compose.yaml'], ['compare', design, '--kubernetes', 'compose.yaml'],
    ['check', 'order-system.tenet.yaml'], ['check', design, '--environment', 'prod'], ['compare', design]]);
}
{
  const dir = folder('pipeline-rules');
  const library = join(work, 'controls');
  write(dir, {'compose.yaml': SHOP,
    'standards/standards.yaml': `library: ${library}\nsets:\n  all:\n    - {control: SEC-LOG-01, on: {node-type: service}}\n    - {pipeline: tests, before: production, level: warn}\n`,
    'd.tenet.yaml': 'standards: {source: ./standards, sets: [all]}\nnodes:\n  api: {type: service}\n'});
  add('pipeline rules', dir, [...ways(['check', 'd.tenet.yaml']), ['compare', 'd.tenet.yaml', '--compose', 'compose.yaml']]);
  // A rule that today's tool finds broken: the run here must not pass, nor may its picture.
  const broke = folder('pipeline-broken');
  cpSync(dir, broke, {recursive: true});
  const rules = join(broke, 'standards/standards.yaml');
  writeFileSync(rules, readFileSync(rules, 'utf8').replace('level: warn', 'level: error'));
  write(broke, {'.github/workflows/deploy.yml': 'name: deploy\non: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: ./deploy.sh\n'});
  add('pipeline rules broken', broke, ways(['check', 'd.tenet.yaml']));
}

// ---- the frame of a plan, which random damage to a large plan almost never reaches -------------------------------------

const FRAME = ['values', 'planned_values', 'configuration', 'prior_state', 'planned_values/root_module',
  'planned_values/root_module/resources', 'planned_values/root_module/child_modules', 'prior_state/values',
  'prior_state/values/root_module', 'prior_state/values/root_module/resources', 'prior_state/values/root_module/child_modules',
  'configuration/root_module', 'configuration/root_module/resources', 'configuration/root_module/module_calls'];
for (const path of FRAME) for (const value of [17, null, [], 'x', {}]) {
  const dir = azure(`frame-${path}-${JSON.stringify(value)}`.replaceAll(/["\[\]{}]/g, c => `_${c.charCodeAt(0)}`));
  const plan = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
  const keys = path.split('/');
  const holder = keys.slice(0, -1).reduce((at, key) => (at[key] ??= {}), plan);
  holder[keys.at(-1)] = value;
  write(dir, {'plan.json': JSON.stringify(plan)});
  add(`frame ${path} ${JSON.stringify(value)}`, dir, [CHECK, TFSHOW]);
}

// ---- broken copies ----------------------------------------------------------------------------------------------------

function* slots(value, path = []) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    yield [...path, key];
    yield* slots(child, [...path, key]);
  }
}

/** One thing deleted, replaced, renamed or moved, as in draw.mjs. */
function broken(data) {
  const copy = structuredClone(data);
  const path = pick([...slots(copy)]);
  if (!path) return copy;
  const holder = path.slice(0, -1).reduce((at, key) => at[key], copy);
  const key = path.at(-1);
  const how = pick(['delete', 'value', 'value', 'value', 'rename', 'twin']);
  if (how === 'delete') Array.isArray(holder) ? holder.splice(Number(key), 1) : delete holder[key];
  else if (how === 'twin' && Array.isArray(holder)) holder.push(structuredClone(holder[key]));
  else if (how === 'rename' && !Array.isArray(holder)) {
    holder[pick([key.slice(1), `${key}s`, 'environment', 'controls', 'runtime', '7', 'x'])] = holder[key];
    delete holder[key];
  } else holder[key] = pick([17, -1, '', 'zzz', null, true, {}, [], {q: 1}, ['zzz'], '5432:5432', '0.0.0.0/0', 'Http', false]);
  return copy;
}

const read = file => readFileSync(join(AZURE, file), 'utf8');
const DESIGN = parse(read('design.tenet.yaml'));
const PLAN = JSON.parse(read('plan.json'));
const MANIFESTS = ['claims-api', 'document-api', 'namespace', 'notifier', 'portal'].map(name => `k8s/${name}.yaml`);
const crlf = text => text.replaceAll('\n', '\r\n');
const KINDS = ['design', 'plan', 'manifest', 'compose'];
for (let i = 0; i < Number(values.broken); i++) {
  const kind = KINDS[i % KINDS.length];
  const line = i % 5 === 0 ? crlf : text => text;
  if (kind === 'compose') {
    const dir = folder(`broken-${i}`);
    write(dir, {'d.tenet.yaml': line(readFileSync(join(ROOT, 'examples/order-system.tenet.yaml'), 'utf8')),
      'compose.yaml': line(stringify(broken(parse(SHOP))))});
    add(`broken compose ${i}`, dir, [['check', 'd.tenet.yaml'], ['compare', 'd.tenet.yaml', '--compose', 'compose.yaml', ...pick(WAYS)]]);
    continue;
  }
  const dir = azure(`broken-${i}`);
  if (kind === 'design') write(dir, {'design.tenet.yaml': line(stringify(broken(DESIGN), {lineWidth: 0}))});
  if (kind === 'plan') write(dir, {'plan.json': line(JSON.stringify(broken(broken(PLAN)), null, 1))});
  if (kind === 'manifest') {
    const file = pick(MANIFESTS);
    const documents = read(file).split(/^---$/m).map(parse);
    write(dir, {[file]: line(broken(documents).map(d => stringify(d)).join('---\n'))});
  }
  add(`broken ${kind} ${i}`, dir, [[...CHECK, ...pick(WAYS)], kind === 'manifest' ? KUBE : TFSHOW]);
}

// ---- running both -----------------------------------------------------------------------------------------------------

const run = (program, args, cwd) => new Promise(done => execFile(program, args, {cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 28},
  (error, stdout, stderr) => done({code: error ? (error.killed ? 'timed out' : error.code) : 0, stdout, stderr})));
const BEFORE = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">\n<text x="1" y="1" class="tenet-pass">ok</text>\n</svg>';

async function compare(name, dir, command, i) {
  const design = command.find(a => STEM.test(a) && /(^|\.)tenet\.yaml$/.test(a)) ?? 'design.tenet.yaml';
  const stem = join(dir, design).replace(STEM, '');
  const beside = dirname(join(dir, design));
  const before = snapshot(beside);
  const restore = () => {
    for (const found of readdirSync(beside, {withFileTypes: true}))
      if (found.isFile() && !before.has(found.name)) rmSync(join(beside, found.name));
    for (const [found, text] of before) writeFileSync(join(beside, found), text);
  };
  const results = [];
  for (const [program, args] of [[process.execPath, [NODE, ...command]], [RUST, command]]) {
    restore();
    // A picture from before, for an error to sit its banner on.
    if (i % 5 === 0) for (const file of [`${stem}.svg`, `${stem}.compare.svg`]) writeFileSync(file, BEFORE);
    const result = await run(program, args, dir);
    results.push({...result, files: snapshot(beside)});
  }
  restore();
  const [old, ours] = results;
  const said = `${name}: ${command.join(' ')}`;
  const notYet = ours.stderr.split('\n').filter(line => NOT_YET.test(line));
  const stderr = ours.stderr.split('\n').filter(line => !NOT_YET.test(line)).join('\n');
  // No more passes in any file than today's show.
  const passes = text => text?.split('class="tenet-pass"').length - 1 || 0;
  const passed = [...ours.files].some(([found, text]) => passes(text) > passes(old.files.get(found)));
  // Where the old code crashed, this one must refuse too: say a check did not run, or why it could not, and draw no pass.
  // A Python crash shows as its last lines: "did not run: ... KeyError: 'type'".
  if (/Traceback|TypeError|RangeError|Cannot read prop|is not a function|is not iterable|did not run.*\b\w+Error\b/.test(old.stdout + old.stderr)) {
    if (ours.code === 2 && (/did not run/.test(ours.stdout) || stderr.trim()) && !passed) return {said, dir, kind: 'crashed'};
    return {said, dir, kind: 'differ', differ: [`today's tool crashed; rust exit ${ours.code}: ${(ours.stdout + stderr).slice(0, 500)}`]};
  }
  // Pipeline rules are not run yet, so what they find is missing here. The run must still not pass, nor may a picture.
  if (notYet.some(line => line.includes('pipeline'))) {
    const differ = [...(ours.code === 2 ? [] : [`rust exit ${ours.code}`]), ...([...ours.files].some(([found, text]) => found.endsWith('.svg') && text !== before.get(found) && text !== BEFORE && passes(text)) ? ['a picture says pass'] : [])];
    return {said, dir, kind: differ.length ? 'differ' : 'same', differ};
  }
  // Decided in stage 3d: a plan of a shape Terraform never writes is refused, even where today's tool gets through.
  if (ours.code === 2 && old.code !== 2 && /did not run.*of the plan('s configuration)? (is|are) not (text|a map|a map or a list|a list|a list of names)\b/.test(ours.stdout.replaceAll('\\', '')))
    return {said, dir, kind: 'stricter'};
  const differ = [];
  if (old.code !== ours.code && !(notYet.length && ours.code === 2)) differ.push(`exit ${old.code}, rust ${ours.code}`);
  // The usage texts are each tool's own.
  if (old.stderr.includes('Usage:') && stderr.includes('usage:')) return {said, dir, kind: differ.length ? 'differ' : 'refused', differ};
  for (const stream of ['stdout', 'stderr']) {
    const [a, b] = [old[stream], stream === 'stderr' ? stderr : ours.stdout];
    if (a === b) continue;
    const [x, y] = [a, b].map(t => t.split('\n'));
    differ.push(`${stream}\n      now only:  ${x.filter(l => !y.includes(l)).slice(0, 3).join('\n                 ').slice(0, 600)}` +
      `\n      rust only: ${y.filter(l => !x.includes(l)).slice(0, 3).join('\n                 ').slice(0, 600)}`);
  }
  differ.push(...filesDiffer(old.files, ours.files));
  return {said, dir, kind: differ.length ? 'differ' : ours.code === 0 || notYet.length ? 'same' : 'refused', differ};
}

const chosen = cases.filter(({name}) => !values.only || name.includes(values.only));
if (!chosen.length) throw new Error(`no case holds "${values.only}"`);
const results = [];
let taken = 0, count = 0;
await Promise.all(Array.from({length: Math.max(1, availableParallelism() >> 1)}, async () => {
  while (taken < chosen.length) {
    const {name, dir, commands} = chosen[taken++];
    for (const command of commands) results.push(await compare(name, dir, command, count++));
  }
}));
const of = kind => results.filter(r => r.kind === kind).length;
const differ = results.filter(r => r.kind === 'differ');
console.log(`${results.length} runs in ${chosen.length} cases: ${of('same')} passed the same, ${of('refused')} failed the same, ` +
  `${of('crashed')} crashed the old code and are refused, ${of('stricter')} plan shapes refused here only, ${differ.length} differ`);
for (const {said, dir, differ: why} of differ.slice(0, Number(values.show))) console.log(`-- ${said} (${dir})\n   ${why.join('\n   ')}`);
if (!differ.length && !values.keep) rmSync(work, {recursive: true});
else console.log(`kept ${work}`);
process.exitCode = differ.length ? 1 : 0;
