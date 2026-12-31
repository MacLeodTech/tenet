import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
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

// A stand-in for the Node download, its checksum written into a copy of the script.
test('a Node fetched for an install that then fails is not left behind', {skip: win}, () => {
  const dist = temp();
  cpSync(builtDist(), dist, {recursive: true});
  const text = readFileSync(join(dist, script), 'utf8');
  const version = /node_version=([\d.]+)/.exec(text)[1];
  const target = `${process.platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  const name = `node-v${version}-${target}`;
  const from = temp();
  mkdirSync(join(from, `v${version}`));
  mkdirSync(join(from, name, 'bin'), {recursive: true});
  writeFileSync(join(from, name, 'bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  chmodSync(join(from, name, 'bin/node'), 0o755);
  const archive = join(from, `v${version}`, `${name}.tar.gz`);
  assert.equal(spawnSync('tar', ['-czf', archive, name], {cwd: from}).status, 0);
  const sum = createHash('sha256').update(readFileSync(archive)).digest('hex');
  writeFileSync(join(dist, script), text.replace(new RegExp(`(${target}\\) want=)[0-9a-f]{64}`), `$1${sum}`));

  const m = machine({TENET_NODE_FROM: from, TENET_INSTALL_FROM: dist, PY: join(temp(), 'no-python')}, [oldNode()]);
  const r = spawnSync('sh', [join(dist, script)], {env: m.env, encoding: 'utf8'});
  assert.notEqual(r.status, 0);
  assert.match(said(r), /Fetching Node[\s\S]*install Python 3/);
  assert.ok(!existsSync(m.root), said(r));
});

// Edits the real user PATH, so only where the machine is thrown away afterwards.
test('pasted twice into one Windows session it still puts tenet on PATH, and -Uninstall takes it off', {skip: !(win && process.env.CI)}, () => {
  const home = temp();
  const env = {...process.env, LOCALAPPDATA: home, TENET_INSTALL_FROM: builtDist()};
  delete env.TENET_INSTALL_ROOT;
  const file = join(builtDist(), script);
  const bin = "(Join-Path $env:LOCALAPPDATA 'tenet\\bin')";
  const onPath = `((Get-ItemProperty 'HKCU:\\Environment').Path -split ';') -contains ${bin}`;
  const ps = command => spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {env, encoding: 'utf8'});
  const installed = ps(`$ErrorActionPreference = 'Stop'; $s = Get-Content -Raw '${file}'; iex $s; iex $s
    if ($env:TENET_INSTALL_ROOT) { throw 'TENET_INSTALL_ROOT was left set' }
    if (-not (${onPath})) { throw 'not on PATH' }`);
  assert.equal(installed.status, 0, said(installed));
  const removed = ps(`$ErrorActionPreference = 'Stop'; & '${file}' -Uninstall
    if (${onPath}) { throw 'still on PATH' }`);
  assert.equal(removed.status, 0, said(removed));
});

// A real download from nodejs.org, run by the release workflow on each system.
test('with no new enough Node it fetches its own, which runs tenet and is removed again', {skip: !process.env.TENET_TEST_DOWNLOAD}, () => {
  const m = machine({}, [oldNode()]);
  const installed = m.boot();
  assert.equal(installed.status, 0, said(installed));
  assert.match(installed.stdout, /Fetching Node/);
  assert.equal(m.tenet().status, 0, said(m.tenet()));
  const gone = m.boot(uninstallFlag);
  assert.equal(gone.status, 0, said(gone));
  assert.ok(!existsSync(m.root), said(gone));
});

test('uninstall finds the Node tenet was installed with when the one on PATH is now too old', () => {
  const m = machine();
  assert.equal(m.boot().status, 0);
  const key = Object.keys(m.env).find(k => k.toUpperCase() === 'PATH');
  m.env[key] = [oldNode(), m.env[key]].join(delimiter);
  const gone = m.boot(uninstallFlag);
  assert.equal(gone.status, 0, said(gone));
  assert.ok(!existsSync(m.shim) && !existsSync(m.root), said(gone));
});
