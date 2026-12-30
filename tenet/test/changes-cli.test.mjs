import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const approved = design();
/** A project whose design names the approved folder. */
const project = (edit = text => text, path = 'design.tenet.yaml') => design(text =>
  `${typeof edit === 'function' ? edit(text) : text.replace(...edit)}approved: {source: ${JSON.stringify(dirname(approved))}, design: ${path}}\n`);
const tenet = (file, ...args) => spawnSync(process.execPath, [bin, 'diff', file, ...args], {cwd: dirname(file), encoding: 'utf8'});
const beside = (file, name) => join(dirname(file), name);
const list = file => readFileSync(beside(file, 'design.changes.md'), 'utf8');

test('one argument compares with the named approval and passes when nothing changed', () => {
  const file = project();
  const r = tenet(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(list(file), /^<!--tenet-changes design-->/);
  assert.match(list(file), /not pinned/);
  assert.match(list(file), /## Security controls removed or weakened\n\nNone\./);
});

test('a noted change exits 0', () => {
  const file = project(['title: Zoned shop', 'title: Zoned shopfront']);
  const r = tenet(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(list(file), /## Noted only\n\n\| Change[\s\S]*Zoned shopfront/);
});

test('a change the board must see exits 1 and is listed under its group', () => {
  const file = project(['  inner: {type: network, guards: [dmz, app]}\n', '']);
  const r = tenet(file);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\[security\].*inner/);
  assert.match(list(file).split('## Other changes')[0], /firewall 'inner' is approved but gone/);
  assert.match(readFileSync(beside(file, 'design.diff.svg'), 'utf8'), /<svg/);
});

test('json output carries the group and the control', () => {
  const found = JSON.parse(tenet(project(['SEC-ZONE-03, ', '']), '--format', 'json').stdout).filter(f => f.group === 'security');
  assert.deepEqual(found.map(f => [f.severity, f.control]), [['error', 'SEC-ZONE-03']]);
});

test('a design naming no approval needs two files', () => {
  const r = tenet(design());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /names no approved design/);
  assert.equal(tenet(approved, design()).status, 0);
});

test('an approval that cannot be read exits 2 and marks the old list and picture out of date', () => {
  const file = project();
  assert.equal(tenet(file).status, 0);
  writeFileSync(file, readFileSync(file, 'utf8').replace('design: design.tenet.yaml', 'design: gone.tenet.yaml'));
  assert.equal(tenet(file).status, 2);
  assert.match(list(file), /# Out of date/);
  assert.doesNotMatch(list(file), /Noted only|None\./);
  assert.match(readFileSync(beside(file, 'design.diff.svg'), 'utf8'), /tenet-banner/);
  // A design that cannot be read at all is no pass either.
  writeFileSync(file, 'nodes: [');
  assert.equal(tenet(file).status, 2);
});

test('a hand-written change list is left alone', () => {
  const file = project();
  writeFileSync(beside(file, 'design.changes.md'), 'mine\n');
  const r = tenet(file);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /was not written by tenet/);
  assert.equal(list(file), 'mine\n');
});

test('a failed diff of two files leaves the approved one\'s own outputs alone', () => {
  const spoiled = design();
  spawnSync(process.execPath, [bin, 'render', spoiled]);
  const before = readFileSync(beside(spoiled, 'design.crossings.md'), 'utf8');
  const broken = design(() => 'nodes: [');
  assert.equal(tenet(spoiled, broken).status, 2);
  assert.equal(readFileSync(beside(spoiled, 'design.crossings.md'), 'utf8'), before);
});
