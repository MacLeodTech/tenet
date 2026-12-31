import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const beside = (file, name) => join(dirname(file), name);
const report = file => readFileSync(beside(file, 'design.firewall-check.md'), 'utf8');
const ADDRESSES = `parts:
  waf: {address: 10.1.0.4, ports: {HTTPS: 443}}
  shop-prod.web: {address: 10.2.0.4, ports: {HTTPS: 443}}
  shop-prod.api: {address: 10.2.0.5}
  shop-prod.db: {address: 10.4.1.4, ports: {TLS: 5432}}
  shop-staging.api: {address: 10.2.9.5}
  shop-staging.db: {address: 10.4.9.4, ports: {TLS: 5432}}
`;
const HEAD = 'firewall,name,source,destination,protocol,port,action';
const EXACT = ['edge,web-in,any,10.1.0.4,tcp,443,allow', 'inner,to-web,10.1.0.4,10.2.0.4,tcp,443,allow',
  'datafw,prod-db,10.2.0.5,10.4.1.4,tcp,5432,allow', 'datafw,staging-db,10.2.9.5,10.4.9.4,tcp,5432,allow'];
function project(rows = EXACT, edit = text => text) {
  const file = design(edit);
  writeFileSync(beside(file, 'design.addresses.yaml'), ADDRESSES);
  writeFileSync(beside(file, 'export.csv'), [HEAD, ...rows, ''].join('\n'));
  return file;
}
const tenet = (file, ...args) => spawnSync(process.execPath, [bin, 'rules', 'design.tenet.yaml', ...args], {cwd: dirname(file), encoding: 'utf8'});
const against = (file, ...args) => tenet(file, '--against', 'export.csv', ...args);
const waiver = more => `\nwaivers:\n  - {control: SEC-FW-02, element: datafw, reason: jump host, approved-by: sec, expires: 2999-01-01${more}}\n`;

