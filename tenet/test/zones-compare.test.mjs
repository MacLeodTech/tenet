import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const DESIGN = `environments:
  staging: {}
  prod: {production: true}
zones:
  app: {}
nodes:
  api-staging: {type: service, zone: app, environment: staging, runtime: {terraform-address: aws_ecs_service.staging}}
  api-prod: {type: service, zone: app, environment: prod, runtime: {terraform-address: aws_ecs_service.prod}}
  both: {type: system, contains: [api-staging, api-prod]}
`;
const PLAN = {format_version: '1.2', planned_values: {root_module: {resources: [
  {address: 'aws_ecs_service.prod', mode: 'managed', type: 'aws_ecs_service', name: 'prod', values: {}}]}}};

const dir = mkdtempSync(join(tmpdir(), 'zones-compare-'));
writeFileSync(join(dir, 'design.tenet.yaml'), DESIGN);
writeFileSync(join(dir, 'plan.json'), JSON.stringify(PLAN));
const tenet = (...args) => spawnSync(process.execPath, [bin, ...args], {cwd: dir, encoding: 'utf8'});
const compare = (...args) => tenet('compare', 'design.tenet.yaml', '--tfshow', 'plan.json', '--format', 'json', ...args);
const missing = r => JSON.parse(r.stdout).filter(f => f.source === 'drift' && f.severity === 'error').map(f => f.element);

test('one environment is compared with its own plan', () => {
  const whole = compare();
  assert.deepEqual(missing(whole), ['api-staging']);
  assert.equal(whole.status, 1);
  const one = compare('--environment', 'prod');
  assert.deepEqual(missing(one), []);
  assert.equal(one.status, 0, one.stdout + one.stderr);
});

test('an unknown environment is named', () => {
  const r = compare('--environment', 'nope');
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /no environment called 'nope'/);
});

test('--environment belongs to compare only', () => {
  const r = tenet('check', 'design.tenet.yaml', '--environment', 'prod');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /tenet compare/);
});
