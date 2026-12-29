// Reads pipeline files as data. Nothing outside the repository is read, and nothing here throws for what a
// repository holds: a file that cannot be read says why.
import {readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {isAlias, isMap, isSeq, LineCounter, parseDocument, Scalar, visit} from 'yaml';

const LIMIT = 1024 * 1024;
const DEPTH = 10;
export const MAX_JOBS = 500;

export const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const entries = v => isObject(v) ? Object.entries(v) : [];
export const list = v => Array.isArray(v) ? v : [];
export const words = v => [v].flat().filter(x => typeof x === 'string');
export const text = v => typeof v === 'string' ? v : null;

const outside = path => path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path);
/** The real path, or null when it is missing or leads out of the repository. */
function inside(repo, path) {
  const full = resolve(repo, path);
  if (outside(relative(resolve(repo), full))) return {why: 'outside the repository'};
  try {
    const real = realpathSync(full);
    return outside(relative(realpathSync(repo), real)) ? {why: 'outside the repository'} : {real};
  } catch {
    return {why: 'no such file'};
  }
}

/** A reference as it may be written down: no credentials and no query, which can carry a token. */
export const safeRef = ref => String(ref).replace(/([a-z][\w+.-]*:\/\/)[^/\s]*@/i, '$1').replace(/[?#].*$/s, '')
  .replace(/\s+/g, ' ').slice(0, 200);

/** The YAML files of a folder, as repository paths. A folder that is absent has none. */
export function listYaml(repo, folder) {
  const found = inside(repo, folder);
  if (found.why) return found.why === 'no such file' ? {files: []} : {files: [], why: found.why};
  try {
    return {files: readdirSync(found.real).filter(name => /\.ya?ml$/i.test(name)).sort().map(name => `${folder}/${name}`)};
  } catch {
    return {files: []};
  }
}

const cache = new Map();

function parse(real) {
  const stat = statSync(real);
  if (!stat.isFile()) return {why: 'not a file'};
  if (stat.size > LIMIT) return {why: 'over 1 MB'};
  const key = `${real}\0${stat.mtimeMs}\0${stat.size}`;
  if (!cache.has(key)) {
    let read;
    try {
      const lines = new LineCounter();
      const doc = parseDocument(readFileSync(real, 'utf8'), {lineCounter: lines, merge: true, logLevel: 'silent'});
      // Azure repeats a `${{ if }}` key, and every system takes the last of two equal keys.
      if (doc.errors.some(e => e.code !== 'DUPLICATE_KEY')) throw doc.errors[0];
      // GitLab's `!reference` points elsewhere in the pipeline: it must not read as the list of names it is written as.
      visit(doc, {Seq: (_, node) => node.tag === '!reference' ? new Scalar('!reference') : undefined});
      read = {data: doc.toJS({maxAliasCount: 100}), doc, lines};
    } catch {
      read = {why: 'not valid YAML'};
    }
    cache.set(key, read);
  }
  return cache.get(key);
}

/** The line of the key or item at a path, or of the last part of it that exists. */
function lineAt({doc, lines}, path) {
  let node = doc.contents;
  let offset = node?.range?.[0] ?? 0;
  for (const key of path) {
    if (isAlias(node)) node = node.resolve(doc);
    if (isMap(node)) {
      const pair = node.items.findLast(p => String(p.key?.value ?? p.key) === String(key));
      if (!pair) break;
      offset = pair.key?.range?.[0] ?? offset;
      node = pair.value;
    } else if (isSeq(node) && node.items[key]) {
      node = node.items[key];
      offset = node.range?.[0] ?? offset;
    } else break;
  }
  return lines.linePos(offset).line;
}

/**
 * `path` is a repository path with "/". `seen` is the files that led here, so a file that includes itself,
 * however far round, is read once.
 */
export function open(repo, path, seen = []) {
  if (seen.includes(path)) return {why: 'includes itself'};
  if (seen.length >= DEPTH) return {why: `more than ${DEPTH} files deep`};
  const found = inside(repo, join(path));
  if (found.why) return found;
  const read = parse(found.real);
  return read.why ? read : {data: read.data, lineOf: (...at) => lineAt(read, at)};
}

/** Collects what was not read, each thing once. */
export function notes() {
  const found = new Map();
  return {
    add(file, line, ref, why) {
      const note = {file, line, ref: safeRef(ref), why};
      found.set(JSON.stringify(note), note);
    },
    all: () => [...found.values()],
  };
}
