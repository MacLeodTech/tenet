import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {libraryFor} from '../src/pipeline.mjs';
import {convert} from '../src/yaml-to-calm.mjs';
import {hopsOf, zonesOf} from '../src/zones.mjs';
import {write} from './zones-fixture.mjs';

async function converted(file) {
  const text = readFileSync(file, 'utf8');
  return convert(text, (await libraryFor(file, text, {})).lib).arch;
}

test('each part has a place and each connection its borders', async () => {
  const arch = await converted(write());
  assert.deepEqual(zonesOf(arch).places['shop-prod.db'],
    {zone: 'data', environment: 'prod', cloud: 'azure', production: true, shared: false, dmz: false});
  const hop = id => hopsOf(arch.relationships.find(r => r['unique-id'] === id))[0];
  assert.deepEqual(hop('r-shop-prod.web-shop-prod.api').borders, []);
  assert.deepEqual(hop('r-waf-shop-prod.web').firewalls, ['inner']);
  assert.deepEqual(hop('r-shop-staging.api-shop-prod.db').borders, [['app', 'data'], ['staging', 'prod']]);
  // A firewall inside one environment does not sit between two.
  assert.deepEqual(hop('r-shop-staging.api-shop-prod.db').firewalls, []);
  assert.deepEqual(hop('r-shop-prod.api-fraud').borders, [['app', 'fraud'], ['azure', 'aws']]);
  assert.deepEqual(hop('r-shop-prod.api-payments').firewalls, []);
});

for (const [what, from, to, message] of [
  ['an unknown zone', 'zone: dmz, environment: prod}', 'zone: dmzz, environment: prod}', /no zone called 'dmzz'/],
  ['an unknown environment', 'environment: staging}', 'environment: stagin}', /no environment called 'stagin'/],
  ['a part with no zone', 'waf: {type: network, zone: dmz, environment: prod}', 'waf: {type: network, environment: prod}', /'waf' has no zone/],
  ['a part with no environment', 'zone: fraud, environment: prod}', 'zone: fraud}', /'fraud' has no environment/],
  ['one guard', '[app, data]', '[app]', /"guards" of 'datafw' names two/],
  ['an unknown guard', '[app, data]', '[app, date]', /'date'/],
  ['guards of two kinds', '[app, data]', '[app, staging]', /two zones, two clouds or two environments/],
  ['a name used twice', 'staging: {}', 'app: {}', /'app' is both/],
  ['a connection to a firewall', 'customer -> waf: HTTPS', 'customer -> edge: HTTPS', /'edge' sits on a border/],
  ['a mistyped setting', 'production: true', 'prodution: true', /has no key called 'prodution'/],
  ['zones without environments', 'environments:\n  staging: {}\n  prod: {name: Production, production: true}\n', '', /needs both "environments" and "zones"/],
])
  test(`${what} is an error`, async () => {
    await assert.rejects(converted(write({replace: [from, to]})), message);
  });

test('a design without zones converts as before', async () => {
  const {arch} = convert('nodes:\n  a: {type: service}\n  b: {type: service}\nconnects:\n  - a -> b: HTTPS\n', {controls: new Map()});
  assert.equal(zonesOf(arch), null);
  assert.equal(arch.metadata, undefined);
  assert.equal(arch.relationships[0].metadata, undefined);
});
