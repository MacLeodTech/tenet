import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {explain} from '../src/errors.mjs';

const failure = extra => Object.assign(new Error('Unknown system error -122, write'), extra);

test('a full disk or quota is explained, keeping the original message', () => {
  for (const extra of [{errno: -122}, {code: 'EDQUOT'}, {code: 'ENOSPC'}]) {
    const text = explain(failure(extra));
    assert.match(text, /Unknown system error -122, write/);
    assert.match(text, /disk is full or over quota/);
    assert.match(text, /TMPDIR/);
  }
});

test('the error is still reported when the diagram cannot be written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  writeFileSync(join(dir, 'a.tenet.yaml'), 'nodes:\n  a: {type: service}\n');
  mkdirSync(join(dir, 'a.svg'));   // neither the diagram nor its error banner can be written here
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url)), 'render',
    join(dir, 'a.tenet.yaml')], {encoding: 'utf8'});
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /EISDIR/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

test('any other error keeps its own message', () => {
  assert.equal(explain(failure({code: 'ENOENT', errno: -2})), 'Unknown system error -122, write');
});
