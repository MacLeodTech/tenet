import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {builtDist, ROOT, temp, unpacked} from './dist.mjs';

const listing = () => execFileSync('tar', ['-tzf', 'tenet.tar.gz'], {cwd: builtDist(), encoding: 'utf8', maxBuffer: 64e6}).split(/\r?\n/);   // Windows tar ends lines with CRLF

test('the package has a checksum that matches it', () => {
  const hex = createHash('sha256').update(readFileSync(join(builtDist(), 'tenet.tar.gz'))).digest('hex');
  assert.equal(readFileSync(join(builtDist(), 'tenet.tar.gz.sha256'), 'utf8'), `${hex}  tenet.tar.gz\n`);
});

test('the package is small and holds nothing built for one system', () => {
  const files = listing();
  assert.ok(files.some(f => f.endsWith('/tools/yaml/__init__.py')), 'PyYAML');
  assert.ok(files.some(f => f.endsWith('/tools/yaml/LICENSE')), 'its licence');
  assert.deepEqual(files.filter(f => /\.node$|node_modules\/(@esbuild|esbuild|mermaid|@mermaid-js|playwright-core|cytoscape[^/]*|katex|es-toolkit|\.bin)\//.test(f)), []);
  assert.ok(statSync(join(builtDist(), 'tenet.tar.gz')).size < 10e6);
});

test('its PyYAML loads with no installed packages at all', () => {
  const tools = join(unpacked(), 'tools');
  const python = process.env.PY || (process.platform === 'win32' ? 'python' : 'python3');
  const from = execFileSync(python, ['-S', '-B', '-c', 'import sys; sys.path.append(sys.argv[1]); import yaml; print(yaml.__file__)', tools], {encoding: 'utf8'});
  assert.ok(from.trim().startsWith(tools), from);
});

/** Exit code and output of one tenet command in a fresh copy of an example. */
function run(tenet, example, args) {
  const dir = join(temp(), example);
  cpSync(join(ROOT, 'examples', example), dir, {recursive: true});
  const r = spawnSync(process.execPath, [join(tenet, 'bin/tenet.mjs'), ...args], {cwd: dir, encoding: 'utf8'});
  return {status: r.status, stdout: r.stdout, stderr: r.stderr};
}

for (const [example, args] of [
  ['azure-web-app', ['check', 'design.tenet.yaml', '--repo', '.']],
  ['terraform', ['draft', '--tfshow', 'plan.json', '--out', 'drafted.tenet.yaml']],
  ['context-view', ['render', 'design.tenet.yaml']],
  ['landing-zones', ['rules', 'design.tenet.yaml']],
]) {
  test(`the package and the source agree: ${args[0]} on ${example}`, () => {
    const packaged = run(join(unpacked(), 'tenet'), example, args);
    assert.ok(existsSync(join(ROOT, 'examples', example, args[1] === '--tfshow' ? 'plan.json' : args[1])));
    assert.notEqual(packaged.status, 2, packaged.stderr);
    assert.deepEqual(packaged, run(join(ROOT, 'tenet'), example, args));
  });
}

// Both look at a repository, and between them load most of what the other commands do not.
test('the package and the source agree: discover and pipeline on a repository', () => {
  const files = {'compose.yaml': 'services:\n  api: {image: x}\n  db: {image: postgres}\n',
    '.github/workflows/ci.yml': 'on: push\njobs:\n  ship:\n    environment: production\n    steps:\n      - run: kubectl apply -f k\n'};
  const done = tenet => {
    const dir = join(temp(), 'shop');
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), {recursive: true});
      writeFileSync(join(dir, name), text);
    }
    execFileSync('git', ['init', '-q'], {cwd: dir});
    execFileSync('git', ['add', '-A'], {cwd: dir});
    const said = [['discover'], ['pipeline']].map(args => {
      const r = spawnSync(process.execPath, [join(tenet, 'bin/tenet.mjs'), ...args],
        {cwd: dir, encoding: 'utf8', env: {...process.env, TENET_GITLEAKS: 'off'}});
      assert.notEqual(r.status, 2, r.stderr);
      return [r.status, r.stdout.replaceAll(dir, '.'), r.stderr.replaceAll(dir, '.')];
    });
    return [said, readFileSync(join(dir, 'draft.tenet.yaml'), 'utf8')];
  };
  assert.deepEqual(done(join(unpacked(), 'tenet')), done(join(ROOT, 'tenet')));
});
