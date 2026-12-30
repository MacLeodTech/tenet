import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {addressChanges} from '../src/addresses.mjs';
import {design} from './changes-fixture.mjs';

const has = (address, ports = {}) => new Map([['db', {address: [address ?? []].flat(), ports: new Map(Object.entries(ports))}]]);
const found = (was, now, internet = false) => addressChanges(was, now, [{id: 'db', internet}]).map(c => [c.group, !!c.warn]);
const SECURITY = [['security', false]], NOTED = [['noted', true]];

test('a wider range or one address more is security', () => {
  assert.deepEqual(found(has('10.0.0.1'), has('10.0.0.0/24')), SECURITY);
  assert.deepEqual(found(has('10.0.0.1'), has(['10.0.0.1', '10.0.0.2'])), SECURITY);
  assert.deepEqual(found(has('10.0.0.0/28'), has('10.0.1.0/24')), SECURITY);
  assert.deepEqual(found(has(['10.0.0.1', '10.0.1.0/24']), has(['10.0.2.0/24', '10.0.3.0/24'])), SECURITY);
});

test('an address added beside what stays covered is security', () => {
  assert.deepEqual(found(has('10.1.0.0/27'), has(['10.1.0.0/28', '10.1.0.16/28', '203.0.113.0/27'])), SECURITY);
  assert.deepEqual(found(has(['10.0.0.0/24', '10.0.0.5']), has(['10.0.0.0/24', '203.0.113.9'])), SECURITY);
  assert.deepEqual(found(has(['db.example.invalid', '10.0.0.5']), has(['DB.example.invalid', '10.0.0.5', '203.0.113.9'])), SECURITY);
  assert.deepEqual(found(has('10.0.0.0/24'), has(['10.0.0.0/25', '203.0.113.0/24'])), SECURITY);
});

test('a wider port range is security', () => {
  assert.deepEqual(found(has('10.0.0.1', {tls: '5432/tcp'}), has('10.0.0.1', {tls: '5000-6000/tcp'})), SECURITY);
});

test('a narrower range, another host or a filled value is noted and pointed out', () => {
  assert.deepEqual(found(has('10.0.0.0/24'), has('10.0.0.7')), NOTED);
  assert.deepEqual(found(has('10.0.0.1'), has('10.0.0.2')), NOTED);
  assert.deepEqual(found(has('10.0.0.1'), has('db.example.invalid')), NOTED);
  assert.deepEqual(found(has(['10.0.0.1', '10.0.0.2']), has('10.0.0.1')), NOTED);
  assert.deepEqual(found(new Map(), has('10.0.0.0/24')), NOTED);
  assert.deepEqual(found(has('10.0.0.1'), new Map()), NOTED);
  assert.deepEqual(found(has('10.0.0.1'), has('10.0.0.1', {tls: '5432/tcp'})), NOTED);
});

test('a port changed for another goes back to the board', () => {
  assert.deepEqual(found(has('10.0.0.1', {https: '443/tcp'}), has('10.0.0.1', {https: '22/tcp'})), [['board', false]]);
  assert.deepEqual(found(has('10.0.0.1', {https: '443/tcp'}), has('10.0.0.1', {https: '443/udp'})), [['board', false]]);
  assert.deepEqual(found(has('10.0.0.1', {https: '443/tcp'}), has('10.0.0.1')), NOTED);
});

const sends = (address, from) => new Map([['db', {address: [address], sendsFrom: [from], ports: new Map()}]]);

test('where a part sends from is compared too', () => {
  assert.deepEqual(found(has('10.0.0.1'), sends('10.0.0.1', '10.0.2.0/24')), SECURITY);
  assert.deepEqual(found(sends('10.0.0.1', '10.0.2.4'), sends('10.0.0.1', '10.0.2.0/24')), SECURITY);
  assert.deepEqual(found(sends('10.0.0.1', '10.0.2.4'), sends('10.0.0.1', '10.0.2.5')), NOTED);
  assert.deepEqual(found(sends('10.0.0.1', '10.0.2.4'), has('10.0.0.1')), NOTED);
  assert.deepEqual(found(sends('10.0.0.1', '10.0.2.4'), new Map(), true), [['noted', true], ['security', false]]);
});

test('the same values in another order are no change', () => {
  assert.deepEqual(found(has(['10.0.0.1', '10.0.0.2']), has(['10.0.0.2', '10.0.0.1'])), []);
});

test('an internet part losing its typed address is security', () => {
  assert.deepEqual(found(has('10.0.0.1'), new Map(), true), SECURITY);
  assert.deepEqual(found(new Map(), has('10.0.0.1'), true), NOTED);
});

test('a part not in both designs is not repeated', () => {
  assert.deepEqual(addressChanges(new Map(), has('10.0.0.1'), []), []);
});

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const tenet = (file, ...args) => spawnSync(process.execPath, [bin, 'diff', ...args, file], {cwd: dirname(file), encoding: 'utf8'});
const addresses = db => `parts:\n  shop-prod.db: {address: ${db}}\n`;
function withAddresses(value, edit = t => t) {
  const file = design(edit);
  writeFileSync(join(dirname(file), 'design.addresses.yaml'), addresses(value));
  return file;
}
const project = (board, value) => withAddresses(value, t => `${t}approved: {source: ${JSON.stringify(dirname(board))}, design: design.tenet.yaml}\n`);

test('tenet diff exits 1 for a widened address and names it', () => {
  const file = project(withAddresses('10.0.0.1'), '10.0.0.0/24');
  const r = tenet(file);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\[security\] 'shop-prod\.db' address: 10\.0\.0\.1 -> 10\.0\.0\.0\/24/);
  assert.match(readFileSync(join(dirname(file), 'design.changes.md'), 'utf8').split('## Other changes')[0], /'shop-prod\.db' address/);
});

test('a changed host alone exits 0 and is worth a look', () => {
  const file = project(withAddresses('10.0.0.1'), '10.0.0.2');
  const r = tenet(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Worth a look: 1\./);
});

test('two designs given by name compare the address files beside each', () => {
  const r = tenet(withAddresses('10.0.0.0/24'), withAddresses('10.0.0.1'));
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test('a bad address file exits 2', () => {
  const file = project(withAddresses('10.0.0.1'), 'any');
  assert.equal(tenet(file).status, 2);
});
