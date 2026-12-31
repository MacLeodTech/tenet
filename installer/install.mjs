#!/usr/bin/env node
// Installs the unpacked package this file is part of, or removes an install. install.sh and install.ps1 run it.
//   node install.mjs [--uninstall]
import {execFileSync} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync,
  writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter, join, resolve, sep, win32} from 'node:path';
import {fileURLToPath} from 'node:url';

const MARK = 'tenet-installer';
// Put in every folder the installer makes. Only those are replaced or removed: a custom root may hold other folders
// with names like ours (pyenv has versions/3.12.1).
const OWNED = '.tenet-installer';

// Stays where it is across upgrades, so the command and editor settings that name it do not go stale.
const LAUNCH = `// ${MARK}
import {readFileSync} from 'node:fs';
// The Node may have changed since the install (nvm use, a version per project), and an old one fails with a page of errors.
const [major, minor, patch] = process.versions.node.split('.').map(Number);
if (major === 26 ? minor < 15 || minor === 15 && patch < 1 : major < 24) {
  console.error(\`tenet needs Node 24 or later, and this is \${process.versions.node}. Run the installer again.\`);
  process.exitCode = 2;
} else {
  const version = readFileSync(new URL('current', import.meta.url), 'utf8').trim();
  const {main} = await import(new URL(\`versions/\${version}/tenet/src/cli.mjs\`, import.meta.url));
  process.exitCode = await main(process.argv.slice(2));
}
`;

const shimPath = (binDir, platform) => join(binDir, platform === 'win32' ? 'tenet.cmd' : 'tenet');
const ours = file => readFileSync(file, 'utf8').includes(MARK);
const read = file => existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
const remove = path => rmSync(path, {recursive: true, force: true});
const owned = dir => existsSync(join(dir, OWNED));

/** A rename that waits out the moment Windows virus scanners hold on to newly written files. */
function move(from, to, rename) {
  for (let attempt = 1; ; attempt++) {
    try {
      return rename(from, to);
    } catch (error) {
      if (attempt > 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * attempt);
    }
  }
}

export function shimText({root, binDir, node, platform}) {
  if (platform !== 'win32') {
    const quote = text => `'${text.replaceAll("'", `'\\''`)}'`;
    return `#!/bin/sh\n# ${MARK}\nnode=${quote(node)}\n[ -x "$node" ] || node=node\nexec "$node" ${quote(join(root, 'launch.mjs'))} "$@"\n`;
  }
  // Paths under the install are written relative to the script: cmd does not read UTF-8 names reliably.
  const from = path => {
    const rel = win32.relative(root, path);
    // From one drive to another there is no relative path, and `relative` gives the whole one back.
    return rel.startsWith('..') || win32.isAbsolute(rel)
      ? path.replaceAll('%', '%%') : `%~dp0..${win32.sep}${rel.replaceAll('%', '%%')}`;
  };
  return ['@echo off', `rem ${MARK}`, 'setlocal', `set "NODE_EXE=${from(node)}"`, 'if not exist "%NODE_EXE%" set "NODE_EXE=node"',
    `"%NODE_EXE%" "${from(join(root, 'launch.mjs'))}" %*`, ''].join('\r\n');
}

/** fnm's `node` is in a folder made for one shell and removed later, so what it stands for is recorded. */
const lasting = path => path.includes('fnm_multishells') ? realpathSync(path) : path;

