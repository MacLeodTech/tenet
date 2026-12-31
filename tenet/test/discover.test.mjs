import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

process.env.TENET_GITLEAKS = 'off';
const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../../tests/discover/fixture', import.meta.url));
const tenet = (cwd, ...args) => spawnSync(process.execPath, [bin, ...args], {cwd, encoding: 'utf8'});

/** A Git repository holding the fixture, or these files. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'discover-'));
  if (files) {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), {recursive: true});
      writeFileSync(join(dir, name), text);
    }
  } else cpSync(FIXTURE, dir, {recursive: true});
  execFileSync('git', ['init', '-q'], {cwd: dir});
  execFileSync('git', ['add', '-A', '-f'], {cwd: dir});
  return dir;
}

test('discover writes a design that renders, its diagram and where everything came from', () => {
  const dir = repo();
  const r = tenet(dir, 'discover');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const yaml = readFileSync(join(dir, 'draft.tenet.yaml'), 'utf8');
  assert.match(yaml, /^ {2}api: \{type: service, .*# compose\.yaml:6 compose service$/m);
  assert.match(yaml, /^ {2}- web -> api: HTTP +# compose\.yaml:5 setting API_URL$/m);
  assert.match(yaml, /^ {2}# worker: \{type: service\} +# .*worker\/package\.json:1 source code$/m);
  assert.ok(existsSync(join(dir, 'draft.svg')));
  const evidence = JSON.parse(readFileSync(join(dir, 'discover.json'), 'utf8'));
  assert.ok(evidence.items.some(i => i.id === 'api -> db' && i.certainty === 'fact' && i.by === 'script'));
  const again = tenet(dir, 'render', 'draft.tenet.yaml');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  for (const name of readdirSync(dir).filter(n => /^(draft|discover)/.test(n)))
    assert.doesNotMatch(readFileSync(join(dir, name), 'utf8'), /hunter2/, name);
  assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
});

test('discover gives the same bytes for the same files', () => {
  const [a, b] = [repo(), repo()];
  for (const dir of [a, b]) tenet(dir, 'discover');
  for (const name of ['draft.tenet.yaml', 'discover.json', 'draft.svg'])
    assert.equal(readFileSync(join(a, name), 'utf8'), readFileSync(join(b, name), 'utf8'), name);
});

test('discover never writes over a design', () => {
  const dir = repo();
  writeFileSync(join(dir, 'draft.tenet.yaml'), 'mine\n');
  const r = tenet(dir, 'discover');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /already exists/);
  assert.equal(readFileSync(join(dir, 'draft.tenet.yaml'), 'utf8'), 'mine\n');
  assert.ok(!existsSync(join(dir, 'discover.json')));
});

test('a repository with nothing that deploys says so and writes nothing', () => {
  const dir = repo({'README.md': 'hello\n'});
  const r = tenet(dir, 'discover');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /nothing that deploys/);
  assert.ok(!existsSync(join(dir, 'draft.tenet.yaml')));
});

test('discover names what it did not read', () => {
  const dir = repo({'compose.yaml': 'services:\n  api: {image: x}\n', '.env': 'A=1\n', 'tests/compose.yaml': 'services: {}\n'});
  const r = tenet(dir, 'discover');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\.env \(holds secrets by its name\)/);
  assert.match(r.stdout, /tests\/compose\.yaml \(test folder\)/);
});

const SECRETIVE = {'compose.yaml': 'services:\n  api: {image: x}\n  queue: {image: rabbitmq}\n',
  'app/main.rb': 'send_to("queue")\nPASSWORD = "hunter2hunter2"\n', '.env': 'A=1\n'};
const add = (dir, additions) => {
  writeFileSync(join(dir, 'additions.json'), JSON.stringify(additions));
  return tenet(dir, 'discover', '--add', 'additions.json');
};
const link = {kind: 'link', from: 'api', to: 'queue', protocol: 'AMQP', file: 'app/main.rb', line: 1, quote: 'send_to("queue")'};
const draftOf = dir => readFileSync(join(dir, 'draft.tenet.yaml'), 'utf8');

test('what the agent adds with a real quote enters the draft, marked as the agent\'s', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  const r = add(dir, {add: [link, {kind: 'part', id: 'mailer', type: 'service', file: 'app/main.rb', line: 1, quote: 'send_to("queue")'}]});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(draftOf(dir), /^ {2}- api -> queue: AMQP +# app\/main\.rb:1 found by the agent$/m);
  assert.match(draftOf(dir), /^ {2}mailer: \{type: service\}/m);
  const {items} = JSON.parse(readFileSync(join(dir, 'discover.json'), 'utf8'));
  assert.equal(items.find(i => i.id === 'api -> queue').by, 'agent');
  const before = draftOf(dir);
  assert.equal(add(dir, {add: [link]}).status, 0);
  assert.equal(draftOf(dir), before, 'adding it again changes nothing');
});

test('a claim whose evidence does not hold is dropped and said so', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  const before = draftOf(dir);
  const r = add(dir, {add: [{...link, line: 2}, {...link, file: '.env', quote: 'A=1'}, {...link, to: 'nowhere'},
    {...link, line: 2, quote: 'PASSWORD = "hunter2hunter2"'}, {...link, protocol: 'carrier pigeon'}]});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Dropped 5 of 5/);
  assert.equal(draftOf(dir), before);
  assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
});

test('a doubt is reported and removes nothing', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  const before = draftOf(dir);
  const r = add(dir, {doubt: [{id: 'queue', reason: 'nothing sends to it', file: 'compose.yaml', line: 3, quote: 'queue: {image: rabbitmq}'}]});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /queue: nothing sends to it/);
  assert.equal(draftOf(dir), before);
});

test('a draft a person has edited is not written over', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  writeFileSync(join(dir, 'draft.tenet.yaml'), `${draftOf(dir)}# mine\n`);
  const r = add(dir, {add: [link]});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /has been edited/);
  assert.match(draftOf(dir), /# mine/);
});

test('a line that only names where a secret is kept can be quoted', () => {
  const dir = repo({...SECRETIVE, 'infra/gateway.tf': '  key_vault_secret_id = var.certificate_secret_id\n  password = "hunter2hunter2"\n'});
  tenet(dir, 'discover');
  const from = line => ({...link, file: 'infra/gateway.tf', line: 1, quote: line});
  const r = add(dir, {add: [from('key_vault_secret_id = var.certificate_secret_id'), {...from('password = "hunter2hunter2"'), line: 2}]});
  assert.match(r.stdout, /Dropped 1 of 2/);
  assert.match(r.stdout, /gateway\.tf:2: the line holds a secret/);
});

test('a link to a part that was refused does not bring it back', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  const before = draftOf(dir);
  const r = add(dir, {add: [{...link, to: 'ghost'}, {kind: 'part', id: 'ghost', type: 'service', file: 'app/main.rb', line: 1, quote: 'not there'}]});
  assert.match(r.stdout, /Dropped 2 of 2/);
  assert.equal(draftOf(dir), before);
});

test('a second quote for a part, in a later run, does not add another part', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  const mailer = {kind: 'part', id: 'mailer', type: 'service', file: 'app/main.rb', line: 1, quote: 'send_to("queue")'};
  add(dir, {add: [mailer]});
  add(dir, {add: [{...mailer, file: 'compose.yaml', quote: 'services:'}]});
  assert.match(draftOf(dir), /^ {2}mailer:/m);
  assert.doesNotMatch(draftOf(dir), /mailer-2/);
});

test('discover writes over none of the files it makes', () => {
  for (const name of ['draft.svg', 'draft.architecture.json', 'discover.json']) {
    const dir = repo();
    writeFileSync(join(dir, name), 'mine');
    const r = tenet(dir, 'discover');
    assert.equal(r.status, 2, name);
    assert.match(r.stderr, /already exists/);
    assert.equal(readFileSync(join(dir, name), 'utf8'), 'mine');
    assert.ok(!existsSync(join(dir, 'draft.tenet.yaml')));
  }
});

test('a run that takes too long is stopped and says so', async () => {
  const {discover} = await import('../src/discover.mjs');
  const dir = repo();
  await assert.rejects(discover({repo: dir, out: join(dir, 'draft.tenet.yaml')}, {timeout: 1}), /longer than/);
  assert.ok(!existsSync(join(dir, 'draft.tenet.yaml')));
});

test('discover reads rendered manifests, asks for them again with --add, and keeps none of their values', () => {
  const dir = repo({'README.md': 'hello\n'});
  const rendered = join(mkdtempSync(join(tmpdir(), 'rendered-')), 'rendered.yaml');
  writeFileSync(rendered, ['# Source: shop/templates/secret.yaml', 'apiVersion: v1', 'kind: Secret', 'metadata: {name: s}',
    'stringData: {password: hunter2}', '---', '# Source: shop/templates/api.yaml', 'apiVersion: apps/v1', 'kind: Deployment',
    'metadata: {name: api}', 'spec: {template: {spec: {containers: [{image: x, env: [{name: TOKEN, value: hunter2}]}]}}}', ''].join('\n'));
  const r = tenet(dir, 'discover', '--manifests', rendered);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(readFileSync(join(dir, 'draft.tenet.yaml'), 'utf8'),
    /^ {2}api: \{type: service, .*# rendered\.yaml:9 kubernetes workload from shop\/templates\/api\.yaml$/m);
  for (const name of readdirSync(dir).filter(n => /^(draft|discover)/.test(n)))
    assert.doesNotMatch(readFileSync(join(dir, name), 'utf8'), /hunter2/, name);
  assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
  writeFileSync(join(dir, 'add.json'), '{}');
  const without = tenet(dir, 'discover', '--add', 'add.json');
  assert.equal(without.status, 2);
  assert.match(without.stderr, /give --manifests as on the first run/);
  const again = tenet(dir, 'discover', '--add', 'add.json', '--manifests', rendered);
  assert.equal(again.status, 0, again.stdout + again.stderr);
});

test('discover --arm reads a compiled template, and --add asks for it again', () => {
  const template = {$schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    resources: [{type: 'Microsoft.Web/sites', name: 'shop-api', dependsOn: ['shop-db']},
      {type: 'Microsoft.Sql/servers', name: 'shop-db'}]};
  const dir = repo({'main.bicep': '// compiled outside tenet\n', 'app/note.txt': 'hello\n'});
  writeFileSync(join(dir, 'main.json'), JSON.stringify(template, null, 2));   // not tracked, as a build's output
  const r = tenet(dir, 'discover', '--arm', 'main.json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(draftOf(dir), /^ {2}shop-api: \{type: service\} +# main\.json:\d+ arm resource$/m);
  assert.match(draftOf(dir), /^ {2}# - shop-api -> shop-db: TCP +# main\.json:\d+ arm dependsOn$/m);
  const without = tenet(dir, 'discover', '--add', 'none.json');
  assert.equal(without.status, 2);
  assert.match(without.stderr, /give --arm as on the first run/);
});

test('discover takes CloudFormation output that Git does not track, and wants it again with --add', () => {
  const dir = repo({'readme.txt': 'x\n'});
  writeFileSync(join(dir, 'a.template.json'), JSON.stringify({Resources: {Jobs: {Type: 'AWS::SQS::Queue'}}}));
  writeFileSync(join(dir, 'b.template.json'), JSON.stringify({Resources: {Vault: {Type: 'AWS::SecretsManager::Secret'}}}));
  const r = tenet(dir, 'discover', '--cloudformation', 'a.template.json', '--cloudformation', 'b.template.json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const yaml = readFileSync(join(dir, 'draft.tenet.yaml'), 'utf8');
  assert.match(yaml, /^ {2}jobs: \{type: database\} +# a\.template\.json:1 cloudformation resource$/m);
  assert.match(yaml, /^ {2}vault: /m);
  writeFileSync(join(dir, 'add.json'), '{}');
  const without = tenet(dir, 'discover', '--add', 'add.json');
  assert.equal(without.status, 2);
  assert.match(without.stderr, /--cloudformation/);
});

test('a claim is dropped once the line it was quoted from says something else', () => {
  const dir = repo(SECRETIVE);
  tenet(dir, 'discover');
  assert.equal(add(dir, {add: [link]}).status, 0);
  assert.match(draftOf(dir), /api -> queue: AMQP/);
  // Still there: a later run keeps it.
  assert.equal(add(dir, {}).status, 0);
  assert.match(draftOf(dir), /api -> queue: AMQP/);
  writeFileSync(join(dir, 'app/main.rb'), '# gone\n');
  const r = add(dir, {});
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(draftOf(dir), /api -> queue: AMQP/);
  assert.match(r.stdout, /Dropped an earlier claim: app\/main\.rb:1 no longer says what it did/);
});
