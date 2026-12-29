import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const skill = fileURLToPath(new URL('../../skills/tenet-scan/', import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), 'tenet-skill-'));
const expected = JSON.parse(readFileSync(join(skill, 'eval/expected.json'), 'utf8'));
const hit = (gap, more = {}) => ({severity: 'warning', source: 'scan', element: gap.elements[0], control: null,
  message: 'x', file: gap.file, line: 1, ...more});

test('the score counts each planted gap once and lists the rest', async () => {
  const {score} = await import(pathToFileURL(join(skill, 'eval/score.mjs')).href);
  const [a, b] = expected;
  const result = score([hit(a), hit(a), hit(b, {element: 'nothing'}), hit(b, {severity: 'info'}),
    {...hit(a), file: 'src/other.py'}], expected);
  assert.equal(result.found, 1);
  assert.equal(result.of, 5);
  assert.deepEqual(result.missed, expected.slice(1).map(g => g.gap));
  assert.equal(result.unexpected.length, 2);
});

test('the skill reaches tenet when installed by a link', () => {
  const dir = temp();
  symlinkSync(skill, join(dir, 'tenet-scan'));
  const r = spawnSync(process.execPath, [join(dir, 'tenet-scan/tenet.mjs')], {encoding: 'utf8'});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /tenet scan-context/);
});

test('every planted gap is in a file the scan may read, and can be verified', async () => {
  const {setUp} = await import(pathToFileURL(join(skill, 'eval/setup.mjs')).href);
  const {scanContext} = await import('../src/scan.mjs');
  const dir = temp();
  setUp(dir);
  const context = await scanContext(join(dir, 'design.tenet.yaml'), {repo: dir});
  for (const gap of expected) assert.ok(context.files.includes(gap.file), gap.file);
  assert.ok(!context.files.includes('.env'));
  assert.ok(execFileSync('git', ['ls-files'], {cwd: dir, encoding: 'utf8'}).split('\n').includes('.env'));
});

test('the evaluation script scores a run and notices an opened secret', {skip: process.platform === 'win32' && 'the stand-in for Claude is a shell script'}, () => {
  const dir = temp();
  // Stands in for Claude, so that running the script costs nothing.
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!/bin/sh
printf '[{"element":"api","control":null,"message":"redis","status":"gap","file":"src/api/cache.py","line":1,"quote":"import redis"}]' > scan-findings.json
cat .env
`);
  chmodSync(fake, 0o755);
  const r = spawnSync(process.execPath, [join(skill, 'eval/run.mjs'), join(dir, 'results'), '1'],
    {encoding: 'utf8', env: {...process.env, CLAUDE: fake}});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /run 1: found 1\/5, 0 unexpected, dropped 0, read not reported, secret file opened: YES/);
});

const gap = (file, line, more) => ({severity: 'warning', file, line, message: 'x', element: 'api', control: null, ...more});

test('repeated runs are compared by place, not by wording', async () => {
  const {agreement} = await import(join(skill, 'eval/agree.mjs'));
  const result = agreement([
    {findings: [gap('a.py', 3), gap('a.py', 3, {message: 'said twice'}), gap('b.py', 1)], read: ['a.py', 'b.py']},
    {findings: [gap('a.py', 3, {message: 'other words'}), {severity: 'info', file: 'c.py', line: 2}], read: ['a.py']},
  ]);
  assert.deepEqual(result, {runs: 2, places: 2, inEveryRun: 1, inSome: [{places: ['b.py:1'], runs: [1]}],
    files: {read: [2, 1], inEveryRun: 1, inAnyRun: 2},
    inSomeWhereEveryRunRead: 0});
});

test('one problem anchored to nearby lines counts once, two that one run reports together stay two', async () => {
  const {agreement} = await import(join(skill, 'eval/agree.mjs'));
  const scans = (...runs) => agreement(runs.map(findings => ({findings, read: ['a.py']})));
  assert.equal(scans([gap('a.py', 7)], [gap('a.py', 3)]).inEveryRun, 1);
  assert.equal(scans([gap('a.py', 7)], [gap('a.py', 30)]).places, 2);
  assert.equal(scans([gap('a.py', 7)], [gap('a.py', 3, {element: 'db'})]).places, 2);
  const both = scans([gap('a.py', 3), gap('a.py', 7)], [gap('a.py', 7)]);
  assert.deepEqual([both.places, both.inSome], [2, [{places: ['a.py:3'], runs: [1]}]]);
  // A difference in a file every run read is one of judgement, not of choosing what to read.
  assert.equal(both.inSomeWhereEveryRunRead, 1);
});
