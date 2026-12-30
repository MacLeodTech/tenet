import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const tenet = (file, ...args) => spawnSync(process.execPath, [bin, 'rules', file, ...args], {cwd: dirname(file), encoding: 'utf8'});
const beside = (file, name) => join(dirname(file), name);
const md = file => readFileSync(beside(file, 'design.firewall.md'), 'utf8');
const csv = file => readFileSync(beside(file, 'design.firewall.csv'), 'utf8');
const HEADER = 'rule,firewall,from,from address,from address source,to,to address,to address source,protocol,port,port source,status';

/** Every rule of the fixture, complete. */
const FULL = `parts:
  waf: {address: 10.1.0.0/27, ports: {HTTPS: 443}}
  shop-prod.web: {address: 10.2.0.4, ports: {HTTPS: 443}}
  shop-staging.api: {address: 10.3.0.4}
  shop-staging.db: {address: 10.3.1.4, ports: {TLS: 5432}}
  shop-prod.api: {address: 10.4.0.4}
  shop-prod.db: {address: 10.4.1.4, ports: {TLS: 5432}}
`;
/** A project approved by a board folder holding the fixture design. */
function project({approved = FULL, current = approved, edit = t => t, boardEdit = t => t} = {}) {
  const board = design(boardEdit);
  writeFileSync(beside(board, 'design.addresses.yaml'), approved);
  const file = design(text => `${edit(boardEdit(text))}approved: {source: ${JSON.stringify(dirname(board))}, design: design.tenet.yaml}\n`);
  writeFileSync(beside(file, 'design.addresses.yaml'), current);
  return file;
}

