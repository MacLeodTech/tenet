import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), 'tenet-locked-'));
const env = {...process.env, TENET_CACHE: temp()};
const tenet = (...args) => spawnSync(process.execPath, [path('../bin/tenet.mjs'), ...args], {encoding: 'utf8', env});

function project(text) {
  const dir = temp();
  writeFileSync(join(dir, 'x.yaml'), text);
  return {dir, file: join(dir, 'x.yaml'), lock: join(dir, 'tenet.lock')};
}

/** A standards Git repo tagged v1. */
function repository() {
  const dir = temp();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {cwd: dir});
  cpSync(path('../../controls'), join(dir, 'controls'), {recursive: true});
  writeFileSync(join(dir, 'standards.yaml'), 'library: controls\nsets: {s: [{control: SEC-SECRET-01, on: {node-type: system}}]}\n');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  git('tag', 'v1');
  return `file://${dir}`;
}

const node = 'nodes: {a: {type: system, controls: [SEC-SECRET-01]}}\n';

test('--locked passes a design that needs no lock', () => {
  for (const text of [node, `standards: {source: ${path('../../standards')}, sets: [baseline]}\n${node}`]) {
    const p = project(text);
    const r = tenet('render', p.file, '--locked');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!existsSync(p.lock));
  }
});

test('--locked refuses Git standards with no pin, and never writes one', () => {
  const p = project(`standards: {source: ${JSON.stringify(repository())}, version: v1, sets: [s]}\n${node}`);
  const refused = tenet('render', p.file, '--locked');
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /tenet\.lock/);
  assert.ok(!existsSync(p.lock));
  assert.equal(tenet('render', p.file).status, 0);
  const pinned = tenet('render', p.file, '--locked');
  assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
});

test('--locked and --update-standards contradict each other', () => {
  assert.equal(tenet('render', project(node).file, '--locked', '--update-standards').status, 2);
});

test('a project directory of standards is noted, not warned about', () => {
  const p = project(`standards: {source: ${path('../../standards')}, sets: [baseline]}\n${node}`);
  const found = JSON.parse(tenet('render', p.file, '--format', 'json').stdout).filter(f => /directory/.test(f.message));
  assert.deepEqual(found.map(f => f.severity), ['info']);
});
