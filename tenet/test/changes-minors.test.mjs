import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {design} from './changes-fixture.mjs';

process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'cache-'));
const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const controlsDir = fileURLToPath(new URL('../../controls', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
  '-c', 'init.defaultBranch=main', '-c', 'tag.gpgSign=false', '-c', 'commit.gpgSign=false', ...args], {cwd, encoding: 'utf8'});
const tenet = (...args) => spawnSync(process.execPath, [bin, 'diff', ...args], {encoding: 'utf8'});
const between = async (was, now) => changes(await readSide(design(was)), await readSide(design(now)));
const lines = list => list.map(c => `${c.group} ${c.message}`);
const SAME = ['title: Zoned shop', 'title: Zoned shop'];
const named = id => ['- customer -> waf: HTTPS', `- customer -> waf: {protocol: HTTPS, unique-id: ${id}}`];

test('a changed connection or relationship id is warned about and noted, and passes', async () => {
  const list = await between(named('old'), named('new'));
  assert.deepEqual(lines(list), ['noted customer -> waf connection id: old -> new']);
  const r = tenet(design(named('old')), design(named('new')));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /WARNING\s+new\s+customer -> waf connection id: old -> new/);
  const held = id => design(() => `nodes:\n  box: {type: system}\n  m: {type: service}\nrelationships:\n  - {unique-id: ${id}, relationship-type: {composed-of: {container: box, nodes: [m]}}}\n`);
  assert.deepEqual(lines(changes(await readSide(held('a')), await readSide(held('b')))), ["noted the relationship of 'box' id: a -> b"]);
});

test('a refused change list also marks the old change grid out of date', () => {
  const approved = design(), built = design();
  assert.equal(tenet(approved, built).status, 0);
  writeFileSync(join(dirname(built), 'design.changes.md'), 'mine\n');
  assert.equal(tenet(approved, built).status, 2);
  assert.match(readFileSync(join(dirname(built), 'design.changes.zones.svg'), 'utf8'), /tenet-banner/);
});

test('a new part says it is outside, and a new connection which firewalls it passes', async () => {
  const outside = await between(SAME, ['  waf:', '  mail: {type: service, zone: internet, runtime: {external: true}}\n  waf:']);
  assert.ok(lines(outside).includes("board part 'mail' is new (an outside system)"), lines(outside).join('\n'));
  const direct = await between(SAME, ['  - customer -> waf: HTTPS\n', '  - customer -> waf: HTTPS\n  - customer -> shop-prod.db: TLS\n']);
  assert.match(lines(direct).join('\n'), /connection customer -> shop-prod\.db \(TLS\) is new, passing /);
  const bare = await between(['  inner: {type: network, guards: [dmz, app]}\n', ''],
    t => t.replace('  inner: {type: network, guards: [dmz, app]}\n', '').replace('  - customer -> waf: HTTPS\n', '  - customer -> waf: HTTPS\n  - waf -> shop-prod.db: TLS\n'));
  assert.match(lines(bare).join('\n'), /waf -> shop-prod\.db \(TLS\) is new, passing /);
});

test('a production environment or DMZ that is gone is a security change', async () => {
  const gone = await between(SAME, t => t.replace('prod: {name: Production, production: true}', 'live: {name: Live}').replaceAll('environment: prod', 'environment: live'));
  assert.ok(lines(gone).includes("security production environment 'prod' is approved but gone"), lines(gone).join('\n'));
  const dmz = await between(SAME, t => t.replaceAll('dmz', 'front').replace('dmz: true', 'dmz: false'));
  assert.match(lines(dmz).join('\n'), /security DMZ zone 'dmz' is approved but gone/);
});

test('renaming a part that had no description of its own is one line', async () => {
  const list = await between(SAME, ['waf: {type: network,', 'waf: {type: network, name: Edge filter,']);
  assert.deepEqual(lines(list), ["noted 'waf' name: waf -> Edge filter"]);
});

const address = value => ['waf: {type: network, zone: dmz, environment: prod', `waf: {type: network, zone: dmz, environment: prod, runtime: {terraform-address: ${value}}`];

