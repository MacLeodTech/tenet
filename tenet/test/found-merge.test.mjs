import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAddresses, sourceOf} from '../src/addresses.mjs';
import {readSide} from '../src/approved.mjs';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const beside = (file, name) => join(dirname(file), name);
const typed = (file, text) => writeFileSync(beside(file, 'design.addresses.yaml'), `parts:\n${text}`);
const code = (file, text) => writeFileSync(beside(file, 'design.addresses.found.yaml'), `# Written by tenet from Terraform.\nparts:\n${text}`);
const read = async (t, f) => {
  const file = design();
  if (t !== null) typed(file, t);
  if (f !== null) code(file, f);
  return readAddresses(file, (await readSide(file)).arch);
};
const DB = 'datafw:shop-prod.api:shop-prod.db:TLS';
const SUBNET = '  shop-prod.db: {address: 10.30.3.0/24, address-source: subnet azurerm_subnet.data}\n';

test('typed wins value by value', async () => {
  const got = (await read('  shop-prod.db: {address: 10.30.3.4}\n',
    '  shop-prod.db: {address: 10.30.3.0/24, address-source: subnet azurerm_subnet.data, ports: {TLS: 5432}, port-source: aws_db_instance.db}\n'))
    .get('shop-prod.db');
  assert.deepEqual(got.address, ['10.30.3.4']);
  assert.equal(got.ports.get('tls'), '5432/tcp');
  assert.deepEqual(got.from, {ports: new Map([['tls', 'aws_db_instance.db']])});
  assert.equal(got.says, undefined);   // a typed host inside a found subnet agrees
});

test('a disagreement is said, for an address, a source and a port', async () => {
  const got = (await read('  shop-prod.api: {address: 10.30.3.9, ports: {HTTPS: 443}}\n',
    '  shop-prod.api: {address: 10.30.4.1, sends-from: 10.30.8.0/24, ports: {HTTPS: 8443}}\n')).get('shop-prod.api');
  assert.deepEqual(got.says, ['code says it is reached at 10.30.4.1', 'code says it sends from 10.30.8.0/24', 'code says HTTPS is port 8443/tcp']);
});

test('a found address is where a part is reached, never where it sends from', async () => {
  const found = await read(null, '  shop-prod.api: {address: 10.30.3.9}\n');
  assert.deepEqual(sourceOf(found.get('shop-prod.api')), []);
  const sends = await read(null, '  shop-prod.api: {address: 10.30.3.9, sends-from: 10.30.8.0/24, sends-from-source: subnet x}\n');
  assert.deepEqual(sourceOf(sends.get('shop-prod.api')), ['10.30.8.0/24']);
});

test('a part gone from the design is skipped, and a found value is refused as a typed one is', async () => {
  assert.equal((await read(null, '  gone: {address: 10.0.0.1}\n')).size, 0);
  await assert.rejects(read(null, '  shop-prod.db: {address: any}\n'), /shop-prod\.db/);
  await assert.rejects(read('  gone: {address: 10.0.0.1}\n', null), /no part called 'gone'/);
});

const tenet = (file, ...args) => spawnSync(process.execPath, [bin, ...args], {cwd: dirname(file), encoding: 'utf8'});
function project(boardFound, teamFound = boardFound, teamTyped = null) {
  const board = design();
  code(board, boardFound);
  const file = design(t => `${t}approved: {source: ${JSON.stringify(dirname(board))}, design: design.tenet.yaml}\n`);
  code(file, teamFound);
  if (teamTyped) typed(file, teamTyped);
  return {board, file};
}

