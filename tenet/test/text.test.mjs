// What a design or a repository says must stay text wherever tenet writes it.
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {changesMarkdown} from '../src/changes.mjs';
import {crossingsMarkdown} from '../src/crossings.mjs';
import {explain} from '../src/errors.mjs';
import {run} from '../src/pipeline.mjs';
import {record} from '../src/pipelines/record.mjs';
import {format} from '../src/report.mjs';
import {write} from './zones-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const HOSTILE = '![i](https://x.invalid/p) [ok](https://x.invalid) <img> &#x202E; **bold** `code` ~~gone~~ \u202Elive\u200B \u001b[2J';

const writers = {
  'change list': async () => changesMarkdown([{group: 'board', message: HOSTILE, was: HOSTILE, now: HOSTILE}], {title: HOSTILE, source: HOSTILE}),
  'crossings list': async () => {
    const {arch, findings} = await run(write());
    arch.nodes.find(n => n['unique-id'] === 'customer').name = HOSTILE;
    return crossingsMarkdown(arch, findings);
  },
  'findings report': async () => format([{severity: 'error', element: HOSTILE, control: 'c', message: HOSTILE}], 'markdown'),
  'pipeline record': async () => record({pipelines: [{file: HOSTILE, system: 'github'}], rows: [], findings: [], unread: [], defaults: true}),
};

for (const [name, written] of Object.entries(writers))
  test(`the ${name} holds hostile text as text`, async () => {
    const text = await written();
    // What Markdown would act on, once everything a backslash escapes is taken out.
    const live = text.replace(/\\[!-/:-@[-`{-~]/g, '');
    assert.doesNotMatch(live, /\]\(|<img|&#x202E;|\*\*bold|`code|~~gone/);
    assert.doesNotMatch(text, /[\u001b\u202E\u200B]/, 'no control or invisible character');
    assert.match(text, /\[?U\+202E/, 'what was invisible is shown');
  });

test('a joiner between letters of a script that needs it is left alone', () => {
  const persian = '\u0645\u06CC\u200C\u062E';
  assert.ok(changesMarkdown([{group: 'board', message: persian, was: 'a\u200Cb', now: ''}], {title: 't', source: 's'}).includes(persian));
  assert.ok(changesMarkdown([{group: 'board', message: 'm', was: 'a\u200Cb', now: ''}], {title: 't', source: 's'}).includes('U+200C'));
});

/** A line a build server would take as a command. */
const COMMAND = /^\s*::|##\[/m;

test('an error message cannot command the build server', () => {
  const said = explain(new Error('bad file x\n::error::forged \u001b[2J ##[error]also'));
  assert.doesNotMatch(said, COMMAND);
  assert.doesNotMatch(said, /\u001b/);
  assert.equal(said.split('\n').length, 2, 'the lines of a message stay');
});

test('nor can a finding', () => {
  assert.doesNotMatch(format([{severity: 'error', element: '##[error]x', message: 'a\n::warning::b'}], 'text'), COMMAND);
});

test('nor can the name of a pipeline file that could not be read', {skip: process.platform === 'win32'}, () => {
  const repo = mkdtempSync(join(tmpdir(), 'hostile-'));
  mkdirSync(join(repo, '.github', 'workflows'), {recursive: true});
  writeFileSync(join(repo, '.github', 'workflows', 'x\n::warning::forged \u001b.yml'), 'on: [push\n');
  execFileSync('git', ['init', '-q'], {cwd: repo});
  execFileSync('git', ['add', '-A'], {cwd: repo});
  const out = spawnSync(process.execPath, [bin, 'pipeline', '--repo', repo], {encoding: 'utf8'});
  assert.match(out.stderr, /forged/);
  assert.doesNotMatch(out.stdout + out.stderr, COMMAND);
  assert.doesNotMatch(out.stdout + out.stderr, /\u001b/);
});
