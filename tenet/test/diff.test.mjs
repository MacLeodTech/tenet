import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const approved = `nodes:
  shop: {type: system, contains: [web, api, db]}
  web: {type: webclient, name: Web app}
  api: {type: service, controls: [SEC-AUTHN-01]}
  db: {type: database}
connects:
  - web -> api: {protocol: HTTPS, unique-id: front-door}
  - api -> db: JDBC
`;

function diff(asBuilt, design = approved) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  writeFileSync(join(dir, 'approved.tenet.yaml'), design);
  writeFileSync(join(dir, 'as-built.tenet.yaml'), asBuilt);
  const r = spawnSync(process.execPath, [bin, 'diff', 'approved.tenet.yaml', 'as-built.tenet.yaml', '--format', 'json'],
    {cwd: dir, encoding: 'utf8'});
  return {...r, findings: () => JSON.parse(r.stdout), messages: () => JSON.parse(r.stdout).map(f => f.message),
    svg: () => readFileSync(join(dir, 'as-built.diff.svg'), 'utf8')};
}

test('different wording and no custom connection id is no change', () => {
  const r = diff(approved.replace('Web app', 'The front end').replace(', unique-id: front-door', ', description: hello'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.findings().map(f => f.group), ['noted', 'noted', 'noted']);
  assert.match(r.svg(), /No change needs the board/);
});

test('a changed icon is no change', () => {
  assert.deepEqual(diff(approved.replace('db: {type: database}', 'db: {type: database, icon: cache}')).findings().map(f => f.group), ['noted']);
});

test('an added part and a removed connection', () => {
  const r = diff(`${approved.replace('  - api -> db: JDBC\n', '  - api -> cache: TCP\n')
    .replace('connects:', '  cache: {type: database}\nconnects:')}`);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.findings().map(f => [f.severity, f.source, f.element]),
    [['error', 'diff', 'cache'], ['error', 'diff', 'r-api-cache'], ['error', 'diff', 'r-api-db']]);
  assert.match(r.svg(), /class="tenet-added" data-for="cache"/);
  assert.match(r.svg(), /<polyline class="tenet-added" data-for="r-api-cache"/);
  assert.match(r.svg(), /<polyline class="tenet-removed" data-for="r-api-db"/);
  assert.match(r.svg(), /class="tenet-subtitle"[^>]*>Compared with the approved design</);
  assert.doesNotMatch(r.svg(), /No differences/);
});

test('a weaker protocol names both values', () => {
  const [message, ...rest] = diff(approved.replace('HTTPS', 'HTTP')).messages();
  assert.deepEqual(rest, []);
  assert.match(message, /HTTPS.*HTTP\b/);
});

test('a changed type and a lost control', () => {
  const r = diff(approved.replace('api: {type: service, controls: [SEC-AUTHN-01]}', 'api: {type: database}'));
  assert.equal(r.messages().length, 2, r.stdout);
  assert.ok(r.messages().some(m => /service.*database/.test(m)));
  assert.ok(r.findings().some(f => f.control === 'SEC-AUTHN-01' && f.element === 'api'));
});

test('a removed part is still drawn, and marked', () => {
  const r = diff(approved.replace(', db]', ']').replace('  db: {type: database}\n', '').replace('  - api -> db: JDBC\n', ''));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.findings().map(f => f.element), ['db', 'r-api-db']);
  assert.match(r.svg(), /class="tenet-removed" data-for="db"/);
});

test('a part moved out of its system', () => {
  const [message, ...rest] = diff(approved.replace('contains: [web, api, db]', 'contains: [web, api]')).messages();
  assert.deepEqual(rest, []);
  assert.match(message, /db.*shop/);
});

test('a second file that is missing or not a design', () => {
  assert.equal(diff('nodes: [').status, 2);
  const r = spawnSync(process.execPath, [bin, 'diff', 'only.yaml'], {encoding: 'utf8'});
  assert.equal(r.status, 2);
});
