// Reads pipeline files as data. Nothing outside the repository is read, and nothing here throws for what a
// repository holds: a file that cannot be read says why.
import {closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, realpathSync} from 'node:fs';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {isAlias, isMap, isSeq, LineCounter, parseAllDocuments, parseDocument, Scalar, visit} from 'yaml';

const LIMIT = 1024 * 1024;
const DEPTH = 10;
export const MAX_JOBS = 500;

export const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const entries = v => isObject(v) ? Object.entries(v) : [];
export const list = v => Array.isArray(v) ? v : [];
export const words = v => [v].flat().filter(x => typeof x === 'string');
export const text = v => typeof v === 'string' ? v : null;
/** The ways YAML and the pipeline systems write no, and yes. */
export const falsy = v => v === false || v === null || (typeof v === 'string' && /^(false|no|off|n|0)?$/i.test(v.trim()));
export const truthy = v => v === true || (typeof v === 'string' && /^(true|yes|on|y|1)$/i.test(v.trim()));
export const MAX_STEPS = 5000;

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
export const safeRef = ref => String(ref).slice(0, 2000).replace(/([a-z][\w+.-]*:\/\/)[^/\s]*@/i, '$1').replace(/[?#].*$/s, '')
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
  // One handle for the checks and the read, so what was checked is what is read. Not blocking: a named pipe
  // opened the ordinary way waits for a writer.
  const file = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(file);
    if (!stat.isFile()) return {why: 'not a file'};
    if (stat.size > LIMIT) return {why: 'over 1 MB'};
    const key = `${real}\0${stat.mtimeMs}\0${stat.size}`;
    if (!cache.has(key)) cache.set(key, read(readFileSync(file, 'utf8')));
    return cache.get(key);
  } finally {
    closeSync(file);
  }
}

function read(source) {
  try {
    let lines = new LineCounter();
    // Azure repeats a `${{ if }}` key, and every system takes the last of two equal keys. Checking for them
    // also takes minutes on a file with very many keys.
    const options = {lineCounter: lines, merge: true, logLevel: 'silent', uniqueKeys: false};
    let doc = parseDocument(source, options);
    // GitLab takes a `spec:` header, a document of its own, before the pipeline.
    if (isMap(doc.contents) && doc.contents.items.length === 1 && doc.has('spec') && /^---/m.test(source)) {
      const [, pipeline, ...more] = parseAllDocuments(source, {...options, lineCounter: new LineCounter()});
      if (pipeline && !more.length) doc = parseAllDocuments(source, {...options, lineCounter: lines = new LineCounter()})[1];
    }
    if (doc.errors.length) throw doc.errors[0];
    // GitLab's `!reference` points elsewhere in the pipeline: it must not read as the list of names it is written as.
    visit(doc, {Seq: (_, node) => node.tag === '!reference' ? new Scalar('!reference') : undefined});
    return {data: doc.toJS({maxAliasCount: 100}), doc, lines, aliases: new Map(), keys: new Map()};
  } catch {
    return {why: 'not valid YAML'};
  }
}

/** The line of the key or item at a path, or of the last part of it that exists. */
function lineAt({doc, lines, aliases, keys}, path) {
  let node = doc.contents;
  let offset = node?.range?.[0] ?? 0;
  for (const key of path) {
    // Finding what an alias stands for reads the whole document, so each is found once.
    if (isAlias(node)) {
      if (!aliases.has(node)) aliases.set(node, node.resolve(doc));
      node = aliases.get(node);
    }
    if (isMap(node)) {
      if (!keys.has(node)) keys.set(node, new Map(node.items.map(p => [String(p.key?.value ?? p.key), p])));
      const pair = keys.get(node).get(String(key));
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

/** The text of a file of the repository, or null when there is none to read. Never one outside it. */
export function readText(repo, path) {
  const found = inside(repo, join(path));
  if (found.why) return null;
  try {
    const file = openSync(found.real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(file);
      return stat.isFile() && stat.size <= LIMIT ? readFileSync(file, 'utf8') : null;
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
}

/** The folder a step runs in: "" for the repository's own, null when the files do not name it. */
export const folderOf = v => v === undefined ? '' : typeof v === 'string' && !/\$[({]/.test(v) ? v : null;

/**
 * `path` is a repository path with "/". `seen` is the files that led here, so a file that includes itself,
 * however far round, is read once.
 */
export function open(repo, path, seen = []) {
  if (seen.includes(path)) return {why: 'includes itself'};
  if (seen.length >= DEPTH) return {why: `more than ${DEPTH} files deep`};
  const found = inside(repo, join(path));
  if (found.why) return found;
  let read;
  try {
    read = parse(found.real);
  } catch {
    return {why: 'could not be read'};
  }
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
