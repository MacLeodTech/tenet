import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {design} from './changes-fixture.mjs';

const base = await readSide(design());
export const between = async (edit, extra) => changes(base, await readSide(design(edit, extra)));
/** The change to one element whose message matches. */
const found = (list, element, words) => list.find(c => c.element === element && words.test(c.message));
const has = (list, group, element, words) => {
  const change = found(list, element, words);
  assert.ok(change, `no change to ${element} matching ${words} in\n${list.map(c => `${c.group} ${c.element} ${c.message}`).join('\n')}`);
  assert.equal(change.group, group, change.message);
  return change;
};
const node = (from, to) => [from, to];
const WAF = 'waf: {type: network, zone: dmz, environment: prod}';
const waf = settings => node(WAF, `${WAF.slice(0, -1)}, ${settings}}`);

test('the same design reordered has no changes', async () => {
  assert.deepEqual(await between(text => text.replace('  staging: {}\n', '').replace('production: true}\n', 'production: true}\n  staging: {}\n')
    .replace('  - customer -> waf: HTTPS\n', '').replace('  - waf -> shop-prod: HTTPS\n', '  - waf -> shop-prod: HTTPS\n  - customer -> waf: HTTPS\n')), []);
});

test('names, descriptions, icons and decision records are noted', async () => {
  const list = await between(waf('name: Web firewall, description: d, icon: cache'));
  assert.deepEqual(list.map(c => c.group), ['noted', 'noted', 'noted']);
  has(await between(['title: Zoned shop', 'title: Shop\nadrs: [a]']), 'noted', null, /adrs/);
});

test('a control added is noted; one removed is a security change', async () => {
  has(await between(waf('controls: [SEC-TLS-01]')), 'noted', 'waf', /SEC-TLS-01 added/);
  has(await between(['SEC-ZONE-03, ', '']), 'security', null, /SEC-ZONE-03 removed/);
});

test('a control whose check settings changed is a security change', async () => {
  const before = await readSide(design(waf('controls: [SEC-TLS-01]')));
  const after = structuredClone(before);
  after.arch.nodes.find(n => n['unique-id'] === 'waf').controls.transport.requirements[0].config.enforcement.pop();
  has(changes(before, after), 'security', 'waf', /SEC-TLS-01 changed/);
});

test('deployment settings: an address is noted, external and a removal are security changes', async () => {
  const address = waf('runtime: {terraform-address: a.one}');
  has(await between(address), 'board', 'waf', /terraform-address/);
  const before = await readSide(design(address));
  const after = async settings => changes(before, await readSide(design(settings)));
  has(await after(waf('runtime: {terraform-address: a.two}')), 'noted', 'waf', /a\.one -> a\.two/);
  has(await after(n => n), 'security', 'waf', /terraform-address/);
  has(await between(waf('runtime: {external: true}')), 'security', 'waf', /external/);
});

test('production unmarked, shared and dmz added, or another cloud are security changes', async () => {
  has(await between(['production: true}', 'production: false}']), 'security', 'prod', /production/);
  has(await between(['staging: {}', 'staging: {shared: true}']), 'security', 'staging', /shared/);
  has(await between(['app: {cloud: azure}', 'app: {cloud: azure, dmz: true}']), 'security', 'app', /dmz/);
  has(await between(['app: {cloud: azure}', 'app: {cloud: aws}']), 'security', 'app', /cloud/);
  has(await between(['staging: {}', 'staging: {production: true}']), 'noted', 'staging', /production/);
});

test('a removed firewall names each connection that now passes none', async () => {
  const list = await between(['  inner: {type: network, guards: [dmz, app]}\n', '']);
  has(list, 'security', 'inner', /gone/);
  has(list, 'security', 'r-waf-shop-prod.web', /waf -> shop-prod\.web now passes no firewall \(was inner\)/);
});

test('a move that takes a connection out from behind a firewall is a security change', async () => {
  const moved = await between([WAF, WAF.replace('zone: dmz', 'zone: app')]);
  has(moved, 'security', 'r-customer-waf', /now passes no firewall \(was edge\)/);
  has(moved, 'security', 'r-waf-shop-prod.web', /no longer crosses a border \(was inner\)/);
});

test('a moved firewall is a security change, a new one needs the board', async () => {
  has(await between(['guards: [app, data]', 'guards: [dmz, data]']), 'security', 'datafw', /firewall/);
  has(await between(['  waf:', '  extra: {type: network, guards: [app, external]}\n  waf:']), 'board', 'extra', /new/);
});

test('parts and connections added, moved or retyped need the board', async () => {
  has(await between(['  waf:', '  cache: {type: database, zone: data, environment: prod}\n  waf:']), 'board', 'cache', /new/);
  has(await between(['  - customer -> waf: HTTPS', '  - customer -> waf: HTTP']), 'security', 'r-customer-waf', /HTTPS -> HTTP/);
  has(await between([WAF, WAF.replace('zone: dmz', 'zone: app')]), 'board', 'waf', /zone: dmz -> app/);
  has(await between([WAF, WAF.replace('type: network', 'type: service')]), 'board', 'waf', /network -> service/);
});