/** Puts the package in `from` under `root` and points the command at it, once its doctor has passed. */
export function install({from, root, binDir, node: given, platform, rename = renameSync}) {
  const node = lasting(given);
  const {version} = JSON.parse(readFileSync(join(from, 'tenet/package.json'), 'utf8'));
  const shim = shimPath(binDir, platform);
  if (existsSync(shim) && !ours(shim)) {
    throw new Error(`${shim} exists and was not put there by this installer. Move it away, then install again.`);
  }
  const versions = join(root, 'versions');
  const target = join(versions, version);
  const fresh = `${target}.new`;
  const old = `${target}.old`;
  for (const dir of [target, fresh, old]) {
    if (existsSync(dir) && !owned(dir)) throw new Error(`${dir} exists and was not put there by this installer. Move it away, then install again.`);
  }
  mkdirSync(versions, {recursive: true});
  remove(fresh);
  mkdirSync(fresh);
  writeFileSync(join(fresh, OWNED), '');   // first, so that a copy cut short is still known as ours
  cpSync(from, fresh, {recursive: true});
  try {
    execFileSync(node, [join(fresh, 'tenet/bin/tenet.mjs'), 'doctor'], {encoding: 'utf8', stdio: 'pipe'});
  } catch (error) {
    remove(fresh);
    const said = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() || error.message;
    throw new Error(`tenet ${version} does not work on this machine, so nothing was changed:\n${said}`);
  }
  const previous = read(join(root, 'current'));
  const again = existsSync(target);   // the same version: keep the old copy until the new one is in place
  if (again) {
    remove(old);
    move(target, old, rename);
  }
  try {
    move(fresh, target, rename);
  } catch (error) {
    if (again) move(old, target, rename);
    remove(fresh);
    throw error;
  }
  if (again) remove(old);
  writeFileSync(join(root, 'launch.mjs'), LAUNCH);
  // For uninstall, which may run when the Node on PATH is no longer this one.
  writeFileSync(join(root, 'node-path'), `${node}\n`);
  writeFileSync(join(root, 'current.new'), `${version}\n`);
  renameSync(join(root, 'current.new'), join(root, 'current'));
  mkdirSync(binDir, {recursive: true});
  writeFileSync(shim, shimText({root, binDir, node, platform}));
  chmodSync(shim, 0o755);
  // Installing the current version again is not an upgrade: the one kept from before stays.
  if (previous !== version) {
    for (const name of readdirSync(versions)) {
      if (name !== version && name !== previous && owned(join(versions, name))) remove(join(versions, name));
    }
  }
  return {version, shim, editor: [node, join(root, 'launch.mjs'), 'lsp']};
}

/** Whether `file` is inside `dir`, however either is spelled: Windows has short names, and ignores case. */
function inside(dir, file) {
  const real = path => existsSync(path) ? realpathSync.native(path).toLowerCase() : path.toLowerCase();
  return real(file).startsWith(real(dir) + sep);
}

/** Removes only what an install makes: anything else under these folders stays. */
export function uninstall({root, binDir, platform, running = process.execPath}) {
  const shim = shimPath(binDir, platform);
  if (existsSync(shim) && ours(shim)) remove(shim);
  const launch = join(root, 'launch.mjs');
  if (existsSync(launch) && ours(launch)) {
    remove(launch);
    remove(join(root, 'current'));
    remove(join(root, 'node-path'));
    for (const folder of ['versions', 'node']) {
      const path = join(root, folder);
      if (!existsSync(path)) continue;
      for (const name of readdirSync(path)) {
        // Windows will not delete a program that is running: install.ps1 removes that Node afterwards.
        const dir = join(path, name);
        if (owned(dir) && !(platform === 'win32' && inside(dir, running))) remove(dir);
      }
      if (!readdirSync(path).length) rmdirSync(path);
    }
  }
  for (const path of [join(root, 'bin'), root]) {
    if (existsSync(path) && !readdirSync(path).length) rmdirSync(path);
  }
}

function cli() {
  const platform = process.platform;
  const root = resolve(process.env.TENET_INSTALL_ROOT
    || (platform === 'win32' ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local'), 'tenet') : join(homedir(), '.tenet')));
  const binDir = platform === 'win32' ? join(root, 'bin') : join(homedir(), '.local/bin');
  if (process.argv.includes('--uninstall')) {
    uninstall({root, binDir, platform});
    console.log(`tenet is removed from ${root}`);
    return;
  }
  const done = install({from: fileURLToPath(new URL('..', import.meta.url)), root, binDir, node: process.env.TENET_NODE || process.execPath, platform});
  console.log(`Installed tenet ${done.version}: ${done.shim}`);
  if (platform !== 'win32' && !(process.env.PATH ?? '').split(delimiter).includes(binDir)) {
    console.log(`${binDir} is not on your PATH. Add this line to your shell profile:\n  export PATH="$HOME/.local/bin:$PATH"`);
  }
  console.log(`For the VS Code extension, add to your user settings:\n  "tenet.command": ${JSON.stringify(done.editor)}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    cli();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
