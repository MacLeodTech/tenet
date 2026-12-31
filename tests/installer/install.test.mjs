import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync} from 'node:fs';
import {basename, delimiter, dirname, join} from 'node:path';
import {temp, unpacked, version} from './dist.mjs';
import {install, shimText, uninstall} from '../../installer/install.mjs';

const win = process.platform === 'win32';
const from = unpacked();
const node = process.execPath;

/** A place to install into, with a space and a letter outside ASCII in its path. */
function place() {
  const base = join(temp(), 'ro ot é');
  const root = join(base, 'tenet');
  const binDir = win ? join(root, 'bin') : join(base, 'bin');
  return {root, binDir, node, platform: process.platform};
}
const run = (shim, args, env = process.env) => win
  ? spawnSync(`"${shim}" ${args.join(' ')}`, {shell: true, encoding: 'utf8', env})
  : spawnSync(shim, args, {encoding: 'utf8', env});

/** The package as a later release would be. */
function release(number, cli) {
  const dir = join(temp(), `tenet-${number}`);
  cpSync(from, dir, {recursive: true});
  const file = join(dir, 'tenet/package.json');
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, 'utf8')), version: number}));
  if (cli) writeFileSync(join(dir, 'tenet/src/cli.mjs'), cli);
  return dir;
}

test('the package carries the installer', () => assert.ok(existsSync(join(from, 'installer/install.mjs'))));

test('a fresh install gives a tenet command that runs', () => {
  const where = place();
  const done = install({from, ...where});
  assert.equal(done.version, version());
  const r = run(done.shim, ['doctor']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /OK\s+PyYAML/);
  assert.deepEqual(done.editor, [node, join(where.root, 'launch.mjs'), 'lsp']);
});

test('an upgrade switches over and keeps only the previous version', () => {
  const where = place();
  install({from, ...where});
  install({from: release('9.0.0'), ...where});
  assert.equal(readFileSync(join(where.root, 'current'), 'utf8').trim(), '9.0.0');
  assert.deepEqual(readdirSync(join(where.root, 'versions')).sort(), [version(), '9.0.0']);
  install({from: release('9.1.0'), ...where});
  assert.deepEqual(readdirSync(join(where.root, 'versions')).sort(), ['9.0.0', '9.1.0']);
});

test('installing the same version again keeps the previous one', () => {
  const where = place();
  install({from, ...where});
  const next = release('9.0.0');
  install({from: next, ...where});
  install({from: next, ...where});
  assert.deepEqual(readdirSync(join(where.root, 'versions')).sort(), [version(), '9.0.0']);
});

test('a version whose doctor fails is not switched to', () => {
  const where = place();
  const done = install({from, ...where});
  const broken = release('9.0.0', "export async function main() { console.log('broken here'); return 1; }\n");
  assert.throws(() => install({from: broken, ...where}), /broken here/);
  assert.equal(readFileSync(join(where.root, 'current'), 'utf8').trim(), version());
  assert.deepEqual(readdirSync(join(where.root, 'versions')), [version()]);
  assert.equal(run(done.shim, ['doctor']).status, 0);
});

test('without Python nothing is installed and Python 3 is asked for', () => {
  const where = place();
  const before = process.env.PY;
  process.env.PY = join(temp(), 'no-python');
  try {
    assert.throws(() => install({from, ...where}), /install Python 3/);
  } finally {
    if (before === undefined) delete process.env.PY; else process.env.PY = before;
  }
  assert.ok(!existsSync(join(where.root, 'current')));
  assert.ok(!existsSync(join(where.binDir, win ? 'tenet.cmd' : 'tenet')));
});

test('the command still runs after the Node it was installed with is gone', () => {
  const where = place();
  const {shim} = install({from, ...where});
  const text = readFileSync(shim, 'utf8');
  assert.ok(text.includes(node));
  writeFileSync(shim, text.replace(node, join(temp(), 'gone', 'node')));
  const r = run(shim, ['doctor'], {...process.env, PATH: `${dirname(node)}${delimiter}${process.env.PATH}`});
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a tenet command that is not ours is left alone', () => {
  const where = place();
  mkdirSync(where.binDir, {recursive: true});
  const theirs = join(where.binDir, win ? 'tenet.cmd' : 'tenet');
  writeFileSync(theirs, 'something else\n');
  assert.throws(() => install({from, ...where}), /not put there by this installer/);
  assert.equal(readFileSync(theirs, 'utf8'), 'something else\n');
  uninstall(where);
  assert.ok(existsSync(theirs));
});

test('uninstall removes what was installed and nothing else', () => {
  const where = place();
  const {shim} = install({from, ...where});
  writeFileSync(join(where.binDir, 'other'), 'keep');
  writeFileSync(join(where.root, 'notes.txt'), 'keep');
  uninstall(where);
  assert.ok(!existsSync(shim));
  assert.deepEqual(readdirSync(where.root).filter(n => n !== 'bin'), ['notes.txt']);
  assert.ok(existsSync(join(where.binDir, 'other')));
});

