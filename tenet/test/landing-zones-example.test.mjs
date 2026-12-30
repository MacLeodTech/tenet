import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readdirSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const example = fileURLToPath(new URL('../../examples/landing-zones', import.meta.url));

test('the landing zones example fails on the planted link alone, and draws what its README says', () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [bin, 'check', 'design.tenet.yaml', '--repo', '.', '--format', 'json'], {cwd: dir, encoding: 'utf8'});
  assert.equal(r.status, 1, r.stderr);
  const errors = JSON.parse(r.stdout).filter(f => f.severity === 'error').map(f => `${f.control} ${f.element}`).sort();
  assert.deepEqual(errors, ['SEC-ZONE-01 r-shop-staging.api-shop-prod.db', 'SEC-ZONE-03 r-shop-staging.api-shop-prod.db']);
  const grids = ['design.zones-fraud.svg', 'design.zones-shop.svg', 'design.zones.svg'];
  assert.deepEqual(readdirSync(dir).filter(n => n.includes('.zones')).sort(), grids);
  // The committed files are what tenet draws today.
  for (const name of [...grids, 'design.crossings.md'])
    assert.equal(readFileSync(join(example, name), 'utf8'), readFileSync(join(dir, name), 'utf8'), name);
  const rows = readFileSync(join(dir, 'design.crossings.md'), 'utf8').split('## Firewall rules')[0]
    .split('\n').filter(line => line.startsWith('|')).slice(2);
  assert.equal(rows.length, Number(/lists the (\d+) border\s+crossings/.exec(readFileSync(join(dir, 'README.md'), 'utf8'))[1]));
});

test('the committed found file is what tenet addresses writes from the plan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [bin, 'addresses', 'design.tenet.yaml', '--tfshow', 'plan.prod.json', '--environment', 'prod', '--check'],
    {cwd: dir, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const list = readFileSync(join(example, 'design.firewall.md'), 'utf8');
  assert.match(list, /10\.30\.3\.0\/24 \(subnet\)/);
  assert.match(list, /10\.30\.8\.0\/24 \(subnet\)/);
  assert.doesNotMatch(list, /code says/);
});

test('the committed firewall check is what tenet rules --against writes, and shows each result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [bin, 'rules', 'design.tenet.yaml', '--against', 'deployed.csv'], {cwd: dir, encoding: 'utf8'});
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const report = readFileSync(join(example, 'design.firewall-check.md'), 'utf8').replaceAll('\r\n', '\n');
  assert.equal(readFileSync(join(dir, 'design.firewall-check.md'), 'utf8'), report);
  for (const result of ['in place', 'partly', 'missing', 'cannot tell', 'not checked', 'wider than asked', 'not on the list'])
    assert.ok(report.includes(`| ${result} |`), result);
});

test('the committed firewall list is what tenet rules writes, one rule for each crossing through a firewall', () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [bin, 'rules', 'design.tenet.yaml'], {cwd: dir, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const list = readFileSync(join(dir, 'design.firewall.md'), 'utf8');
  assert.equal(readFileSync(join(example, 'design.firewall.md'), 'utf8'), list);
  assert.equal(list.split('\n').filter(line => /^\| \w+:/.test(line)).length, 13);
  assert.match(list, /address needed/);
  assert.equal(Number(/lists the (\d+) firewall\s+rules/.exec(readFileSync(join(dir, 'README.md'), 'utf8'))[1]), 13);
});
