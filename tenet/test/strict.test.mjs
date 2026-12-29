import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyWaivers} from '../src/waivers.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const design = 'nodes:\n  api: {type: service, controls: [SEC-AUTHN-01]}\n';

function check(...options) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  const file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, design);
  return spawnSync(process.execPath, [bin, 'check', file, '--repo', dir, ...options], {encoding: 'utf8'});
}

test('a check that could not verify passes by default and fails with --strict', () => {
  const lenient = check();
  assert.equal(lenient.status, 0, lenient.stdout + lenient.stderr);
  const strict = check('--strict');
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  assert.match(strict.stderr, /--strict: 1 not verified/);
});

test('a waiver for only what is not verified leaves violations failing', () => {
  const unverified = {severity: 'warning', unverified: true, element: 'api', control: 'SEC-TLS-01', message: 'not verified'};
  const violation = {severity: 'error', element: 'api', control: 'SEC-TLS-01', message: 'verification off'};
  const waiver = {control: 'SEC-TLS-01', element: 'api', reason: 'no plan', 'approved-by': 'security',
    expires: '2027-03-01', only: 'not-verified'};
  const [first, second] = applyWaivers([unverified, violation], [waiver], '2027-01-01');
  assert.equal(first.unverified, undefined);
  assert.equal(second.severity, 'error');
  const [rejected] = applyWaivers([], [{...waiver, only: 'everything'}], '2027-01-01');
  assert.match(rejected.message, /"only" can only be not-verified/);
});

test('a waiver covers a not-verified finding', () => {
  const finding = {severity: 'warning', unverified: true, element: 'api', control: 'SEC-AUTHN-01', message: 'not verified'};
  const waiver = {control: 'SEC-AUTHN-01', element: 'api', reason: 'elsewhere', 'approved-by': 'security', expires: '2027-03-01'};
  const [waived, ...rest] = applyWaivers([finding], [waiver], '2027-01-01');
  assert.equal(waived.unverified, undefined);
  assert.match(waived.message, /waived by security/);
  assert.deepEqual(rest, []);
  const [late] = applyWaivers([finding], [waiver], '2027-04-01');
  assert.equal(late.unverified, true);
});
