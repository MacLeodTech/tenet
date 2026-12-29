import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {delimiter, dirname, join} from 'node:path';
import {builtDist, temp, version} from './dist.mjs';

const win = process.platform === 'win32';
const script = win ? 'install.ps1' : 'install.sh';

/** A home with a space and a letter outside ASCII, and the environment that installs into it. */
function machine(extra = {}, path = [dirname(process.execPath)]) {
  const home = join(temp(), 'ho me é');
  mkdirSync(home, {recursive: true});
  const root = join(home, '.tenet');
  const env = {...process.env, HOME: home, TENET_INSTALL_ROOT: root, TENET_INSTALL_FROM: builtDist(),
    PATH: [...path, process.env.PATH].join(delimiter), ...extra};
  const shim = win ? join(root, 'bin/tenet.cmd') : join(home, '.local/bin/tenet');
  const boot = (...args) => spawnSync(win ? 'powershell' : 'sh',
    [...(win ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : []), join(builtDist(), script), ...args], {env, encoding: 'utf8'});
  const tenet = () => win ? spawnSync(`"${shim}" doctor`, {shell: true, env, encoding: 'utf8'})
    : spawnSync(shim, ['doctor'], {env, encoding: 'utf8'});
  return {home, root, env, shim, boot, tenet};
}
const said = r => `${r.stdout}${r.stderr}`;
const uninstallFlag = win ? '-Uninstall' : '--uninstall';

/** A folder whose `node` is too old, to put first on PATH. */
function oldNode() {
  const dir = temp();
  writeFileSync(join(dir, win ? 'node.cmd' : 'node'), win ? '@echo 18.0.0\r\n' : '#!/bin/sh\necho 18.0.0\n');
  chmodSync(join(dir, win ? 'node.cmd' : 'node'), 0o755);
  return dir;
}

test('the scripts carry the pinned Node checksums', () => {
  for (const name of ['install.sh', 'install.ps1']) {
    const text = readFileSync(join(builtDist(), name), 'utf8');
    assert.doesNotMatch(text, /@NODE_/, name);
    assert.match(text, /[0-9a-f]{64}/, name);
  }
});

test('one script installs, upgrades in place and uninstalls', () => {
  const m = machine();
  const first = m.boot();
  assert.equal(first.status, 0, said(first));
  assert.equal(readFileSync(join(m.root, 'current'), 'utf8').trim(), version());
  assert.equal(m.tenet().status, 0, said(m.tenet()));
  const again = m.boot();
  assert.equal(again.status, 0, said(again));
  const gone = m.boot(uninstallFlag);
  assert.equal(gone.status, 0, said(gone));
  assert.ok(!existsSync(m.shim) && !existsSync(m.root), said(gone));
});

test('an altered download installs nothing and leaves the old install working', () => {
  const m = machine();
  assert.equal(m.boot().status, 0);
  const bad = temp();
  cpSync(builtDist(), bad, {recursive: true});
  appendFileSync(join(bad, 'tenet.tar.gz'), 'x');
  m.env.TENET_INSTALL_FROM = bad;
  const r = m.boot();
  assert.notEqual(r.status, 0);
  assert.match(said(r), /checksum/);
  assert.equal(m.tenet().status, 0);
});

test('without a new enough Node, a Node download that does not match its checksum is refused', () => {
  const from = temp();
  const node = /node_version=([\d.]+)|\$nodeVersion = '([\d.]+)'/.exec(readFileSync(join(builtDist(), script), 'utf8')).slice(1).find(Boolean);
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const system = win ? 'win' : process.platform;
  mkdirSync(join(from, `v${node}`));
  writeFileSync(join(from, `v${node}`, `node-v${node}-${system}-${arch}.${win ? 'zip' : 'tar.gz'}`), 'not Node');
  const m = machine({TENET_NODE_FROM: from}, [oldNode()]);
  const r = m.boot();
  assert.notEqual(r.status, 0);
  assert.match(said(r), /checksum/);
  assert.ok(!existsSync(join(m.root, 'current')) && !existsSync(join(m.root, 'node')));
});
