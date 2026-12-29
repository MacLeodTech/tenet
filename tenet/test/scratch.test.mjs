import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

test('what a test makes in the temporary folder is gone when it ends', () => {
  const outer = mkdtempSync(join(tmpdir(), 'outer-'));
  try {
    // A folder of its own, one it may not be able to read, and one a program it starts makes.
    const script = `import ${JSON.stringify(new URL('scratch.mjs', import.meta.url).href)};
      import {execFileSync} from 'node:child_process';
      import {chmodSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
      import {tmpdir} from 'node:os';
      import {join} from 'node:path';
      const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
      mkdirSync(join(dir, 'shut'));
      writeFileSync(join(dir, 'shut', 'f'), 'x');
      chmodSync(join(dir, 'shut'), 0);
      execFileSync('mktemp', ['-d']);`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {env: {...process.env, TMPDIR: outer}});
    assert.deepEqual(readdirSync(outer), []);
  } finally { rmSync(outer, {recursive: true, force: true}); }
});

test('every test file that uses the temporary folder cleans it up', () => {
  const missing = readdirSync(HERE).filter((name) => name.endsWith('.test.mjs')).filter((name) => {
    const source = readFileSync(join(HERE, name), 'utf8');
    return source.includes('tmpdir()') && !source.includes("import './scratch.mjs';");
  });
  assert.deepEqual(missing, []);
});
