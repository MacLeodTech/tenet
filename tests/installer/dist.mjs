// The built package the installer tests run against: TENET_DIST if given (CI), else one built here.
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const made = [];
process.on('exit', () => made.forEach(dir => rmSync(dir, {recursive: true, force: true})));

export function temp(prefix = 'tenet-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

let dist;
export function builtDist() {
  if (dist) return dist;
  if (process.env.TENET_DIST) return dist = resolve(process.env.TENET_DIST);
  const out = temp('tenet-dist-');
  execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--out', out], {stdio: ['ignore', 'ignore', 'inherit']});
  return dist = out;
}

/** The package unpacked into a fresh folder: the path of its tenet-<version>/. */
export function unpacked() {
  const into = temp();
  execFileSync('tar', ['-xzf', 'tenet.tar.gz', '-C', into], {cwd: builtDist()});
  return join(into, `tenet-${version()}`);
}

export const version = () => JSON.parse(readFileSync(join(ROOT, 'tenet/package.json'), 'utf8')).version;
