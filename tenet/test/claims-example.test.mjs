// examples/azure-claims-platform: the design passes, and the walkthrough shows what tenet really says.
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {findPython} from '../src/python.mjs';
import {MISTAKES, report} from '../../examples/azure-claims-platform/mistakes.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const noHcl = spawnSync(findPython(), ['-c', 'import hcl2']).status !== 0 && 'python-hcl2 is not installed';
const example = join(root, 'examples/azure-claims-platform');
const readme = () => readFileSync(join(example, 'README.md'), 'utf8');

function copy() {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  cpSync(example, join(dir, 'examples/azure-claims-platform'), {recursive: true});
  cpSync(join(root, 'controls'), join(dir, 'controls'), {recursive: true});
  return join(dir, 'examples/azure-claims-platform');
}

for (const args of [['render', '--views'], ['check', '--tfshow', 'plan.json', '--kubernetes', 'k8s'], ['compare', '--tfshow', 'plan.json'],
  ['compare', '--kubernetes', 'k8s']]) {
  test(`the clean design has no errors: ${args.join(' ')}`, () => {
    const [command, ...rest] = args;
    const r = spawnSync(process.execPath, [bin, command, 'design.tenet.yaml', ...rest, '--format', 'json'], {cwd: copy(), encoding: 'utf8'});
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).filter(f => f.severity === 'error'), []);
  });
}

for (const name of Object.keys(MISTAKES)) {
  test(`the walkthrough shows what tenet says about ${name}`, {skip: MISTAKES[name].run.includes('--tf-dir') && noHcl}, () => {
    const block = new RegExp(`node mistakes\\.mjs ${name}\\n\`\`\`\\n\\n\`\`\`text\\n([\\s\\S]*?)\`\`\``).exec(readme());
    assert.ok(block, `the README has no output for ${name}`);
    assert.equal(block[1], report(name));
  });
}

test('the saved plan names no real subscription or tenant', () => {
  const ids = readFileSync(join(example, 'plan.json'), 'utf8').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
  assert.deepEqual(ids.filter(id => !id.startsWith('00000000-0000-0000-0000-')), []);
});

test('a latest image in a manifest is found by check too, and a missing folder is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-claims-'));
  cpSync(join(root, 'examples/azure-claims-platform'), dir, {recursive: true});
  const standards = join(dir, 'standards/standards.yaml');
  writeFileSync(standards, readFileSync(standards, 'utf8').replace('../../../controls', join(root, 'controls')));
  const fraud = join(dir, 'k8s/fraud-api.yaml');
  writeFileSync(fraud, readFileSync(fraud, 'utf8').replace('fraud-api:1.4.2', 'fraud-api:latest'));
  const run = (...args) => spawnSync(process.execPath, [bin, 'check', 'design.tenet.yaml', '--tfshow', 'plan.json', ...args,
    '--format', 'json'], {cwd: dir, encoding: 'utf8'});
  const found = run('--kubernetes', 'k8s');
  assert.equal(found.status, 1, found.stdout + found.stderr);
  assert.ok(JSON.parse(found.stdout).some(f => f.control === 'SEC-PIN-01' && /fraud-api:latest/.test(f.message)));
  assert.equal(run('--kubernetes', 'nowhere').status, 2);
});
