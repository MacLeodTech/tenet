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

test('the context view example fails on the planted link alone, and its page is what tenet draws today', () => {
  const dir = mkdtempSync(join(tmpdir(), 'context-example-'));
  cpSync(example, dir, {recursive: true});
  const r = spawnSync(process.execPath, [bin, 'check', 'design.tenet.yaml', '--repo', '.', '--format', 'json'], {cwd: dir, encoding: 'utf8'});
  assert.equal(r.status, 1, r.stderr);
  const found = JSON.parse(r.stdout);
  assert.deepEqual(found.filter(f => f.severity === 'error').map(f => `${f.control} ${f.element}`),
    ['SEC-ZONE-01 r-orders-staging.api-orders-prod.db']);
  assert.deepEqual(found.filter(f => f.severity === 'warning'), []);
  for (const name of ['design.context.svg', 'design.zones.svg'])
    assert.equal(readFileSync(join(example, name), 'utf8'), readFileSync(join(dir, name), 'utf8'), name);
  const page = readFileSync(join(dir, 'design.context.svg'), 'utf8');
  for (const word of ['1 error in the design', 'Proposed, not approved', 'inside: 1 new', 'Fails a check']) assert.ok(page.includes(word), word);
  // Every status appears, so the example shows how each looks.
  const source = readFileSync(join(dir, 'design.tenet.yaml'), 'utf8') + readFileSync(join(dir, 'blocks', 'orders.yaml'), 'utf8');
  for (const status of STATUSES) assert.ok(source.includes(`status: ${status}`), status);
});
