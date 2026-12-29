// What Windows does to the inputs of tenet: CRLF, a byte order mark, UTF-16, and more than one name for Python.
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {diagnose, supportedNode} from '../src/doctor.mjs';
import {choosePython} from '../src/python.mjs';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const read = rel => readFileSync(path(rel), 'utf8').replace(/\r\n/g, '\n');
const tenet = (cwd, ...args) => spawnSync(process.execPath, [path('../bin/tenet.mjs'), ...args], {cwd, encoding: 'utf8'});
const temp = () => mkdtempSync(join(tmpdir(), 'tenet-win ü-'));   // a space and a non-ASCII letter, as in many profiles
const BOM = '\ufeff';

test('a design saved with CRLF and a byte order mark reports the same as one without', () => {
  const dir = temp();
  const design = read('../../examples/order-system.tenet.yaml').replace('retention-days: 365', 'retention-days: 30');
  writeFileSync(join(dir, 'a.tenet.yaml'), design);
  const plain = tenet(dir, 'render', 'a.tenet.yaml', '--format', 'json');
  writeFileSync(join(dir, 'a.tenet.yaml'), BOM + design.replace(/\n/g, '\r\n'));
  const windows = tenet(dir, 'render', 'a.tenet.yaml', '--format', 'json');
  assert.equal(plain.status, 1, plain.stdout + plain.stderr);
  assert.equal(windows.status, 1, windows.stdout + windows.stderr);
  assert.deepEqual(JSON.parse(windows.stdout), JSON.parse(plain.stdout));
});

// Windows PowerShell 5.1 writes UTF-16 for `tofu show -json > plan.json`.
test('a Terraform plan is read in the encodings PowerShell writes', () => {
  const dir = temp();
  writeFileSync(join(dir, 'design.tenet.yaml'), read('../../examples/terraform/design.tenet.yaml'));
  const plan = read('../../examples/terraform/plan.json');
  const compare = bytes => {
    writeFileSync(join(dir, 'plan.json'), bytes);
    const r = tenet(dir, 'compare', 'design.tenet.yaml', '--tfshow', 'plan.json', '--format', 'json');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  const expected = compare(plan);
  assert.deepEqual(compare(Buffer.from(BOM + plan.replace(/\n/g, '\r\n'), 'utf16le')), expected);
  assert.deepEqual(compare(BOM + plan), expected);
});

test('PY names the Python, and only Windows looks further than python3', () => {
  const none = () => false;
  assert.equal(choosePython({env: {PY: 'x'}, platform: 'win32', probe: none}), 'x');
  assert.equal(choosePython({env: {}, platform: 'linux', probe: none}), 'python3');
  assert.equal(choosePython({env: {}, platform: 'win32', probe: command => command === 'py'}), 'py');
  // One with PyYAML is preferred to one that only runs.
  assert.equal(choosePython({env: {}, platform: 'win32', probe: (command, code) => !code || command === 'py'}), 'py');
  assert.equal(choosePython({env: {}, platform: 'win32', probe: (command, code) => !code && command === 'python3'}), 'python3');
  assert.equal(choosePython({env: {}, platform: 'win32', probe: none}), 'python');
});

test('Node 24 and 25 are enough, early 26 is not', () => {
  for (const v of ['24.0.0', '24.16.0', '25.1.0', '26.15.1', '27.0.0']) assert.equal(supportedNode(v), true, v);
  for (const v of ['22.18.0', '23.9.0', '26.0.0', '26.15.0']) assert.equal(supportedNode(v), false, v);
});

test('doctor looks for PyYAML beside the tools, where a package puts it', () => {
  const probes = [];
  diagnose({node: '24.0.0', python: 'python3', calm: true, run: (command, args) => (probes.push(args), 'yes')});
  const probe = probes.find(args => args.join(' ').includes('import yaml'));
  assert.match(probe.at(-1), /[\\/]tools[\\/]?$/);
});

test('doctor names what is missing', () => {
  assert.ok(supportedNode('26.15.1') && supportedNode('27.0.0'));
  assert.ok(!supportedNode('26.12.1') && !supportedNode('22.23.2'));
  const bare = Object.fromEntries(diagnose({node: '26.12.1', python: 'nope', run: () => null, calm: false}).map(i => [i.name, i.state]));
  assert.deepEqual(bare, {Node: 'warning', 'calm CLI': 'missing', Python: 'missing', PyYAML: 'missing', Git: 'missing',
    'python-hcl2': 'warning', gitleaks: 'warning'});
  const r = tenet(temp(), 'doctor');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /OK +PyYAML/);
});