test('a renamed part is one removed and one added', async () => {
  const list = await between(text => text.replaceAll('waf', 'gate'));
  has(list, 'board', 'waf', /gone/);
  has(list, 'board', 'gate', /new/);
  assert.equal(list.filter(c => c.element === 'gate' || c.element === 'waf').length, 2);
});

test('a key no row names needs the board', async () => {
  has(await between(waf('anything: 1')), 'board', 'waf', /anything: none -> 1/);
  has(await between(['title: Zoned shop', 'title: Zoned shop\nmetadata: {owner: x}']), 'board', null, /owner/);
});

test('a change inside a block is listed', async () => {
  const list = await between(n => n, {block: ['api -> db: TLS', 'api -> db: TCP']});
  has(list, 'security', 'r-shop-prod.api-shop-prod.db', /TLS -> TCP/);
});

test('a connection written twice and one actor with several targets are compared pair by pair', async () => {
  const twice = await between(['  - customer -> waf: HTTPS\n', '  - customer -> waf: HTTPS\n  - customer -> waf: {protocol: HTTP, unique-id: two}\n']);
  has(twice, 'security', 'r-customer-waf', /HTTPS -> HTTP, HTTPS/);
  const uses = nodes => ['connects:', `relationships:\n  - unique-id: uses\n    relationship-type: {interacts: {actor: customer, nodes: [${nodes}]}}\nconnects:`];
  const one = await readSide(design(uses('waf')));
  has(changes(one, await readSide(design(uses('waf, shop-prod.web')))), 'board', 'uses', /customer -> shop-prod\.web.*new/);
});

const WAIVER = {control: 'SEC-ZONE-01', element: 'r-customer-waf', reason: 'r', 'approved-by': 's', expires: '2030-01-01'};
const key = (name, entry) => n => `${n}${name}:\n  - ${JSON.stringify(entry)}\n`;
const ACCEPTED = {file: 'a.py', control: 'SEC-LOG-01', quote: 'x = 1', reason: 'r', 'approved-by': 's', expires: '2030-01-01'};

for (const [name, entry] of [['waivers', WAIVER], ['accepted', ACCEPTED]]) {
  const element = name === 'waivers' ? 'r-customer-waf' : null;
  test(`${name}: added, extended and widened are security changes; removed and shortened are noted`, async () => {
    const listed = async extra => readSide(design(key(name, {...entry, ...extra})));
    const [none, held] = [base, await listed({})];
    const one = (was, now, group, words) => has(changes(was, now), group, element, words);
    one(none, held, 'security', /added/);
    one(held, none, 'noted', /removed/);
    one(held, await listed({expires: '2031-01-01'}), 'security', /2031/);
    one(held, await listed({expires: '2029-01-01'}), 'noted', /2029/);
    one(held, await listed({reason: 'another'}), 'board', /changed/);
    if (name === 'waivers') one(await listed({only: 'not-verified'}), held, 'security', /changed/);
  });
}

test('a pattern changed or removed is a security change; one added is noted', async () => {
  const withPattern = text => design(['title: Zoned shop', 'title: Zoned shop\npattern: p.json'], {files: {'p.json': text}});
  const one = await readSide(withPattern('{"type": "object"}'));
  has(changes(one, await readSide(withPattern('{}'))), 'security', null, /pattern/);
  has(changes(one, base), 'security', null, /pattern/);
  has(changes(base, one), 'noted', null, /pattern/);
});

/** The design under standards of its own folder. */
async function under(rules, {sets = '[net]', version = ''} = {}) {
  const file = design(['title: Zoned shop', `title: Zoned shop\nstandards: {source: ./standards, sets: ${sets}${version}}`],
    {files: {'standards/standards.yaml': `library: controls\nsets:\n  net:\n${rules.map(r => `    - ${r}\n`).join('')}  more:\n    - {control: SEC-ZONE-02, on: {relationship: connects}}\n`}});
  cpSync(fileURLToPath(new URL('../../controls', import.meta.url)), join(dirname(file), 'standards', 'controls'), {recursive: true});
  return readSide(file);
}
const RULE = '{control: SEC-ZONE-01, on: {relationship: connects}}';
const OTHER = '{control: SEC-ZONE-03, on: {relationship: connects}}';

test('a standards rule or set removed is a security change; one added is noted', async () => {
  const [both, one] = [await under([RULE, OTHER]), await under([RULE])];
  has(changes(both, one), 'security', null, /rule .*SEC-ZONE-03.* removed/);
  has(changes(one, both), 'noted', null, /rule .*SEC-ZONE-03.* added/);
  has(changes(await under([RULE], {sets: '[net, more]'}), one), 'security', null, /set 'more' removed/);
  has(changes(one, await under([RULE], {sets: '[net, more]'})), 'noted', null, /set 'more' added/);
  assert.deepEqual(changes(one, await under([RULE])), []);
});

test('another standards source or version is a security change; taking standards on is noted', async () => {
  const one = await under([RULE]);
  const at = version => ({...one, data: {...one.data, standards: {...one.data.standards, version}}});
  has(changes(at('v1'), at('v2')), 'security', null, /standards version: v1 -> v2/);
  has(changes(one, {...one, data: {...one.data, standards: {...one.data.standards, source: '../else'}}}), 'security', null, /standards source/);
  has(changes(one, base), 'security', null, /standards source/);
  has(changes(base, one), 'noted', null, /standards source/);
});
