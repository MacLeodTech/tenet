#!/usr/bin/env node
// Reads YAML files as tenet does today and as the Rust program does, and prints every difference.
// Development only, while tenet is being rewritten in Rust.
//   cargo build --release --examples && node tests/compare/yaml.mjs [--show <n>]
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import {random} from './random.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {LineCounter, parseDocument} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const DUMP = join(ROOT, 'target/release/examples/yaml-dump' + (process.platform === 'win32' ? '.exe' : ''));
const {values} = parseArgs({options: {show: {type: 'string', default: '10'}}});

/** What `read` in yaml-to-calm.mjs gives, without its own two messages. */
function current(text) {
  const counter = new LineCounter();
  const doc = parseDocument(text, {lineCounter: counter, prettyErrors: false, logLevel: 'error'});
  const lineAt = offset => counter.linePos(offset).line;
  if (doc.errors.length) return {error: doc.errors[0].message, line: lineAt(doc.errors[0].pos[0]), syntax: true};
  let data;
  try {
    data = doc.toJS();
  } catch (error) {
    const alias = /\*[^\s,\]}]+/.exec(text);
    return {error: error.message, line: alias ? lineAt(alias.index) : 1};
  }
  const line = path => {
    for (let n = path.length; n >= 0; n--) {
      const node = n ? doc.getIn(path.slice(0, n), true) : doc.contents;
      if (node?.range) return lineAt(node.range[0]);
    }
    return null;
  };
  const keyLine = path => {
    const parent = path.length > 1 ? doc.getIn(path.slice(0, -1), true) : doc.contents;
    const pair = parent?.items?.find(item => String(item.key?.value ?? item.key) === String(path.at(-1)));
    return pair?.key?.range ? lineAt(pair.key.range[0]) : line(path);
  };
  const lines = [];
  const walk = (value, path) => {
    if (value === null || typeof value !== 'object') return;
    const list = Array.isArray(value);
    for (const [key, child] of Object.entries(value)) {
      const next = [...path, list ? Number(key) : key];
      lines.push([next.join('/'), line(next), keyLine(next), list]);
      walk(child, next);
    }
  };
  walk(data, []);
  return JSON.parse(JSON.stringify({data: data ?? null, lines}));
}

/** One small damage to the text. */
function damaged(text, next) {
  const lines = text.split('\n');
  const at = Math.floor(next() * lines.length);
  const pick = list => list[Math.floor(next() * list.length)];
  const column = Math.floor(next() * (lines[at].length + 1));
  const insert = what => lines.splice(at, 1, lines[at].slice(0, column) + what + lines[at].slice(column));
  pick([
    () => lines.splice(at, 1),
    () => lines.splice(at, 0, lines[at]),
    () => lines.splice(at, 1, `  ${lines[at]}`),
    () => lines.splice(at, 1, lines[at].slice(1)),
    () => insert(pick([':', ': ', '- ', '[', ']', '{', '}', '"', "'", '&a ', '*a', '#', ' #', '|', '>', '%', '!', '!!str ', '? ', ', ', '\t', ' ', 'yes', '0o7', '.inf', '~'])),
    () => lines.splice(at, 1, lines[at].slice(0, column)),
    () => lines.splice(at, 0, pick(['---', '...', '<<: *a', '  - a -> b', 'x: &a 1', '1: 2', '? [a]', ': b'])),
  ])();
  return lines.join('\n');
}

const tracked = execFileSync('git', ['ls-files', '*.yaml', '*.yml', '.github/**'], {cwd: ROOT, encoding: 'utf8'})
  .split('\n').filter(f => /\.ya?ml$/.test(f));
const texts = tracked.map(f => [f, readFileSync(join(ROOT, f), 'utf8')]);
const designs = texts.filter(([f]) => f.startsWith('examples/') && !f.includes('/k8s/'));
const next = random(1);
const cases = [...texts, ...texts.map(([f, t]) => [`${f} with CRLF and BOM`, `\uFEFF${t.replace(/\r?\n/g, '\r\n')}`])];
for (let i = 0; i < 4000; i++) {
  const [name, text] = designs[i % designs.length];
  let copy = damaged(text, next);
  if (i % 3 === 0) copy = damaged(copy, next);
  cases.push([`${name} broken ${i}`, copy]);
}

const work = mkdtempSync(join(tmpdir(), 'tenet-yaml-'));
const files = cases.map(([, text], i) => {
  const file = join(work, `${i}.yaml`);
  writeFileSync(file, text);
  return file;
});
const results = [];
for (let i = 0; i < files.length; i += 200)
  results.push(...execFileSync(DUMP, files.slice(i, i + 200), {encoding: 'utf8', maxBuffer: 1 << 28}).trim().split('\n'));

const groups = new Map();
let same = 0, broken = 0, elsewhere = 0, stricter = 0;
cases.forEach(([name, text], i) => {
  const old = current(text), ours = JSON.parse(results[i]);
  const {syntax, ...expected} = old;
  if (isDeepStrictEqual(expected, ours)) return same++;
  // Broken YAML may be worded, and placed, better than before: the owner's call. It must still be refused.
  if (syntax && ours.error) return ours.line === old.line ? broken++ : elsewhere++;
  // On purpose: a list or a map as a key means nothing in a design.
  // Also on purpose: infinity and not-a-number cannot be written out.
  if (ours.error === 'a number must be finite') return stricter++;
  if (ours.error === 'a key must be plain text' || (ours.error && /^\? /m.test(text))) return stricter++;
  const kind = 'error' in old ? ('error' in ours ? 'line differs' : 'ours reads what tenet refuses')
    : 'error' in ours ? 'ours refuses what tenet reads' : isDeepStrictEqual(old.data, ours.data) ? 'lines differ' : 'data differs';
  const list = groups.get(kind) ?? [];
  list.push({name, i, old: expected, ours});
  groups.set(kind, list);
});
console.log(`${cases.length} cases: ${same} the same; broken and refused by both: ${broken} on the same line, ` +
  `${elsewhere} on another; ${stricter} refused for an odd key that was read before`);
for (const [kind, list] of groups) {
  console.log(`\n== ${kind}: ${list.length}`);
  for (const {name, i, old, ours} of list.slice(0, Number(values.show))) {
    let detail = [old, ours];
    if (old.lines && ours.lines) detail = [old.lines, ours.lines].map((all, n) =>
      all.filter(row => !(n ? old : ours).lines.some(other => isDeepStrictEqual(row, other))).slice(0, 4));
    console.log(`-- ${name} (${files[i]})\n   now:  ${JSON.stringify(detail[0]).slice(0, 300)}\n   rust: ${JSON.stringify(detail[1]).slice(0, 300)}`);
  }
}
if (!groups.size) rmSync(work, {recursive: true});
process.exitCode = groups.size ? 1 : 0;