test('everything in place exits 0 and writes the report', () => {
  const file = project();
  const r = against(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(report(file), /^<!--tenet-firewall-check design-->\n/);
  assert.match(report(file), /export\.csv: 4 rules/);
  assert.match(report(file), /\| datafw:shop-prod\.api:shop-prod\.db:TLS \|.*\| in place \| prod-db \|/);
  assert.match(report(file), /## Open beyond the list\n\nNothing was found/);
  assert.match(report(file), /draft/i);
  assert.match(r.stdout, /4 in place.*0 open beyond the list/);
  assert.ok(existsSync(beside(file, 'design.firewall.md')));
});

test('something open beyond the list exits 1, and a missing rule only with --strict', () => {
  const wide = project([...EXACT.slice(0, 3), 'datafw,ssh,10.9.9.9,10.4.1.4,tcp,22,allow']);
  assert.equal(against(wide).status, 1);
  assert.match(report(wide), /\| datafw \| ssh \| 10\.9\.9\.9 \| 10\.4\.1\.4 \| tcp \| 22 \| not on the list \|/);
  const short = project(EXACT.slice(0, 3));
  assert.equal(against(short).status, 0);
  assert.equal(against(short, '--strict').status, 1);
  assert.match(report(short), /missing/);
});

test('a firewall with no rules given is not checked', () => {
  const file = project(EXACT.slice(2));
  assert.equal(against(file).status, 0);
  assert.match(report(file), /not checked/);
  assert.match(report(file), /No rules were given for: edge, inner/);
});

test('several exports are read, and without one nothing changes', () => {
  const file = project(EXACT.slice(0, 2));
  writeFileSync(beside(file, 'two.csv'), [HEAD, ...EXACT.slice(2), ''].join('\n'));
  const r = tenet(file, '--against', 'export.csv', '--against', 'two.csv', '--strict');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const plain = project();
  assert.equal(tenet(plain).status, 0);
  assert.equal(existsSync(beside(plain, 'design.firewall-check.md')), false);
});

test('a known extra rule is waived by name, on its firewall', () => {
  const rows = [...EXACT, 'datafw,jump,10.9.9.9,10.4.1.4,tcp,22,allow'];
  const waived = project(rows, text => text + waiver(', rule: jump'));
  const r = against(waived);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(report(waived), /not on the list \(waived by sec until 2999-01-01: jump host\)/);
  assert.equal(against(project(rows, text => text + waiver(', rule: other'))).status, 1);
  const unnamed = against(project(rows, text => text + waiver('')));
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.stdout, /needs "rule"/);
});

test('an export that cannot be read exits 2 and marks an earlier report out of date', () => {
  const file = project();
  assert.equal(against(file).status, 0);
  writeFileSync(beside(file, 'export.csv'), `${HEAD}\nnope,x,any,any,tcp,1,allow\n`);
  const r = against(file);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no firewall called 'nope'/);
  assert.match(report(file), /# Out of date/);
});

test('a report tenet did not write is left alone, and text from an export is escaped', () => {
  const file = project([...EXACT, 'datafw,<b>[x](y)|z,10.9.9.9,10.4.1.4,tcp,22,allow']);
  assert.equal(against(file).status, 1);
  assert.doesNotMatch(report(file), /<b>|\[x\]\(y\)/);
  writeFileSync(beside(file, 'design.firewall-check.md'), 'mine\n');
  assert.equal(against(file).status, 2);
  assert.equal(report(file), 'mine\n');
});

test('--format json works with --against', () => {
  const file = project();
  const r = against(file, '--format', 'json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).check.rows[0].result, 'in place');
});

test('one waiver does not cover two different rules of one name', () => {
  const rows = [...EXACT, 'datafw,jump,10.9.9.9,10.4.1.4,tcp,22,allow', 'datafw,jump,any,10.4.1.4,any,any,allow'];
  const r = against(project(rows, text => text + waiver(', rule: jump')));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /2 different rules on 'datafw' are named 'jump'/);
});

test('parts whose rules cannot be recognised are named', () => {
  const file = project();
  writeFileSync(beside(file, 'design.addresses.yaml'), ADDRESSES.replace('address: 10.4.9.4, ', ''));
  against(file);
  assert.match(report(file), /no IP address[^\n]*shop-staging/i);
  assert.doesNotMatch(report(file), /Nothing was found in the rules given\./);
});

test('--against is refused by other commands', () => {
  for (const command of ['check', 'diff', 'compare', 'draft', 'discover', 'pipeline', 'render']) {
    const r = spawnSync(process.execPath, [bin, command, 'design.tenet.yaml', '--against', 'x.csv'], {cwd: dirname(project()), encoding: 'utf8'});
    assert.equal(r.status, 2, command);
    assert.match(r.stderr, /^Usage:/, command);
  }
});

test('check does not call a waiver of a real rule unused, and still names a broken one', () => {
  const run = more => spawnSync(process.execPath, [bin, 'check', 'design.tenet.yaml', '--repo', '.'],
    {cwd: dirname(project(EXACT, text => text + waiver(more))), encoding: 'utf8'}).stdout;
  assert.doesNotMatch(run(', rule: jump'), /covers no error/);
  assert.match(run(''), /needs "rule"/);
});

test('an export that cannot be read is named, not the design', () => {
  const file = project(['nope,x,any,any,tcp,1,allow']);
  assert.match(against(file).stderr, /^export\.csv: line 2: /);
  const missing = tenet(file, '--against', 'gone.csv');
  assert.match(missing.stderr, /^gone\.csv: it cannot be read/);
});

test('SEC-FW-02 is in the library and is not put on a part', () => {
  const file = project(EXACT, text => text.replace('controls: [', 'controls: [SEC-FW-02, '));
  const r = against(file);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /SEC-FW-02 is not put on a part/);
});

test('any-sided rules of other hosts are shown in their own table', () => {
  const file = project([...EXACT, 'datafw,theirs,any,172.16.0.9,tcp,443,allow']);
  const r = against(file);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(report(file), /## Open from or to any address[^]*\| datafw \| theirs \| any \| 172\.16\.0\.9 \|/);
});

test('a negated twin of a rule is not waived with it, and only one reason is given', () => {
  const file = project(EXACT, text => text + waiver(', rule: jump'));
  writeFileSync(beside(file, 'export.csv'), [`${HEAD},source-negate`, ...EXACT.map(row => `${row},`),
    'datafw,jump,10.9.9.9,10.4.1.4,tcp,22,allow,', 'datafw,jump,10.9.9.9,10.4.1.4,tcp,22,allow,true', ''].join('\n'));
  const r = against(file);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /different rules/);
  assert.doesNotMatch(r.stdout, /covers no error/);
});

test('a part reached by host name is named, though it sends from an address', () => {
  const file = project();
  writeFileSync(beside(file, 'design.addresses.yaml'), ADDRESSES.replace('address: 10.4.1.4', 'address: db.example.com, sends-from: 10.4.1.4'));
  against(file);
  assert.match(report(file), /no IP address[^\n]*shop-prod/i);
});
