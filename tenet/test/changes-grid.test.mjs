import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const approved = design();
function diff(built, from = approved) {
  const r = spawnSync(process.execPath, [bin, 'diff', from, built], {encoding: 'utf8'});
  const read = key => readFileSync(join(dirname(built), `design.changes.zones${key}.svg`), 'utf8');
  return {...r, read, files: () => readdirSync(dirname(built)).filter(n => n.includes('.changes.zones')).sort()};
}
const markOf = (svg, id) => new RegExp(`data-for="${id.replaceAll('.', '\\.')}"[^>]*data-mark="(\\w+)"`).exec(svg)?.[1];
const WAF = 'waf: {type: network, zone: dmz, environment: prod}';

test('an added, a removed and a moved part are each marked, by word as well as line', () => {
  const svg = diff(design(text => text.replace(WAF, WAF.replace('zone: dmz', 'zone: app'))
    .replace('  customer: {type: actor, zone: internet}', '  partner: {type: actor, zone: internet}')
    .replace('- customer -> waf', '- partner -> waf'))).read('');
  assert.deepEqual(['partner', 'customer', 'waf'].map(id => markOf(svg, id)), ['added', 'removed', 'moved']);
  for (const word of ['+ added', '− removed', '→ moved from Production dmz']) assert.ok(svg.includes(word), word);
});

test('a removed firewall is still drawn, and the connections that lost it are marked', () => {
  const svg = diff(design(['  inner: {type: network, guards: [dmz, app]}\n', ''])).read('');
  assert.match(svg, /<g class="tenet-bar" data-for="inner" data-mark="removed">[\s\S]*?stroke-dasharray[\s\S]*?− inner removed/);
  assert.equal(markOf(svg, 'r-waf-shop-prod.web'), 'changed');
});

test('a part changed in place says so, and nothing else is marked', () => {
  const svg = diff(design([WAF, WAF.replace('type: network', 'type: service')])).read('');
  assert.equal(markOf(svg, 'waf'), 'changed');
  assert.equal(svg.match(/data-mark=/g).length, 1);
});

test('no changes draws the grid and says so', () => {
  const svg = diff(design()).read('');
  assert.ok(svg.includes('No change needs the board') && !svg.includes('data-mark='));
});

test('with two apps only the changed one gets its own picture', () => {
  const two = block => design(text => text.replace('  waf:', '  bill: {use: billing, environment: prod}\n  waf:'),
    {files: {'blocks/billing.yaml': block}});
  const block = 'title: Billing\nexpose: api\nnodes:\n  api: {type: service, zone: app}\n';
  const r = diff(two(`${block}  db: {type: database, zone: data}\n`), two(block));
  assert.deepEqual(r.files(), ['design.changes.zones-billing.svg', 'design.changes.zones.svg']);
  assert.equal(markOf(r.read(''), 'summary bill data prod'), 'added');
  assert.equal(markOf(r.read('-billing'), 'bill.db'), 'added');
});

test('a design without zones writes no change grid, and a failed run marks an old one out of date', () => {
  const plain = design(() => 'nodes:\n  a: {type: service}\n');
  assert.deepEqual(diff(plain, plain).files(), []);
  const built = design();
  assert.equal(diff(built).status, 0);
  writeFileSync(built, 'nodes: [');
  assert.match(diff(built).read(''), /tenet-banner/);
});
