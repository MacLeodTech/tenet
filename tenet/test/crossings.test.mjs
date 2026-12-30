import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {crossingRows, staleCrossings, writeCrossings} from '../src/crossings.mjs';
import {run} from '../src/pipeline.mjs';
import {write} from './zones-fixture.mjs';

const ALL = 'controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]\n';
const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const listOf = file => join(dirname(file), 'design.crossings.md');

test('each crossing has a result, failures first', async () => {
  const {arch, findings} = await run(write({extra: ALL}));
  const rows = crossingRows(arch, findings);
  assert.equal(rows[0].result, 'failed');
  assert.equal(rows.find(r => r.id === 'r-customer-waf').result, 'met');
  assert.ok(!rows.some(r => r.id === 'r-shop-prod.web-shop-prod.api'), 'a connection inside a zone crosses nothing');
});

test('with no zone rule nothing is met', async () => {
  const {arch, findings} = await run(write());
  assert.deepEqual([...new Set(crossingRows(arch, findings).map(r => r.result))], ['to validate']);
});

test('when the checks did not run nothing is met', async () => {
  const {arch} = await run(write({extra: ALL}));
  assert.deepEqual([...new Set(crossingRows(arch, [], false).map(r => r.result))], ['to validate']);
});

test('a waived crossing says so', async () => {
  const {arch, findings} = await run(write({extra: `${ALL}waivers:\n  - {control: SEC-ZONE-03, element: r-shop-prod.api-payments, reason: r, approved-by: security, expires: 2099-01-01}\n`}));
  assert.equal(crossingRows(arch, findings).find(r => r.id === 'r-shop-prod.api-payments').result, 'waived');
});

test('the list says what each firewall must be checked for', async () => {
  const file = write({extra: ALL});
  const {arch, findings} = await run(file);
  const markdown = readFileSync(writeCrossings(file, arch, findings), 'utf8');
  assert.match(markdown, /^<!--tenet-crossings design-->\n/);
  assert.match(markdown, /## Firewall rules to validate[\s\S]*### inner[\s\S]*waf \(Production\) → shop-prod\.web \(Production\) \(HTTPS\)/);
});

test('a list tenet did not write is left alone', async () => {
  const file = write({extra: ALL});
  writeFileSync(listOf(file), '# mine\n');
  const {arch, findings} = await run(file);
  assert.throws(() => writeCrossings(file, arch, findings), /was not written by tenet/);
  staleCrossings(file, 'broken');
  assert.equal(readFileSync(listOf(file), 'utf8'), '# mine\n');
});

test('render writes the list, and a bad design marks it out of date', () => {
  const file = write({extra: ALL});
  spawnSync(process.execPath, [bin, 'render', file]);
  assert.ok(existsSync(listOf(file)));
  writeFileSync(file, readFileSync(file, 'utf8').replace('zone: fraud,', 'zone: nowhere,'));
  spawnSync(process.execPath, [bin, 'render', file]);
  assert.match(readFileSync(listOf(file), 'utf8'), /out of date/i);
  assert.doesNotMatch(readFileSync(listOf(file), 'utf8'), /\| met \|/);
});

test('a design without zones gets no list', () => {
  const file = write();
  writeFileSync(file, 'nodes:\n  a: {type: service}\n');
  spawnSync(process.execPath, [bin, 'render', file]);
  assert.ok(!existsSync(listOf(file)));
});