test('a renamed address and a changed id are worth a look: warned, counted and listed apart, and pass', () => {
  const approved = design(address('a.one')), built = design(t => t.replace(...address('a.two')).replace(...named('new')));
  const r = tenet(approved, built);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /WARNING\s+waf\s+'waf' terraform-address: a\.one -> a\.two/);
  assert.match(r.stdout, /Compared with .+design\.tenet\.yaml\. For the board: 0 security, 0 other\. Worth a look: 2\. Noted: 0\./);
  const list = readFileSync(join(dirname(built), 'design.changes.md'), 'utf8');
  assert.match(list, /0 security, 0 other/);
  assert.match(list, /## Noted, but worth a look\n\n\|[^#]*terraform-address[^#]*\n## Noted only/);
  assert.doesNotThrow(() => JSON.parse(tenet(approved, built, '--format', 'json').stdout));
});

test('the wording of a group of controls is noted', async () => {
  const group = words => ['waf: {type: network,', `waf: {type: network, controls: {x: {description: ${words}, requirements: [{requirement-url: "https://example.invalid/a", config: {a: 1}}]}},`];
  assert.deepEqual(lines(await between(group('old'), group('new'))), ["noted 'waf' description of control group x: old -> new"]);
});

/** A tagged repository; move() puts the tag on a new commit. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-'));
  git(dir, 'init', '-q');
  const move = () => {
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'c', '--allow-empty');
    git(dir, 'tag', '-f', '-a', '-m', 'v', 'v1');
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), {recursive: true});
    writeFileSync(join(dir, name), text);
  }
  move();
  return {dir, move};
}

test('a moved approval tag needs --update-approval; --update-standards is not enough', () => {
  const board = repo({'d.tenet.yaml': 'nodes:\n  a: {type: service}\n'});
  const file = design(() => `nodes:\n  a: {type: service}\napproved: {source: ${JSON.stringify(pathToFileURL(board.dir).href)}, version: v1, design: d.tenet.yaml}\n`);
  assert.equal(tenet(file).status, 0);
  process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'cache-'));
  board.move();
  const refused = tenet(file, '--update-standards');
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /--update-approval/);
  const accepted = tenet(file, '--update-approval');
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
});

test('--update-standards reaches the design being compared', () => {
  const standards = repo({'standards.yaml': 'library: ./library\nsets:\n  net:\n    - {control: SEC-ZONE-01, on: {relationship: connects}}\n'});
  cpSync(controlsDir, join(standards.dir, 'library'), {recursive: true});
  standards.move();
  const file = design(() => `standards: {source: ${JSON.stringify(pathToFileURL(standards.dir).href)}, version: v1, sets: [net]}\nnodes:\n  a: {type: service}\n`);
  const plain = design(() => 'nodes:\n  a: {type: service}\n');
  assert.notEqual(tenet(plain, file).status, 2);
  process.env.TENET_CACHE = mkdtempSync(join(tmpdir(), 'cache-'));
  standards.move();
  assert.equal(tenet(plain, file).status, 2);
  const r = tenet(plain, file, '--update-standards');
  assert.notEqual(r.status, 2, r.stdout + r.stderr);
});

test('a weaker protocol is a security change; any other protocol change needs the board', async () => {
  const using = protocols => text => text.replace('  - customer -> waf: HTTPS\n', protocols.map((p, i) =>
    `  - customer -> waf: {${p ? `protocol: ${p}, ` : ''}unique-id: c${i}}\n`).join(''));
  const group = async (was, now) => (await between(using(was), using(now))).find(c => / protocol: /.test(c.message))?.group;
  for (const [was, now] of [['HTTPS', 'HTTP'], ['TLS', 'TCP'], ['mTLS', 'HTTPS'], ['SFTP', 'FTP'], ['HTTPS', 'gopher'], ['HTTPS', null]])
    assert.equal(await group([was], [now]), 'security', `${was} -> ${now}`);
  for (const [was, now] of [['HTTP', 'HTTPS'], ['HTTPS', 'mTLS'], ['HTTPS', 'TLS'], ['HTTP', 'TCP'], [null, 'HTTP'], ['HTTP', null]])
    assert.equal(await group([was], [now]), 'board', `${was} -> ${now}`);
  assert.equal(await group(['HTTPS', 'HTTPS'], ['HTTPS', 'HTTP']), 'security', 'one of two copies');
  assert.equal(await group(['HTTPS', 'HTTP'], ['HTTP', 'HTTP']), 'security', 'the encrypted copy');
  assert.equal(await group(['HTTPS'], ['HTTPS', 'HTTP']), 'security', 'a weaker copy added');
  assert.equal(await group(['HTTPS'], ['https']), 'board', 'only the spelling');
});
