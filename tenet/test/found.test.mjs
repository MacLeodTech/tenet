import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'yaml';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const beside = (file, name) => join(dirname(file), name);
const found = file => readFileSync(beside(file, 'design.addresses.found.yaml'), 'utf8');
const parts = file => parse(found(file)).parts;

/** The fixture design with each part of the shop mapped to a resource of its environment. */
function project() {
  const file = design(undefined, {block: text => text
    .replace('web: {type: webclient, zone: app}', 'web: {type: webclient, zone: app, runtime: {terraform-address: azurerm_linux_web_app.web}}')
    .replace('db:  {type: database, zone: data}', 'db:  {type: database, zone: data, runtime: {terraform-address: aws_db_instance.db}}')});
  return file;
}
const resource = (address, values) => ({address, type: address.split('.')[0], mode: 'managed', values});
function plan(file, {db = {port: 5432, fqdn: 'db.example.invalid'}, web = {default_hostname: 'web.example.invalid'}, more = []} = {}) {
  const path = beside(file, 'plan.json');
  writeFileSync(path, JSON.stringify({planned_values: {root_module: {resources: [
    resource('aws_db_instance.db', db), resource('azurerm_linux_web_app.web', web), ...more]}}}));
  return path;
}
const tenet = (file, ...args) => spawnSync(process.execPath, [bin, 'addresses', file, ...args], {cwd: dirname(file), encoding: 'utf8'});

test('writes the found file', () => {
  const file = project();
  const r = tenet(file, '--tfshow', plan(file), '--environment', 'prod');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(found(file), /^# Written by tenet from Terraform\. Put corrections in design\.addresses\.yaml\.\n/);
  assert.deepEqual(parts(file)['shop-prod.db'], {address: 'db.example.invalid', 'address-source': 'aws_db_instance.db',
    ports: {TLS: 5432}, 'port-source': 'aws_db_instance.db'});
  assert.equal(parts(file)['shop-prod.web'].address, 'web.example.invalid');
  assert.ok(!Object.keys(parts(file)).some(id => id.startsWith('shop-staging')));
  assert.match(r.stdout, /shop-prod\.api.*runtime\.terraform-address/);
});

test('one environment replaces only its own parts', () => {
  const file = project();
  assert.equal(tenet(file, '--tfshow', plan(file), '--environment', 'staging').status, 0);
  assert.equal(tenet(file, '--tfshow', plan(file, {db: {fqdn: 'other.example.invalid'}}), '--environment', 'prod').status, 0);
  assert.equal(parts(file)['shop-staging.db'].address, 'db.example.invalid');
  assert.equal(parts(file)['shop-prod.db'].address, 'other.example.invalid');
});

test('parts of two environments are not filled from one resource', () => {
  const file = project();
  const r = tenet(file, '--tfshow', plan(file));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(parts(file), {});
  assert.match(r.stdout, /more than one environment.*--environment/);
});

test('a found port goes to the one protocol the part receives', () => {
  const file = project();
  writeFileSync(file, `${readFileSync(file, 'utf8')}  - shop-prod.web -> shop-prod.db: HTTPS\n`);
  const r = tenet(file, '--tfshow', plan(file), '--environment', 'prod');
  assert.equal(parts(file)['shop-prod.db'].ports, undefined);
  assert.match(r.stdout, /shop-prod\.db.*port.*2 protocols/);
});

test('--check writes nothing and says when the file is out of date', () => {
  const file = project();
  const args = ['--tfshow', plan(file), '--environment', 'prod'];
  assert.equal(tenet(file, ...args, '--check').status, 1);
  assert.equal(existsSync(beside(file, 'design.addresses.found.yaml')), false);
  assert.equal(tenet(file, ...args).status, 0);
  assert.equal(tenet(file, ...args, '--check').status, 0);
  const before = found(file);
  plan(file, {db: {fqdn: 'moved.example.invalid'}});
  assert.equal(tenet(file, ...args, '--check').status, 1);
  assert.equal(found(file), before);
});

test('everything unknown gives an empty file and a reason for each part', () => {
  const file = project();
  const r = tenet(file, '--tfshow', plan(file, {db: {}, web: {}}), '--environment', 'prod');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(parts(file), {});
  assert.match(r.stdout, /shop-prod\.db.*states no address/);
});

test('a found value that means everything is left out', () => {
  const file = project();
  const r = tenet(file, '--tfshow', plan(file, {db: {fqdn: '*.example.invalid'}}), '--environment', 'prod');
  assert.equal(parts(file)['shop-prod.db'], undefined);
  assert.match(r.stdout, /shop-prod\.db.*not an IP address/);
});

test('a file tenet did not write is left alone', () => {
  const file = project();
  writeFileSync(beside(file, 'design.addresses.found.yaml'), 'parts: {}\n');
  const r = tenet(file, '--tfshow', plan(file), '--environment', 'prod');
  assert.equal(r.status, 2);
  assert.equal(found(file), 'parts: {}\n');
});

test('an unreadable plan or a missing one exits 2', () => {
  const file = project();
  writeFileSync(beside(file, 'bad.json'), 'nope');
  assert.equal(tenet(file, '--tfshow', 'bad.json').status, 2);
  assert.equal(tenet(file).status, 2);
});
