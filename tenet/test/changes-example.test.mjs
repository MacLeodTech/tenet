import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const example = fileURLToPath(new URL('../../examples/landing-zones', import.meta.url));

/** The landing zones example as a project whose approved design is the example as it stands. */
function project(edits = [], {block = [], approval = '../approved'} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'board-example-'));
  cpSync(example, join(dir, 'approved'), {recursive: true});
  cpSync(example, join(dir, 'project'), {recursive: true});
  const change = (path, pairs, extra = '') => {
    let text = readFileSync(path, 'utf8');
    for (const [from, to] of pairs) {
      assert.ok(text.includes(from), from);
      text = text.replace(from, to);
    }
    writeFileSync(path, text + extra);
  };
  change(join(dir, 'project', 'design.tenet.yaml'), edits, `approved: {source: ${approval}, design: design.tenet.yaml}\n`);
  change(join(dir, 'project', 'blocks', 'shop.yaml'), block);
  const r = spawnSync(process.execPath, [bin, 'diff', 'design.tenet.yaml', '--format', 'json'], {cwd: join(dir, 'project'), encoding: 'utf8'});
  return {...r, groups: () => [...new Set(JSON.parse(r.stdout).map(f => f.group).filter(Boolean))]};
}
const fails = (r, group, words) => {
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(JSON.parse(r.stdout).some(f => f.group === group && words.test(f.message)), r.stdout);
};

test('the example as approved passes', () => {
  const r = project();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).filter(f => f.group), []);
});

test('what weakens a control fails the job as a security change', () => {
  fails(project([['  datafw:    {type: network, name: Data firewall, guards: [app, data]}\n', '']]), 'security', /datafw/);
  fails(project([['SEC-ZONE-03, ', '']]), 'security', /SEC-ZONE-03 removed/);
  fails(project([['connects:\n', 'waivers:\n  - {control: SEC-ZONE-03, element: r-shop-prod.api-payments, reason: r, approved-by: s, expires: 2099-01-01}\nconnects:\n']]), 'security', /waiver/);
  fails(project([['production: true}', 'production: false}']]), 'security', /production/);
});

test('a move, a new connection and a change inside a block fail the job', () => {
  fails(project([['payments: {type: service, name: Payment provider, zone: external', 'payments: {type: service, name: Payment provider, zone: internet']]), 'board', /zone: external -> internet/);
  fails(project([['  - shop-prod.api -> payments: HTTPS\n', '  - shop-prod.api -> payments: HTTPS\n  - shop-preprod.api -> payments: HTTPS\n']]), 'board', /is new/);
  fails(project([], {block: [['api -> db: TLS', 'api -> db: TCP']]}), 'security', /TLS -> TCP/);
});

test('wording alone passes and is noted', () => {
  const r = project([['name: Payment provider', 'name: Card payments']]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.groups(), ['noted']);
});

test('an approval that cannot be fetched is no pass', () => {
  assert.equal(project([], {approval: '../nowhere'}).status, 2);
});
