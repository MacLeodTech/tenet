import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {run} from '../src/pipeline.mjs';
import {write} from './zones-fixture.mjs';

const ALL = 'controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]\n';
const BASE = ['SEC-ZONE-01 r-shop-staging.api-shop-prod.db', 'SEC-ZONE-03 r-shop-prod.api-fraud',
  'SEC-ZONE-03 r-shop-prod.api-payments', 'SEC-ZONE-03 r-shop-staging.api-shop-prod.db'];
const errors = result => result.findings.filter(f => f.severity === 'error').map(f => `${f.control} ${f.element}`).sort();
const check = (options = {}) => run(write({extra: ALL, ...options}));

test('each broken rule is an error on its connection', async () => {
  assert.deepEqual(errors(await check()), BASE);
});

test('the internet enters only a DMZ', async () => {
  const found = errors(await check({replace: ['customer -> waf: HTTPS', 'customer -> shop-prod.db: TLS']}));
  assert.ok(found.includes('SEC-ZONE-02 r-customer-shop-prod.db'), found.join('\n'));
});

test('a clear protocol across a border fails', async () => {
  const found = errors(await check({replace: ['waf -> shop-prod: HTTPS', 'waf -> shop-prod: HTTP']}));
  assert.ok(found.includes('SEC-ZONE-04 r-waf-shop-prod.web'), found.join('\n'));
});

for (const [what, written] of [['JDBC', 'waf -> shop-prod: JDBC'], ['no protocol', 'waf -> shop-prod']])
  test(`${what} across a border is not verified, and is no pass`, async () => {
    const result = await check({replace: ['waf -> shop-prod: HTTPS', written]});
    assert.deepEqual(errors(result), BASE);
    assert.deepEqual(result.findings.filter(f => f.unverified).map(f => `${f.control} ${f.element}`),
      ['SEC-ZONE-04 r-waf-shop-prod.web']);
  });

test('a waiver on one connection covers that rule there only', async () => {
  const result = await check({extra: `${ALL}waivers:\n  - {control: SEC-ZONE-03, element: r-shop-prod.api-payments, reason: r, approved-by: security, expires: 2099-01-01}\n`});
  assert.deepEqual(errors(result), BASE.filter(e => !e.endsWith('payments')));
});

test('a shared environment may reach production', async () => {
  const found = errors(await check({replace: ['staging: {}', 'staging: {shared: true}']}));
  assert.ok(!found.some(e => e.startsWith('SEC-ZONE-01')), found.join('\n'));
});

test('a firewall with no connections is not warned about', async () => {
  const result = await check();
  assert.deepEqual(result.findings.filter(f => /is not referenced by any relationships/.test(f.message)), []);
});

test('a rule written on one connection judges only it', async () => {
  const result = await run(write({replace: ['shop-prod.api -> fraud: HTTPS', 'shop-prod.api -> fraud: {protocol: HTTPS, controls: [SEC-ZONE-03]}']}));
  assert.deepEqual(errors(result), ['SEC-ZONE-03 r-shop-prod.api-fraud']);
});
