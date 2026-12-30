import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {MANIFEST} from './standards.mjs';
import {writeOwn} from './write.mjs';

const CACHE = join(homedir(), '.cache', 'tenet', 'standards');
const TIMEOUT_MS = 60_000;
/** No remote helpers that run commands, no symlinks out of the checkout, files exactly as committed. */
const SAFE = ['-c', 'protocol.ext.allow=never', '-c', 'core.symlinks=false', '-c', 'core.autocrlf=false',
  '-c', 'core.fsmonitor=false'];
/** A Git hook sets these; followed, they would point these commands at the user's own repository. */
const OWN_REPOSITORY = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];

export const git = (cwd, ...args) => new Promise((done, fail) => {
  const env = {...process.env, GIT_TERMINAL_PROMPT: '0'};
  for (const name of OWN_REPOSITORY) delete env[name];
  execFile('git', [...SAFE, ...args], {cwd, env, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024},
    (error, stdout, stderr) => error ? fail(new Error(stderr.trim() || error.message)) : done(stdout.trim()));
});

/** The pins in tenet.lock: one for each source and version used by a design in the folder. */
function readLock(file) {
  if (!existsSync(file)) return [];
  let pins;
  try {
    pins = JSON.parse(readFileSync(file, 'utf8')).standards;
  } catch {
    pins = null;
  }
  if (!Array.isArray(pins)) throw new Error(`${file} is not a lock file tenet wrote; restore it, or delete it to pin again`);
  return pins;
}

/** A cache entry is used only while it is still exactly the commit it is named after. */
async function intact(dir, commit) {
  if (!existsSync(join(dir, '.git'))) return false; // without this Git would answer for a repository around it
  const own = ['--git-dir', join(dir, '.git'), '--work-tree', dir];
  try {
    return await git(dir, ...own, 'rev-parse', 'HEAD') === commit &&
      await git(dir, ...own, 'status', '--porcelain', '--ignored', '--untracked-files=all') === '';
  } catch {
    return false;
  }
}

/** Fetch one tag into the cache, under the commit it points at. */
async function fetchTag(from, source, version, entries) {
  mkdirSync(entries, {recursive: true});
  const temp = mkdtempSync(join(entries, '.fetch-'));
  try {
    await git(temp, 'init', '-q');
    await git(temp, 'fetch', '-q', '--depth', '1', '--', from, `refs/tags/${version}`);
    const commit = await git(temp, 'rev-parse', 'FETCH_HEAD^{commit}');
    await git(temp, 'checkout', '-q', commit);
    const dir = join(entries, commit);
    if (!await intact(dir, commit)) {
      rmSync(dir, {recursive: true, force: true});
      renameSync(temp, dir);
    }
    return {dir, commit};
  } catch (error) {
    throw new Error(`could not fetch tag ${version} of ${source}: ${error.message}`);
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

/**
 * Find the standards a design names. The commit behind a tag is recorded in tenet.lock beside the design
 * and a different one is refused, unless `update` is set.
 */
export async function resolveStandards({source, version}, {projectDir, cacheDir = CACHE, update = false, locked: frozen = false, offline = false,
  what = 'standards', holds = path => existsSync(join(path, MANIFEST))}) {
  if (source.startsWith('-') || String(version).startsWith('-'))
    throw new Error(`a ${what} source or version cannot start with "-"`);
  // Only a source written as a path is looked for on disk. Otherwise a folder named like a URL would replace it.
  const written = process.platform === 'win32' ? /^(\.{1,2}($|[\\/])|\/|[a-z]:[\\/])/i : /^(\.{1,2}($|\/)|\/)/;
  const path = written.test(source) ? resolve(projectDir, source) : null;
  if (path && holds(path) && !existsSync(join(path, '.git')))
    return {dir: path, commit: null, warning: `${what} read from the directory ${source}: not pinned to a version`};
  if (!version) throw new Error(`the ${what} from ${source} need a version (a Git tag), or a path starting with "./" to a folder`);

  const lockFile = join(projectDir, 'tenet.lock');
  const pins = readLock(lockFile);
  const same = pin => pin.source === source && pin.version === version;
  const locked = update ? null : pins.find(same)?.commit;
  if (frozen && !locked)
    throw new Error(`${lockFile} has no pin for ${version} of ${source}: run tenet without --locked and commit the file`);
  // Kept apart by source and version, so a lock edit cannot pick up some other cached release.
  const entries = join(cacheDir, createHash('sha256').update(JSON.stringify([source, version])).digest('hex').slice(0, 16));
  if (/^[0-9a-f]{40,64}$/.test(locked) && await intact(join(entries, locked), locked))
    return {dir: join(entries, locked), commit: locked};

  if (offline)   // nothing is contacted, and tenet.lock is left as it is
    throw Object.assign(new Error(`${what} not fetched, run \`tenet check\` once`), {name: 'Offline'});

  const found = await fetchTag(path ?? source, source, version, entries);
  if (locked && locked !== found.commit)
    throw new Error(`tag ${version} of ${source} has moved: tenet.lock has ${locked}, the tag is now ${found.commit}. ` +
      `If that is expected, run again with ${what === 'approved design' ? '--update-approval' : '--update-standards'}.`);
  const next = [...pins.filter(pin => !same(pin)), {source, version, commit: found.commit}]
    .sort((a, b) => `${a.source} ${a.version}`.localeCompare(`${b.source} ${b.version}`));
  // --locked reads the pins and writes nothing.
  if (!frozen) writeOwn(lockFile, `${JSON.stringify({standards: next}, null, 2)}\n`);
  return found;
}
