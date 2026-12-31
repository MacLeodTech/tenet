import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {watch} from '../src/watch.mjs';

const TENET = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const design = name => `context: {}\nnodes:\n  a: {type: service, name: ${name}}\n`;

function folder(text = design('First')) {
  const dir = mkdtempSync(join(tmpdir(), 'context-write-'));
  const file = join(dir, 'd.tenet.yaml');
  writeFileSync(file, text);
  const run = command => spawnSync(process.execPath, [TENET, command, file, '--repo', dir], {encoding: 'utf8'});
  const page = join(dir, 'd.context.svg');
  return {dir, file, page, run, read: () => readFileSync(page, 'utf8')};
}

for (const command of ['render', 'check'])
  test(`${command} writes the context view`, () => {
    const {run, read} = folder();
    const done = run(command);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(read(), />First</);
  });

test('a design without context gets no page, and taking context out removes it', () => {
  const {file, page, run} = folder('nodes:\n  a: {type: service}\n');
  run('render');
  assert.ok(!existsSync(page));
  writeFileSync(file, design('First'));
  run('render');
  assert.ok(existsSync(page));
  writeFileSync(file, 'nodes:\n  a: {type: service}\n');
  run('render');
  assert.ok(!existsSync(page));
});

test('a file tenet did not write is left alone', () => {
  const {page, run, read} = folder();
  writeFileSync(page, '<svg>mine</svg>');
  const done = run('render');
  assert.equal(done.status, 2);
  assert.match(done.stderr, /d\.context\.svg was not written by tenet/);
  assert.equal(read(), '<svg>mine</svg>');
});

test('a failed run says so on the old page', () => {
  const {file, run, read} = folder();
  run('render');
  writeFileSync(file, 'context: {}\nnodes: [');
  run('render');
  assert.match(read(), /tenet-banner/);
  assert.match(read(), />First</);
});

test('watch writes it, and marks it when the design breaks', async t => {
  const {file, read, page} = folder();
  const watcher = watch(file, {}, {onDone: () => {}});
  t.after(() => watcher.close());
  const until = async predicate => {
    for (const end = Date.now() + 15000; Date.now() < end; await sleep(50)) if (existsSync(page) && predicate()) return;
    assert.fail('timed out');
  };
  await until(() => read().includes('>First<'));
  writeFileSync(file, design('Second'));
  await until(() => read().includes('>Second<'));
  writeFileSync(file, 'nodes: [');
  await until(() => read().includes('tenet-banner'));
});