test('on Windows the Node that is doing the uninstall is left for the script to remove', () => {
  const root = join(temp(), 'tenet');
  mkdirSync(join(root, 'node/node-v1'), {recursive: true});
  mkdirSync(join(root, 'versions/1.0.0'), {recursive: true});
  writeFileSync(join(root, 'launch.mjs'), '// tenet-installer\n');
  writeFileSync(join(root, 'node/node-v1/node.exe'), '');
  writeFileSync(join(root, 'node/node-v1/.tenet-installer'), '');
  writeFileSync(join(root, 'versions/1.0.0/.tenet-installer'), '');
  uninstall({root, binDir: join(root, 'bin'), platform: 'win32', running: join(root, 'node/node-v1/node.exe')});
  assert.ok(existsSync(join(root, 'node/node-v1/node.exe')));
  assert.ok(!existsSync(join(root, 'versions')) && !existsSync(join(root, 'launch.mjs')));
});

test('a Node too old to run tenet gets one line saying so', () => {
  const where = place();
  const {shim} = install({from, ...where});
  const older = 'data:text/javascript,Object.defineProperty(process.versions,%22node%22,{value:%2218.20.4%22})';
  const r = run(shim, ['doctor'], {...process.env, NODE_OPTIONS: `--import=${older}`});
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /^tenet needs Node 24 or later, and this is 18\.20\.4\. Run the installer again\.\s*$/);
});

test('folders that only look like ours are neither installed over nor removed', () => {
  const where = place();
  const theirs = ['versions/3.12.1', 'node/node-v18.0.0'].map(path => join(where.root, path, 'mine'));
  for (const file of theirs) {
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, 'keep');
  }
  install({from, ...where});
  install({from: release('9.0.0'), ...where});
  install({from: release('9.1.0'), ...where});
  uninstall(where);
  for (const file of theirs) assert.ok(existsSync(file), file);
});

test('a folder of theirs with the same version number stops the install', () => {
  const where = place();
  mkdirSync(join(where.root, 'versions', version()), {recursive: true});
  writeFileSync(join(where.root, 'versions', version(), 'mine'), 'keep');
  assert.throws(() => install({from, ...where}), /not put there by this installer/);
  assert.ok(existsSync(join(where.root, 'versions', version(), 'mine')));
});

test('a reinstall that cannot be moved into place leaves the old one running', () => {
  const where = place();
  const {shim} = install({from, ...where});
  const rename = (a, b) => {
    if (a.endsWith('.new') && !b.endsWith('current')) throw Object.assign(new Error('EPERM: held by a scanner'), {code: 'EPERM'});
    renameSync(a, b);
  };
  assert.throws(() => install({from, ...where, rename}), /held by a scanner/);
  assert.equal(run(shim, ['doctor']).status, 0);
});

test('the running Node is left even when its path is spelled another way', () => {
  const root = join(temp(), 'tenet');
  const dir = join(root, 'node/node-v1');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(root, 'launch.mjs'), '// tenet-installer\n');
  writeFileSync(join(dir, '.tenet-installer'), '');
  writeFileSync(join(dir, 'node.exe'), '');
  const alias = join(temp(), 'alias');   // as RUNNER~1 is to the long name on Windows
  symlinkSync(root, alias, 'junction');
  uninstall({root, binDir: join(root, 'bin'), platform: 'win32', running: join(alias, 'node/node-v1/node.exe')});
  assert.ok(existsSync(join(dir, 'node.exe')));
});

// fnm puts `node` in a folder it makes for each shell and removes later.
test('a Node in a folder fnm made for one session is recorded where it really is', () => {
  const shells = join(temp(), 'fnm_multishells');
  mkdirSync(shells);
  symlinkSync(dirname(process.execPath), join(shells, '12_34'), 'junction');
  const node = join(shells, '12_34', basename(process.execPath));
  const done = install({from, ...place(), node});
  assert.equal(done.editor[0], realpathSync(node));
  assert.ok(!readFileSync(done.shim, 'utf8').includes('fnm_multishells'));
});

// Path rules are Windows' own here, so this holds on any system the tests run on.
test('the Windows command names a Node on another drive by its full path', () => {
  const root = 'D:\\tools\\tenet';
  const line = node => shimText({root, binDir: `${root}\\bin`, node, platform: 'win32'}).split('\r\n').find(l => l.startsWith('set "NODE_EXE='));
  assert.equal(line('C:\\node\\node.exe'), 'set "NODE_EXE=C:\\node\\node.exe"');
  assert.equal(line(`${root}\\node\\v24\\node.exe`), 'set "NODE_EXE=%~dp0..\\node\\v24\\node.exe"');
});
