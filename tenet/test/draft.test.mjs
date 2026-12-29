import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const tenet = (cwd, ...args) => spawnSync(process.execPath, [bin, ...args], {cwd, encoding: 'utf8'});
const resource = (address, values = {}) => ({address, type: address.split('.')[0], mode: 'managed', values});
const planOf = resources => JSON.stringify({planned_values: {root_module: {resources}},
  configuration: {root_module: {resources: resources.map(r => ({address: r.address, expressions:
    r.address === 'aws_ecs_service.api' ? {x: {references: ['aws_db_instance.db.address']}} : {}}))}}});
const plan = planOf([resource('aws_lb.lb', {internal: false}), resource('aws_ecs_service.api'),
  resource('aws_db_instance.db', {publicly_accessible: false, storage_encrypted: true})]);

function project(files = {'plan.json': plan}) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return {dir, read: name => readFileSync(join(dir, name), 'utf8')};
}

test('draft writes a design that renders, with and without its suggestions', () => {
  const p = project();
  const r = tenet(p.dir, 'draft', '--tfshow', 'plan.json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /tenet\.mjs compare draft\.tenet\.yaml --tfshow plan\.json|tenet compare draft\.tenet\.yaml/);
  assert.equal(tenet(p.dir, 'render', 'draft.tenet.yaml').status, 0);
  const all = p.read('draft.tenet.yaml').replace(/^# (?=connects:|  - )/gm, '').replace(/^  # (?=user:)/gm, '  ');
  assert.match(all, /^  - api -> db/m);
  writeFileSync(join(p.dir, 'all.tenet.yaml'), all);
  const full = tenet(p.dir, 'render', 'all.tenet.yaml');
  assert.equal(full.status, 0, full.stdout + full.stderr);
  const compared = tenet(p.dir, 'compare', 'draft.tenet.yaml', '--tfshow', 'plan.json', '--format', 'json');
  assert.deepEqual(JSON.parse(compared.stdout).filter(f => f.source === 'drift' && f.severity !== 'info'), []);
});

test('draft never overwrites a file', () => {
  const p = project({'plan.json': plan, 'mine.tenet.yaml': 'keep'});
  const r = tenet(p.dir, 'draft', '--tfshow', 'plan.json', '--out', 'mine.tenet.yaml');
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /already exists/);
  assert.equal(p.read('mine.tenet.yaml'), 'keep');
});

test('a plan with no part writes nothing', () => {
  const p = project({'plan.json': planOf([resource('aws_vpc.v')])});
  const r = tenet(p.dir, 'draft', '--tfshow', 'plan.json');
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /no resource/);
  assert.equal(existsSync(join(p.dir, 'draft.tenet.yaml')), false);
});

test('draft needs a plan and takes no design file', () => {
  const p = project();
  assert.match(tenet(p.dir, 'draft').stderr, /Usage/);
  assert.equal(tenet(p.dir, 'draft', 'x.tenet.yaml', '--tfshow', 'plan.json').status, 2);
});
