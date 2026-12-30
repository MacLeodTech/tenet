import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {ruleList} from '../src/rule-list.mjs';
import {design} from './changes-fixture.mjs';

const DB = 'datafw:shop-prod.api:shop-prod.db:TLS';
const addresses = db => `parts:\n  shop-prod.db: {address: ${db}, ports: {TLS: 5432}}\n`;
const beside = (file, name) => join(dirname(file), name);
/** A board folder with the fixture design, and a project whose design names it. */
function pair({edit = t => t, approved, current = approved, boardEdit = t => t} = {}) {
  const board = design(boardEdit);
  if (approved) writeFileSync(beside(board, 'design.addresses.yaml'), approved);
  const file = design(text => `${edit(boardEdit(text))}approved: {source: ${JSON.stringify(dirname(board))}, design: design.tenet.yaml}\n`);
  if (current) writeFileSync(beside(file, 'design.addresses.yaml'), current);
  return {board, file};
}
const row = (list, key = DB) => list.rows.find(r => r.key === key);
const waiver = 'waivers:\n  - {control: SEC-FW-01, element: shop-prod.db, reason: migration, approved-by: Sam, expires: "2099-01-01"}\n';

test('rules come from the approved design and its addresses', async () => {
  const list = await ruleList(pair({approved: addresses('10.0.0.1'), current: addresses('10.0.0.2')}).file);
  assert.equal(list.draft, false);
  const r = row(list);
  assert.deepEqual([r.status, r.destination, r.now.destination], ['changed', ['10.0.0.1'], ['10.0.0.2']]);
  assert.deepEqual(r.labels, {firewall: 'datafw', from: 'shop-prod.api (Production)', to: 'shop-prod.db (Production)'});
});

test('a new connection is not approved', async () => {
  const list = await ruleList(pair({edit: t => `${t}  - shop-staging.api -> shop-staging.web: HTTPS\n  - customer -> waf: SFTP\n`}).file);
  assert.equal(row(list, 'edge:customer:waf:SFTP').status, 'not approved');
  assert.equal(row(list).status, 'approved');
});

test('a removed one is to close', async () => {
  const list = await ruleList(pair({edit: t => t.replace('  - customer -> waf: HTTPS\n', '')}).file);
  assert.equal(row(list, 'edge:customer:waf:HTTPS').status, 'to close');
});

test('no approval is a draft', async () => {
  const list = await ruleList(design());
  assert.equal(list.draft, true);
  assert.deepEqual([...new Set(list.rows.map(r => r.status))], ['draft']);
  assert.equal(list.needed, list.rows.reduce((n, r) => n + [r.source, r.destination, r.port].filter(v => v === null).length, 0));
  assert.ok(list.needed > 0);
});

test('a wide rule is a problem of its row', async () => {
  const list = await ruleList(pair({approved: addresses('10.0.0.0/8')}).file);
  assert.equal(row(list).blocked, true);
  assert.deepEqual(row(list).problems, ['10.0.0.0/8 is wider than /24']);
  assert.equal(list.findings.filter(f => f.severity === 'error').length, 1);
});

test('an approved waiver covers a wide rule; one only in the working design does not', async () => {
  const wide = addresses('10.0.0.0/8');
  const approved = await ruleList(pair({approved: wide, boardEdit: t => t + waiver}).file);
  assert.equal(row(approved).blocked, false);
  assert.match(row(approved).problems[0], /waived by Sam/);
  const own = await ruleList(pair({approved: wide, edit: t => t + waiver}).file);
  assert.equal(row(own).blocked, true);
});

test('a wide value that is not approved yet is reported too', async () => {
  const list = await ruleList(pair({approved: addresses('10.0.0.1'), current: addresses('10.0.0.0/8')}).file);
  assert.equal(row(list).blocked, false);
  assert.deepEqual(row(list).problems, ['10.0.0.0/8 is wider than /24']);
  assert.equal(list.findings.filter(f => f.severity === 'error').length, 1);
});

test('a design without zones is refused', async () => {
  const file = beside(design(), 'plain.tenet.yaml');
  writeFileSync(file, 'nodes:\n  a: {type: service}\n');
  await assert.rejects(ruleList(file), /need a design with environments and zones/);
});

test('an address file in the approval that links outside it is refused', async () => {
  const {board, file} = pair();
  const outside = beside(design(), 'elsewhere.yaml');
  writeFileSync(outside, addresses('10.0.0.1'));
  symlinkSync(outside, beside(board, 'design.addresses.yaml'));
  await assert.rejects(ruleList(file), /outside the approved design/);
});
