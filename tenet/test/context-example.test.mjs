import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {STATUSES} from '../src/context.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const example = fileURLToPath(new URL('../../examples/context-view', import.meta.url));

const PICTURES = ['context', 'zones', 'flows.md',
  ...['order', 'live-data'].flatMap(id => ['flow', 'flow-steps', 'flow-zones'].map(kind => `${kind}.${id}`))];

test('the context view example fails on the planted link alone, and its page is what tenet draws today', () => {
  const dir = mkdtempSync(join(tmpdir(), 'context-example-'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [bin, 'check', 'design.tenet.yaml', '--repo', '.', '--format', 'json'], {cwd: dir, encoding: 'utf8'});
  assert.equal(r.status, 1, r.stderr);
  const found = JSON.parse(r.stdout);
  assert.deepEqual(found.filter(f => f.severity === 'error').map(f => `${f.control} ${f.element}`),
    ['SEC-ZONE-01 r-orders-staging.api-orders-prod.db']);
  assert.deepEqual(found.filter(f => f.severity === 'warning'), []);
  for (const name of PICTURES.map(kind => `design.${kind}${kind.endsWith('.md') ? '' : '.svg'}`))
    assert.equal(readFileSync(join(example, name), 'utf8'), readFileSync(join(dir, name), 'utf8'), name);
  const page = readFileSync(join(dir, 'design.context.svg'), 'utf8');
  for (const word of ['1 error in the design', 'Proposed, not approved', 'inside: 1 new', 'Fails a check']) assert.ok(page.includes(word), word);
  // Every status appears, so the example shows how each looks.
  const source = readFileSync(join(dir, 'design.tenet.yaml'), 'utf8') + readFileSync(join(dir, 'blocks', 'orders.yaml'), 'utf8');
  for (const status of STATUSES) assert.ok(source.includes(`status: ${status}`), status);
});

test('its journeys show the planted link as broken, and list a connection none explains', () => {
  const list = readFileSync(join(example, 'design.flows.md'), 'utf8');
  assert.match(list, /## Testing against live data[\s\S]*\| failed \|/);
  assert.match(list, /## Connections no journey explains[\s\S]*Old warehouse/);
  assert.match(readFileSync(join(example, 'design.flow-steps.live-data.svg'), 'utf8'), /✖ failed/);
});
