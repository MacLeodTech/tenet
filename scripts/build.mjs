#!/usr/bin/env node
// Builds the release files: one package for every system, and its checksum.
//   node scripts/build.mjs [--out dist]
// Needs Node, npm, tar and the network (npm and PyPI).
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFileSync(join(ROOT, path), 'utf8');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Dependencies of the calm CLI that tenet never reaches. tests/installer fails if that stops being true.
const UNUSED = ['@esbuild', 'esbuild', '@mermaid-js', 'mermaid', 'playwright-core', 'cytoscape', 'cytoscape-fcose',
  'cytoscape-cose-bilkent', 'katex', 'es-toolkit'];

/** What must not be in a package that serves every system: compiled files, and links, which Windows cannot unpack. */
function assertPortable(dir) {
  for (const entry of readdirSync(dir, {withFileTypes: true, recursive: true})) {
    if (entry.isSymbolicLink() || entry.name.endsWith('.node')) {
      throw new Error(`not portable: ${join(entry.parentPath, entry.name)}`);
    }
  }
}

function removeBins(dir) {
  for (const entry of readdirSync(dir, {withFileTypes: true, recursive: true})) {
    if (entry.name === '.bin' && entry.isDirectory()) rmSync(join(entry.parentPath, entry.name), {recursive: true, force: true});
  }
}

async function addPyYaml(pin, tools, scratch) {
  const response = await fetch(pin.url);
  if (!response.ok) throw new Error(`${pin.url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== pin.sha256) throw new Error(`PyYAML ${pin.version}: the download does not match scripts/pins.json`);
  const name = basename(new URL(pin.url).pathname);
  writeFileSync(join(scratch, name), bytes);
  execFileSync('tar', ['-xzf', name], {cwd: scratch});
  const source = join(scratch, name.replace(/\.tar\.gz$/, ''));
  cpSync(join(source, 'lib/yaml'), join(tools, 'yaml'), {recursive: true});
  cpSync(join(source, 'LICENSE'), join(tools, 'yaml/LICENSE'));
}

/** An install script with the pinned Node version and checksums written into it. */
function filled(template, node) {
  let text = read(template).replaceAll('@NODE_VERSION@', node.version);
  for (const [platform, hash] of Object.entries(node.sha256)) {
    text = text.replaceAll(`@NODE_SHA_${platform.toUpperCase().replace('-', '_')}@`, hash);
  }
  if (text.includes('@NODE_')) throw new Error(`${template}: scripts/pins.json does not fill every @NODE_ mark`);
  return text;
}

export async function build(out) {
  const pins = JSON.parse(read('scripts/pins.json'));
  const {version} = JSON.parse(read('tenet/package.json'));
  const scratch = mkdtempSync(join(tmpdir(), 'tenet-build-'));
  try {
    const top = `tenet-${version}`;
    const stage = join(scratch, top);
    const copy = (path, filter) => cpSync(join(ROOT, path), join(stage, path), {recursive: true, filter});
    mkdirSync(stage);
    for (const path of ['tenet/bin', 'tenet/src', 'tenet/schema', 'tenet/vendor', 'tenet/package.json',
      'tenet/package-lock.json', 'controls', 'LICENSE', 'NOTICE']) copy(path, from => basename(from) !== '__pycache__');
    mkdirSync(join(stage, 'tools'));
    for (const name of readdirSync(join(ROOT, 'tools')).filter(n => n.endsWith('.py'))) copy(`tools/${name}`);
    if (existsSync(join(ROOT, 'installer/install.mjs'))) copy('installer/install.mjs');

    execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      {cwd: join(stage, 'tenet'), stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32'});
    for (const name of UNUSED) rmSync(join(stage, 'tenet/node_modules', name), {recursive: true, force: true});
    removeBins(join(stage, 'tenet/node_modules'));
    await addPyYaml(pins.pyyaml, join(stage, 'tools'), scratch);
    assertPortable(stage);

    mkdirSync(out, {recursive: true});
    execFileSync('tar', ['-czf', 'tenet.tar.gz', top], {cwd: scratch});
    const bytes = readFileSync(join(scratch, 'tenet.tar.gz'));
    writeFileSync(join(out, 'tenet.tar.gz'), bytes);
    writeFileSync(join(out, 'tenet.tar.gz.sha256'), `${sha256(bytes)}  tenet.tar.gz\n`);
    for (const name of ['install.sh', 'install.ps1']) writeFileSync(join(out, name), filled(`installer/${name}`, pins.node));
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {values} = parseArgs({options: {out: {type: 'string', default: 'dist'}}});
  await build(resolve(values.out));
}