test('the rule list reads a found subnet as one, and names each source in the CSV', () => {
  const found = `${SUBNET}  shop-prod.api: {sends-from: 10.30.3.0/24, sends-from-source: azurerm_network_interface.api}\n`;
  const waf = '  waf: {address: 10.1.0.4, ports: {HTTPS: 443}}\n';
  const {board, file} = project(found, found, waf);
  typed(board, waf);
  writeFileSync(beside(file, 'design.firewall.csv'), 'rule,firewall,from,from address,to,to address,protocol,port,status\n');
  const r = tenet(file, 'rules', 'design.tenet.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const md = readFileSync(beside(file, 'design.firewall.md'), 'utf8');
  assert.match(md, /10\.30\.3\.0\/24 \(subnet\)/);
  assert.match(md, /10\.30\.3\.0\/24 \(code\)/);
  const csv = readFileSync(beside(file, 'design.firewall.csv'), 'utf8');
  assert.match(csv, /^rule,firewall,from,from address,from address source,to,to address,to address source,protocol,port,port source,status\n/);
  assert.match(csv, /"any \(internet\)","",/);
});

test('a disagreement is a problem of the rule and does not fail the job', () => {
  const found = '  shop-prod.db: {address: 10.30.3.0/24}\n';
  const {file} = project(found, found, '  shop-prod.db: {address: 10.9.9.9}\n');
  const r = tenet(file, 'rules', 'design.tenet.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(readFileSync(beside(file, 'design.firewall.md'), 'utf8'), /shop\\?-prod\.db: code says it is reached at 10\.30\.3\.0\/24/);
});

test('tenet diff calls a wider found value a security change', () => {
  const {file} = project('  shop-prod.db: {address: 10.30.3.4}\n', SUBNET);
  const r = tenet(file, 'diff', 'design.tenet.yaml');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\[security\] 'shop-prod\.db' address: 10\.30\.3\.4 -> 10\.30\.3\.0\/24/);
});

test('a found file in the approval that links outside is refused', () => {
  const {board, file} = project(SUBNET);
  const elsewhere = design();
  code(elsewhere, SUBNET);
  spawnSync('rm', [beside(board, 'design.addresses.found.yaml')]);
  symlinkSync(beside(elsewhere, 'design.addresses.found.yaml'), beside(board, 'design.addresses.found.yaml'));
  const r = tenet(file, 'rules', 'design.tenet.yaml');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /outside the approved design/);
});

test('tenet addresses says where typed and found disagree', () => {
  const file = design(undefined, {block: t => t.replace('db:  {type: database, zone: data}', 'db:  {type: database, zone: data, runtime: {terraform-address: aws_db_instance.db}}')});
  typed(file, '  shop-prod.db: {address: 10.9.9.9}\n');
  writeFileSync(beside(file, 'plan.json'), JSON.stringify({values: {root_module: {resources: [
    {address: 'aws_db_instance.db', type: 'aws_db_instance', mode: 'managed', values: {id: 'db-id'}},
    {address: 'azurerm_private_endpoint.db', type: 'azurerm_private_endpoint', mode: 'managed',
      values: {private_service_connection: [{private_connection_resource_id: 'db-id', private_ip_address: '10.30.3.4'}]}}]}}}));
  const r = tenet(file, 'addresses', 'design.tenet.yaml', '--tfshow', 'plan.json', '--environment', 'prod');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /shop-prod\.db: code says it is reached at 10\.30\.3\.4/);
});

test('a range from a subnet is marked as one, whatever else the value came from', () => {
  const found = '  shop-prod.db: {address: [10.30.3.4, 10.30.4.0/24], address-source: "azurerm_network_interface.db, subnet azurerm_subnet.data"}\n';
  const {file} = project(found);
  assert.equal(tenet(file, 'rules', 'design.tenet.yaml').status, 0);
  assert.match(readFileSync(beside(file, 'design.firewall.md'), 'utf8'), /10\.30\.4\.0\/24 \(subnet\)/);
});

test('an empty source typed into the found file does not make a found value read as typed', async () => {
  const got = (await read(null, '  shop-prod.api: {address: 10.30.3.9, address-source: ""}\n')).get('shop-prod.api');
  assert.equal(got.from.address, 'code');
  assert.deepEqual(sourceOf(got), []);
});

test('a found port is marked in the list and in the CSV', () => {
  const found = '  shop-prod.db: {address: 10.30.3.4, ports: {TLS: 5432}, port-source: aws_db_instance.db}\n';
  const {file} = project(found);
  assert.equal(tenet(file, 'rules', 'design.tenet.yaml').status, 0);
  assert.match(readFileSync(beside(file, 'design.firewall.md'), 'utf8'), /5432\/tcp \(code\)/);
  const csv = readFileSync(beside(file, 'design.firewall.csv'), 'utf8');
  assert.match(csv, /,protocol,port,port source,status\n/);
});
