#!/usr/bin/env node
// Installs the unpacked package this file is part of, or removes an install. install.sh and install.ps1 run it.
//   node install.mjs [--uninstall]
import {execFileSync} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync,
  writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const MARK = 'tenet-installer';
const VERSION = /^\d+\.\d+\.\d+/;

// Stays where it is across upgrades, so the command and editor settings that name it do not go stale.
const LAUNCH = `// ${MARK}
import {readFileSync} from 'node:fs';
const version = readFileSync(new URL('current', import.meta.url), 'utf8').trim();
const {main} = await import(new URL(\`versions/\${version}/tenet/src/cli.mjs\`, import.meta.url));
process.exitCode = await main(process.argv.slice(2));
`;

const shimPath = (binDir, platform) => join(binDir, platform === 'win32' ? 'tenet.cmd' : 'tenet');
const ours = file => readFileSync(file, 'utf8').includes(MARK);
const read = file => existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
const remove = path => rmSync(path, {recursive: true, force: true});

function shimText({root, binDir, node, platform}) {
  if (platform !== 'win32') {
    const quote = text => `'${text.replaceAll("'", `'\\''`)}'`;
    return `#!/bin/sh\n# ${MARK}\nnode=${quote(node)}\n[ -x "$node" ] || node=node\nexec "$node" ${quote(join(root, 'launch.mjs'))} "$@"\n`;
  }
  // Paths under the install are written relative to the script: cmd does not read UTF-8 names reliably.
  const from = path => {
    const rel = relative(root, path);
    return rel.startsWith('..') || resolve(path) !== resolve(root, rel)
      ? path.replaceAll('%', '%%') : `%~dp0..${sep}${rel.replaceAll('%', '%%')}`;
  };
  return ['@echo off', `rem ${MARK}`, 'setlocal', `set "NODE_EXE=${from(node)}"`, 'if not exist "%NODE_EXE%" set "NODE_EXE=node"',
    `"%NODE_EXE%" "${from(join(root, 'launch.mjs'))}" %*`, ''].join('\r\n');
}

/** Puts the package in `from` under `root` and points the command at it, once its doctor has passed. */
export function install({from, root, binDir, node, platform}) {
  const {version} = JSON.parse(readFileSync(join(from, 'tenet/package.json'), 'utf8'));
  const shim = shimPath(binDir, platform);
  if (existsSync(shim) && !ours(shim)) {
    throw new Error(`${shim} exists and was not put there by this installer. Move it away, then install again.`);
  }
  const versions = join(root, 'versions');
  const target = join(versions, version);
  const fresh = `${target}.new`;
  mkdirSync(versions, {recursive: true});
  remove(fresh);
  cpSync(from, fresh, {recursive: true});
  try {
    execFileSync(node, [join(fresh, 'tenet/bin/tenet.mjs'), 'doctor'], {encoding: 'utf8', stdio: 'pipe'});
  } catch (error) {
    remove(fresh);
    const said = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() || error.message;
    throw new Error(`tenet ${version} does not work on this machine, so nothing was changed:\n${said}`);
  }
  const previous = read(join(root, 'current'));
  if (existsSync(target)) {   // the same version again: keep the old copy until the new one is in place
    remove(`${target}.old`);
    renameSync(target, `${target}.old`);
  }
  renameSync(fresh, target);
  writeFileSync(join(root, 'launch.mjs'), LAUNCH);
  writeFileSync(join(root, 'current.new'), `${version}\n`);
  renameSync(join(root, 'current.new'), join(root, 'current'));
  mkdirSync(binDir, {recursive: true});
  writeFileSync(shim, shimText({root, binDir, node, platform}));
  chmodSync(shim, 0o755);
  for (const name of readdirSync(versions)) {
    if (VERSION.test(name) && name !== version && name !== previous) remove(join(versions, name));
  }
  return {version, shim, editor: [node, join(root, 'launch.mjs'), 'lsp']};
}

/** Removes only what an install makes: anything else under these folders stays. */
export function uninstall({root, binDir, platform, running = process.execPath}) {
  const shim = shimPath(binDir, platform);
  if (existsSync(shim) && ours(shim)) remove(shim);
  const launch = join(root, 'launch.mjs');
  if (existsSync(launch) && ours(launch)) {
    remove(launch);
    remove(join(root, 'current'));
    for (const [folder, made] of [['versions', VERSION], ['node', /^node-v/]]) {
      const path = join(root, folder);
      if (!existsSync(path)) continue;
      for (const name of readdirSync(path)) {
        // Windows will not delete a program that is running: install.ps1 removes that Node afterwards.
        if (made.test(name) && !(platform === 'win32' && running.startsWith(join(path, name) + sep))) remove(join(path, name));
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
