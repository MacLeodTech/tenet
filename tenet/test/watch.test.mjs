import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {watch} from '../src/watch.mjs';

const design = name => `nodes: {a: {type: service, name: ${name}}}\n`;

async function until(predicate, what) {
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(50)) if (predicate()) return;
  assert.fail(`timed out waiting for ${what}`);
}

async function session(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-watch-'));
  const file = join(dir, 'd.tenet.yaml');
  writeFileSync(file, design('First'));
  const results = [];
  const watcher = watch(file, {}, {onDone: r => results.push(r)});
  t.after(() => watcher.close());
  const svg = () => readFileSync(join(dir, 'd.svg'), 'utf8');
  const shows = name => () => results.length && svg().includes(`>${name}<`) && svg().includes('All design checks pass');
  await until(shows('First'), 'the first render');
  return {dir, file, svg, shows, results};
}

test('a save redraws', async t => {
  const s = await session(t);
  writeFileSync(s.file, design('Second'));
  await until(s.shows('Second'), 'Second');
});

test('a broken or empty file keeps the last good diagram under a banner, then recovers', async t => {
  const s = await session(t);
  for (const [text, message] of [['nodes: [', 'd.tenet.yaml:'], ['', 'the file is empty']]) {
    writeFileSync(s.file, text);
    await until(() => s.svg().includes(message) && s.svg().includes('tenet-banner'), message);
    assert.ok(s.svg().includes('>First<'));
    assert.ok(!s.svg().includes('All design checks pass'), 'a broken file must not look passing');
  }
  writeFileSync(s.file, design('Third'));
  await until(() => s.shows('Third')() && !s.svg().includes('tenet-banner'), 'recovery');
});

test('saving by rename is seen every time', async t => {
  const s = await session(t);
  for (const name of ['Renamed', 'Again']) {
    writeFileSync(join(s.dir, 'tmp'), design(name));
    renameSync(join(s.dir, 'tmp'), s.file);
    await until(s.shows(name), name);
  }
});

test('two quick saves end on the second', async t => {
  const s = await session(t);
  writeFileSync(s.file, design('Early'));
  await sleep(150);
  writeFileSync(s.file, design('Late'));
  await until(s.shows('Late'), 'Late');
  await sleep(1500);
  assert.ok(s.shows('Late')());
});
