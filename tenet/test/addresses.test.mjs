import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {covers, portsCover, prefixOf, readAddresses} from '../src/addresses.mjs';
import {readSide} from '../src/approved.mjs';
import {outputsFor} from '../src/pipeline.mjs';
import {write} from './zones-fixture.mjs';

const design = write();
const {arch} = await readSide(design);
const read = text => {
  writeFileSync(outputsFor(design).addresses, text);
  return readAddresses(design, arch);
};
const part = (address, id = 'shop-prod.db') => `parts:\n  ${id}: {address: ${JSON.stringify(address)}}\n`;
const port = value => `parts:\n  shop-prod.db: {ports: {TLS: ${JSON.stringify(value)}}}\n`;
const fails = (text, message, line) => assert.throws(() => read(text), error => {
  assert.equal(error.name, 'DesignError');
  assert.match(error.message, message);
  assert.equal(error.file, outputsFor(design).addresses);
  if (line) assert.equal(error.line, line);
  return true;
});

test('the address file sits beside the design', () => {
  assert.equal(outputsFor(design).addresses, join(dirname(design), 'design.addresses.yaml'));
  assert.equal(outputsFor(design).firewallMd, join(dirname(design), 'design.firewall.md'));
  assert.equal(outputsFor(design).firewallCsv, join(dirname(design), 'design.firewall.csv'));
});

test('no file is no addresses', () => assert.equal(readAddresses(design, arch).size, 0));

test('reads addresses and ports', () => {
  const got = read('parts:\n  shop-prod.db: {address: 10.20.3.10, ports: {TLS: 5432}}\n  shop-prod.api: {address: [10.20.2.4, 10.20.2.5]}\n');
  assert.deepEqual(got.get('shop-prod.db'), {address: ['10.20.3.10'], ports: new Map([['tls', '5432/tcp']])});
  assert.deepEqual(got.get('shop-prod.api'), {address: ['10.20.2.4', '10.20.2.5'], ports: new Map()});
  assert.deepEqual(read(part(['api.payments.example.invalid', '10.20.1.0/27', '2001:db8::/64'], 'payments')).get('payments').address,
    ['api.payments.example.invalid', '10.20.1.0/27', '2001:db8::/64']);
  assert.equal(read('').size, 0);
});

test('an unknown part or a firewall is an error with its line', () => {
  fails(part('10.0.0.1', 'shop-prd.db'), /no part called 'shop-prd\.db'/, 2);
  fails(part('10.0.0.1', 'edge'), /'edge' is a firewall/, 2);
});

test('an unknown key is an error', () => {
  fails('parts:\n  shop-prod.db: {adress: 10.0.0.1}\n', /no key called 'adress'/, 2);
  fails('part: {}\n', /no key called 'part'/);
  fails('parts: [a]\n', /"parts" is a map/);
  fails('parts:\n  shop-prod.db: 10.0.0.1\n', /is a map/);
  fails('parts:\n  shop-prod.db: {address: []}\n', /address/);
  fails('parts:\n  shop-prod.db: {address: 10.0.0.1}\n  shop-prod.db: {address: 10.0.0.2}\n', /unique/);
});

test('everything is refused', () => {
  for (const address of ['any', 'ANY', '*', '0.0.0.0', '0.0.0.0/0', '::', '::/0', '::ffff:0:0/96', '::ffff:10.0.0.1', '*.example.invalid'])
    fails(part(address), /shop-prod\.db/, 2);
});

test('an IPv6 range that reaches IPv4 is refused', () => {
  for (const address of ['::fffe:0:0/95', '::/65', '::/64', '::/96', '64:ff9b::/96', '64:ff9b::/64'])
    fails(part(address), /IPv4/);
  assert.equal(read(part(['::1', '2001:db8::/64'])).size, 1);
});

test('a number written in hex is not a host name', () => {
  for (const address of ['0x0', '0x7f000001', '10.0.0.0x5']) fails(part(address), /not an IP address/);
});

test('a range with host bits set is refused', () => {
  fails(part('10.20.1.5/24'), /write 10\.20\.1\.0\/24/);
  fails(part('2001:db8::1/64'), /write 2001:db8::\/64/);
});

test('a mistyped address is not a host name', () => {
  for (const address of ['10.0.0.300', '10.0.0', 'a b', 'fe80::1%eth0', '10.0.0.0/33', '10.0.0.0/', 'db.example.invalid/24', '', 7])
    fails(part(address), /shop-prod\.db/);
});

test('ports are checked', () => {
  for (const value of [0, 65536, '10-5', '443/icmp', 'https']) fails(port(value), /port/);
  const got = value => read(port(value)).get('shop-prod.db').ports.get('tls');
  assert.equal(got('53/udp'), '53/udp');
  assert.equal(got('8000-8010'), '8000-8010/tcp');
  assert.equal(got('443-443/TCP'), '443/tcp');
  fails('parts:\n  shop-prod.db: {ports: {TLS: 1, tls: 2}}\n', /twice/);
});

test('containment', () => {
  assert.equal(covers('10.0.0.0/24', '10.0.0.7'), true);
  assert.equal(covers('10.0.0.7', '10.0.0.0/24'), false);
  assert.equal(covers('10.0.0.0/24', '10.0.1.7'), false);
  assert.equal(covers('2001:db8::/32', '2001:db8:1::/48'), true);
  assert.equal(covers('10.0.0.0/8', '2001:db8::1'), false);
  assert.equal(covers('DB.example.invalid', 'db.example.invalid'), true);
  assert.equal(covers('db.example.invalid', '10.0.0.1'), false);
  assert.equal(portsCover('8000-8010/tcp', '8005/tcp'), true);
  assert.equal(portsCover('8000-8010/tcp', '8005/udp'), false);
  assert.equal(portsCover('8005/tcp', '8000-8010/tcp'), false);
  assert.deepEqual(prefixOf('10.0.0.1'), {family: 4, prefix: 32});
  assert.deepEqual(prefixOf('2001:db8::/48'), {family: 6, prefix: 48});
  assert.equal(prefixOf('db.example.invalid'), null);
});

test('a part may send from somewhere other than where it is reached', () => {
  const got = read('parts:\n  shop-prod.api: {address: 10.0.1.4, sends-from: 10.0.2.0/24}\n').get('shop-prod.api');
  assert.deepEqual([got.address, got.sendsFrom], [['10.0.1.4'], ['10.0.2.0/24']]);
  fails('parts:\n  shop-prod.api: {sends-from: any}\n', /means everything|not an IP/);
  fails('parts:\n  shop-prod.api: {sends-from: []}\n', /"sends-from" is empty/);
});

test('an address file ending .yml is pointed out, not passed over', () => {
  const file = write();
  writeFileSync(outputsFor(file).addresses.replace(/yaml$/, 'yml'), 'parts: {}\n');
  assert.throws(() => readAddresses(file, arch), /design\.addresses\.yaml/);
});