test('writes a table per firewall and a CSV', () => {
  const file = project({current: FULL.replace('10.4.1.4', '10.4.1.9')});
  const r = tenet(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(md(file), /^<!--tenet-firewall design-->/);
  assert.match(md(file), /### edge\n\n\| Rule \| From \| From address \| To \| To address \| Protocol \| Port \| Status \| Problems \|/);
  assert.match(md(file), /any \(internet\)/);
  assert.match(md(file), /10\.4\.1\.4 \(now 10\.4\.1\.9\).*changed/);
  assert.match(md(file), /## Waiting for approval\n\nNone\./);
  assert.match(md(file), /not pinned/);
  assert.equal(csv(file).split('\n')[0], HEADER);
  assert.equal(csv(file).trim().split('\n').length, 5);
  assert.match(csv(file), /"datafw:shop-prod\.api:shop-prod\.db:TLS","datafw",.*"10\.4\.1\.4","typed","TLS","5432\/tcp","typed","changed"/);
  assert.doesNotMatch(csv(file), /10\.4\.1\.9/);
  assert.match(r.stdout, /4 rules to request, 0 needed values, 0 waiting for approval, 0 to close\./);
});

test('CSV holds only rules that can be requested', () => {
  const file = project({
    approved: FULL.replace('address: 10.4.1.4, ', '').replace('10.3.1.4', '10.0.0.0/8'),
    edit: t => t.replace('  - customer -> waf: HTTPS\n', '  - customer -> waf: SFTP\n')});
  const r = tenet(file);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(md(file), /address needed/);
  assert.match(md(file), /port needed/);
  assert.match(md(file), /to close/);
  assert.match(md(file).split('## Waiting for approval')[1], /edge:customer:waf:SFTP.*not approved/);
  const body = csv(file);
  for (const absent of ['SFTP', 'edge:', 'shop-prod.db', 'shop-staging.db']) assert.ok(!body.includes(absent), absent);
  assert.match(body, /inner:waf:shop-prod\.web:HTTPS/);
});

test('a draft has no CSV, and an earlier one of ours is removed', () => {
  const file = project();
  assert.equal(tenet(file).status, 0);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/approved: .*\n/, ''));
  const r = tenet(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(md(file), /\*\*Draft: not approved\.\*\*/);
  assert.equal(existsSync(beside(file, 'design.firewall.csv')), false);
  assert.match(r.stdout, /Draft, not approved/);
});

test('a part named like a formula is text in the CSV', () => {
  const file = project({boardEdit: t => t.replace('waf: {type: network,', "waf: {type: network, name: '=HYPERLINK(1)',")});
  assert.equal(tenet(file).status, 0);
  assert.match(csv(file), /"'=HYPERLINK\(1\) \(Production\)"/);
  assert.doesNotMatch(csv(file), /"=/);
});

test('a file tenet did not write is left alone', () => {
  for (const name of ['design.firewall.md', 'design.firewall.csv']) {
    const file = project();
    writeFileSync(beside(file, name), 'mine\n');
    const r = tenet(file);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /was not written by tenet/);
    assert.equal(readFileSync(beside(file, name), 'utf8'), 'mine\n');
  }
});

test('exit codes', () => {
  const needed = project({approved: ''});
  assert.equal(tenet(needed).status, 0);
  assert.equal(tenet(needed, '--strict').status, 1);
  const wide = tenet(project({approved: FULL.replace('10.3.1.4', '10.0.0.0/8')}));
  assert.equal(wide.status, 1);
  assert.match(wide.stdout, /SEC-FW-01 {2}10\.0\.0\.0\/8 is wider than \/24/);
  assert.equal(tenet(project({edit: t => `${t}  - customer -> waf: SFTP\n`})).status, 1);
  assert.equal(tenet(project(), '--views').status, 2);
  assert.equal(JSON.parse(tenet(project(), '--format', 'json').stdout).rows.length, 4);
});

test('a bad address file exits 2 and marks an earlier list out of date', () => {
  const file = project();
  assert.equal(tenet(file).status, 0);
  writeFileSync(beside(file, 'design.addresses.yaml'), 'parts:\n  nope: {address: 10.0.0.1}\n');
  const r = tenet(file);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /design\.addresses\.yaml:2: .*no part called 'nope'/);
  assert.match(md(file), /# Out of date/);
  assert.equal(existsSync(beside(file, 'design.firewall.csv')), false);
});

test('a linked CSV does not stay beside a draft or a failed run', () => {
  for (const spoil of [file => writeFileSync(file, readFileSync(file, 'utf8').replace(/approved: .*\n/, '')),
    file => writeFileSync(beside(file, 'design.addresses.yaml'), 'parts: {nope: {}}\n')]) {
    const file = project();
    writeFileSync(beside(file, 'elsewhere.csv'), 'old\n');
    symlinkSync(beside(file, 'elsewhere.csv'), beside(file, 'design.firewall.csv'));
    spoil(file);
    tenet(file);
    assert.equal(existsSync(beside(file, 'design.firewall.csv')), false);
    assert.equal(readFileSync(beside(file, 'elsewhere.csv'), 'utf8'), 'old\n');
  }
});

test('a rule being closed does not fail the job for its width', () => {
  const approved = FULL.replace('10.3.1.4', '10.0.0.0/8');
  const file = project({approved, current: approved.replace(/^  shop-staging\..*\n/gm, ''),
    edit: t => t.replace('  shop-staging: {use: shop, environment: staging}\n', '')});
  const r = tenet(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(md(file), /to close/);
});

test('a CSV saved again by a spreadsheet is still ours', () => {
  const file = project();
  assert.equal(tenet(file).status, 0);
  writeFileSync(beside(file, 'design.firewall.csv'), `\uFEFF${csv(file).replaceAll('\n', '\r\n')}`);
  const r = tenet(file);
  assert.equal(r.status, 0, r.stderr);
});

test('a waiver that is not approved is said to be unused', () => {
  const waiver = 'waivers:\n  - {control: SEC-FW-01, element: shop-prod.db, reason: r, approved-by: Sam, expires: "2099-01-01"}\n';
  const r = tenet(project({edit: t => t + waiver}));
  assert.match(r.stdout, /waiver of SEC-FW-01 on 'shop-prod\.db' is not in the approved design, so it is not used/);
});
