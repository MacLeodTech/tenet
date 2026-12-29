import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {resolveStandards} from '../src/fetch.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'tenet-fetch-'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {cwd, encoding: 'utf8'}).trim();

/** A standards repo with one commit tagged v1, and a project to use it from. */
function setup() {
  const work = temp();
  git(work, 'init', '-q', '-b', 'main');
  const commit = text => {
    writeFileSync(join(work, 'standards.yaml'), text);
    git(work, 'add', '.');
    git(work, 'commit', '-qm', text);
    git(work, 'tag', '-f', '-a', '-m', 'v', 'v1');
    return git(work, 'rev-parse', 'HEAD');
  };
  const first = commit('one');
  const projectDir = temp();
  const options = {projectDir, cacheDir: temp()};
  const lock = () => JSON.parse(readFileSync(join(projectDir, 'tenet.lock'))).standards;
  const tag = name => git(work, 'tag', '-f', '-a', '-m', 'v', name);
  return {work, commit, tag, first, options, lock, spec: {source: `file://${work}`, version: 'v1'}};
}
const text = result => readFileSync(join(result.dir, 'standards.yaml'), 'utf8');

test('the first fetch locks the commit, later runs work offline', async () => {
  const s = setup();
  const got = await resolveStandards(s.spec, s.options);
  assert.equal(got.commit, s.first);
  assert.equal(text(got), 'one');
  assert.deepEqual(s.lock(), [{...s.spec, commit: s.first}]);
  renameSync(s.work, `${s.work}-gone`);
  assert.deepEqual(await resolveStandards(s.spec, s.options), got);
});

test('a moved tag is an error until the update is asked for', async () => {
  const s = setup();
  await resolveStandards(s.spec, s.options);
  const second = s.commit('two');
  assert.equal((await resolveStandards(s.spec, s.options)).commit, s.first); // cached: stays pinned
  const fresh = {...s.options, cacheDir: temp()};
  await assert.rejects(resolveStandards(s.spec, fresh), /moved/);
  assert.equal(s.lock()[0].commit, s.first);
  const updated = await resolveStandards(s.spec, {...fresh, update: true});
  assert.equal(text(updated), 'two');
  assert.deepEqual(s.lock().map(e => e.commit), [second]);
});

test('nothing cached and nothing to fetch is an error', async () => {
  const s = setup();
  await assert.rejects(resolveStandards({source: `file://${s.work}-none`, version: 'v1'}, s.options), /could not fetch/);
  await assert.rejects(resolveStandards({...s.spec, version: 'v9'}, s.options), /could not fetch/);
  await assert.rejects(resolveStandards({...s.spec, version: 'main'}, s.options), /could not fetch/); // a branch moves
});

test('options cannot be smuggled in', async () => {
  const s = setup();
  for (const spec of [{source: '--upload-pack=x', version: 'v1'}, {...s.spec, version: '-x'},
    {source: 'ext::sh -c id', version: 'v1'}])
    await assert.rejects(resolveStandards(spec, s.options), e => !!e.message, JSON.stringify(spec));
});

test('a plain directory is used as it is, with a warning', async () => {
  const projectDir = temp();
  writeFileSync(join(projectDir, 'standards.yaml'), 'x');
  const got = await resolveStandards({source: '.'}, {projectDir, cacheDir: temp()});
  assert.deepEqual([got.dir, got.commit], [projectDir, null]);
  assert.match(got.warning, /not pinned/);
});

test('a source needs a version', async () => {
  const s = setup();
  await assert.rejects(resolveStandards({source: s.spec.source}, s.options), /version/);
});

test('a relative path to a Git repo is taken from the project', async () => {
  const s = setup();
  const got = await resolveStandards({source: relative(s.options.projectDir, s.work), version: 'v1'}, s.options);
  assert.equal(got.commit, s.first);
});

test('a directory in the project cannot stand in for a remote repository', async () => {
  // Windows allows no ":" in a folder name, so only the last can be set up there.
  for (const source of process.platform === 'win32' ? ['standards']
    : ['git@example.invalid:security/standards.git', 'https://example.invalid/standards.git', 'standards']) {
    const projectDir = temp();
    mkdirSync(join(projectDir, source), {recursive: true});
    writeFileSync(join(projectDir, source, 'standards.yaml'), 'mine');
    await assert.rejects(resolveStandards({source, version: 'v1'}, {projectDir, cacheDir: temp()}), /could not fetch/, source);
  }
});

test("the caller's Git variables, as set in a hook, are not followed", async () => {
  const s = setup();
  const project = temp();
  git(project, 'init', '-q', '-b', 'feature');
  git(project, 'commit', '-qm', 'mine', '--allow-empty');
  const head = git(project, 'rev-parse', 'HEAD');
  process.env.GIT_DIR = join(project, '.git');
  process.env.GIT_INDEX_FILE = join(project, '.git', 'index');
  let got;
  try {
    got = await resolveStandards(s.spec, s.options);
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_INDEX_FILE;
  }
  assert.equal(got.commit, s.first);
  assert.equal(git(project, 'rev-parse', 'HEAD'), head);
  assert.equal(git(project, 'symbolic-ref', '--short', 'HEAD'), 'feature');
  assert.equal(git(project, 'status', '--porcelain'), '');
});

test('a changed cache entry is not used', async () => {
  for (const tamper of [dir => writeFileSync(join(dir, 'standards.yaml'), 'weak'),
    dir => writeFileSync(join(dir, 'extra.json'), '{}')]) {
    const s = setup();
    const {dir} = await resolveStandards(s.spec, s.options);
    tamper(dir);
    const again = await resolveStandards(s.spec, s.options);
    assert.equal(text(again), 'one');
    assert.throws(() => readFileSync(join(again.dir, 'extra.json')));
  }
});

test('a cached copy of another release cannot be chosen by editing the lock', async () => {
  const s = setup();
  await resolveStandards(s.spec, s.options);
  const second = s.commit('two'); // moves v1 as well
  s.tag('v2');
  git(s.work, 'tag', '-f', '-a', '-m', 'v', 'v1', s.first);
  await resolveStandards({...s.spec, version: 'v2'}, s.options);
  const lockFile = join(s.options.projectDir, 'tenet.lock');
  writeFileSync(lockFile, readFileSync(lockFile, 'utf8').replaceAll(s.first, second));
  await assert.rejects(resolveStandards(s.spec, s.options), /moved/);
});

test('designs sharing a folder keep their own pins', async () => {
  const s = setup();
  s.tag('v0');
  await resolveStandards(s.spec, s.options);
  await resolveStandards({...s.spec, version: 'v0'}, s.options);
  assert.deepEqual(s.lock().map(e => e.version), ['v0', 'v1']);
  s.commit('two');
  await assert.rejects(resolveStandards(s.spec, {...s.options, cacheDir: temp()}), /moved/);
});

test('an unreadable lock file is an error, not an empty one', async () => {
  const s = setup();
  for (const content of ['{}', 'nonsense', '{"standards": {}}']) {
    writeFileSync(join(s.options.projectDir, 'tenet.lock'), content);
    await assert.rejects(resolveStandards(s.spec, s.options), /tenet\.lock/, content);
  }
});
