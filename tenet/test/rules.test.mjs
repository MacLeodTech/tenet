import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readSide} from '../src/approved.mjs';
import {loadLibrary} from '../src/library.mjs';
import {run} from '../src/pipeline.mjs';
import {breaches, compareRules, limitsOf, ruleRows} from '../src/rules.mjs';
import {loadStandards} from '../src/standards.mjs';
import {convert} from '../src/yaml-to-calm.mjs';
import {write} from './zones-fixture.mjs';

const {arch} = await readSide(write());
const library = loadLibrary([fileURLToPath(new URL('../../controls', import.meta.url))]);
const part = (address, ports = {}) => ({address: [address].flat(), ports: new Map(Object.entries(ports))});
const addresses = entries => new Map(Object.entries(entries));
const rows = (entries = {}) => ruleRows(arch, addresses(entries)).rows;
const rule = (key, entries) => rows(entries).find(r => r.key === key);
const DB = 'datafw:shop-prod.api:shop-prod.db:TLS', IN = 'edge:customer:waf:HTTPS';

test('one rule for each firewall passed', () => {
  const found = ruleRows(arch, new Map());
  assert.deepEqual(found.rows.map(r => r.key).sort(), [DB, 'datafw:shop-staging.api:shop-staging.db:TLS', IN, 'inner:waf:shop-prod.web:HTTPS']);
  assert.equal(found.bare, 3);
});

test('nothing is guessed', () => {
  const {source, destination, port} = rule(DB);
  assert.deepEqual([source, destination, port], [null, null, null]);
});

test('the internet source reads any, unless an address is typed', () => {
  assert.equal(rule(IN).source, 'any');
  assert.deepEqual(rule(IN, {customer: part('10.9.0.0/24')}).source, ['10.9.0.0/24']);
});

test('the port follows the protocol written', () => {
  assert.equal(rule(DB, {'shop-prod.db': part('10.0.0.1', {https: '8443/tcp'})}).port, null);
  assert.equal(rule(DB, {'shop-prod.db': part('10.0.0.1', {tls: '5432/tcp'})}).port, '5432/tcp');
});

test('a connection written twice is one rule', async () => {
  const twice = await readSide(write({extra: '  - customer -> waf: HTTPS\n'}));
  assert.equal(ruleRows(twice.arch, new Map()).rows.length, 4);
});

test('ids that hold the separator do not make two rules one', async () => {
  const file = write({extra: '  - "x:y -> z": HTTPS\n  - "x -> y:z": HTTPS\n'});
  const text = readFileSync(file, 'utf8').replace('nodes:\n', ['nodes:', ...['x:y', 'z', 'x', 'y:z'].map((id, i) =>
    `  "${id}": {type: service, zone: ${i % 2 ? 'data' : 'app'}, environment: prod}`), ''].join('\n'));
  writeFileSync(file, text);
  const keys = ruleRows((await readSide(file)).arch, new Map()).rows.map(r => r.key);
  assert.equal(keys.length, 6);
  assert.equal(new Set(keys).size, 6);
});

test('limits', () => {
  const limits = limitsOf(library);
  const found = (address, ports) => breaches(rule(DB, {'shop-prod.db': part(address, ports)}), limits);
  assert.deepEqual(found('10.0.0.0/8').map(f => [f.element, f.control, f.severity, f.message]),
    [['shop-prod.db', 'SEC-FW-01', 'error', '10.0.0.0/8 is wider than /24']]);
  assert.deepEqual(found('10.0.0.0/24'), []);
  assert.equal(found('2001:db8::/48')[0].message, '2001:db8::/48 is wider than /64');
  assert.match(found('10.0.0.1', {tls: '8000-8001/tcp'})[0].message, /2 ports.*more than 1/);
  assert.match(found(Array.from({length: 17}, (_, i) => `10.0.0.${i}`))[0].message, /17 addresses.*more than 16/);
  assert.deepEqual(breaches(rule(IN), limits), []);
});

test('limits come from the library, else the defaults', () => {
  const defaults = {ipv4: 24, ipv6: 64, ports: 1, addresses: 16};
  assert.deepEqual(limitsOf(library), defaults);
  assert.deepEqual(limitsOf({}), defaults);
  assert.deepEqual(limitsOf({limits: {'control-id': 'SEC-FW-01', 'most-ports': 3}}), {...defaults, ports: 3});
  assert.throws(() => limitsOf({limits: {'most-ports': 'x'}}), /most-ports/);
  assert.throws(() => limitsOf({limits: {'widest-ipv4': 24}}), /widest-ipv4/);
});

test('status', () => {
  const before = rows({'shop-prod.db': part(['10.0.0.1', '10.0.0.2'])});
  const same = compareRules(before, rows({'shop-prod.db': part(['10.0.0.2', '10.0.0.1'])}));
  assert.deepEqual([...new Set(same.map(r => r.status))], ['approved']);
  const moved = compareRules(before, rows({'shop-prod.db': part('10.0.0.3')})).find(r => r.key === DB);
  assert.deepEqual([moved.status, moved.destination, moved.now.destination], ['changed', ['10.0.0.1', '10.0.0.2'], ['10.0.0.3']]);
  const without = before.filter(r => r.key !== DB);
  assert.equal(compareRules(before, without).find(r => r.key === DB).status, 'to close');
  assert.equal(compareRules(without, before).find(r => r.key === DB).status, 'not approved');
});

const refused = /SEC-FW-01 is not put on a part/;
test('SEC-FW-01 cannot be put on a part', () => {
  assert.throws(() => convert('nodes:\n  a: {type: service, controls: [SEC-FW-01: {most-ports: 100}]}\n', library), refused);
  assert.throws(() => convert('nodes:\n  a:\n    type: service\n    controls:\n      x:\n        requirements:\n          - config: {control-id: SEC-FW-01, most-ports: 100}\n', library), refused);
});

test('standards cannot require SEC-FW-01 of a part', () => {
  const dir = mkdtempSync(join(tmpdir(), 'std-'));
  mkdirSync(join(dir, 'controls', 'examples'), {recursive: true});
  writeFileSync(join(dir, 'controls', 'examples', 'sec-fw-01.control.json'),
    readFileSync(new URL('../../controls/examples/sec-fw-01.control.json', import.meta.url)));
  writeFileSync(join(dir, 'standards.yaml'), 'library: controls\nsets:\n  base:\n    - {control: SEC-FW-01, on: {node-type: service}}\n');
  assert.throws(() => loadStandards(dir), /SEC-FW-01 limits every rule/);
});

test('a waiver of SEC-FW-01 is not reported by check or render', async () => {
  const file = write({extra: 'waivers:\n  - {control: SEC-FW-01, element: shop-prod.db, reason: r, approved-by: a, expires: "2099-01-01"}\n'});
  const {findings} = await run(file, {offline: true});
  assert.deepEqual(findings.filter(f => f.control === 'SEC-FW-01'), []);
});

test('a source address is where the part sends from', () => {
  const found = rule(DB, {'shop-prod.api': {...part('10.0.1.4'), sendsFrom: ['10.0.2.0/24']}});
  assert.deepEqual(found.source, ['10.0.2.0/24']);
});
