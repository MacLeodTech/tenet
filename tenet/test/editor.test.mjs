import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {outputsFor} from '../src/pipeline.mjs';

const {command, previewFile, withPreview} = createRequire(import.meta.url)('../../editors/vscode/command.js');

test('the setting wins, else the open folder that holds tenet, else nothing', () => {
  const found = join('/work/two', 'tenet/bin/tenet.mjs');
  const holds = file => file === found;
  assert.deepEqual(command(['/opt/node', '/x/tenet.mjs', 'lsp'], ['/work/two'], holds), ['/opt/node', '/x/tenet.mjs', 'lsp']);
  assert.deepEqual(command([], ['/work/one', '/work/two'], holds), ['node', found, 'lsp']);
  assert.equal(command(undefined, ['/work/one'], holds), null);
});

test('--preview is added to the language server unless turned off', () => {
  assert.deepEqual(withPreview(['node', 'tenet.mjs', 'lsp'], true), ['node', 'tenet.mjs', 'lsp', '--preview']);
  assert.deepEqual(withPreview(['node', 'tenet.mjs', 'lsp', '--preview'], true), ['node', 'tenet.mjs', 'lsp', '--preview']);
  assert.deepEqual(withPreview(['node', 'tenet.mjs', 'lsp'], false), ['node', 'tenet.mjs', 'lsp']);
  assert.deepEqual(withPreview(['my-wrapper'], true), ['my-wrapper']);
});

test('the preview opened is the one the server writes', () => {
  for (const file of ['/w/a.tenet.yaml', '/w/b.c.TENET.yml', '/w/é x.tenet.yaml'])
    assert.equal(previewFile(file), outputsFor(file).previewSvg);
});

test('the preview button is offered on designs only', () => {
  const {contributes} = JSON.parse(readFileSync(new URL('../../editors/vscode/package.json', import.meta.url), 'utf8'));
  const [button] = contributes.menus['editor/title'];
  assert.equal(button.command, 'tenet.openPreview');
  assert.equal(contributes.commands[0].icon, '$(open-preview)');
  const [, pattern, flags] = /=~ \/(.*)\/(\w*)$/.exec(button.when);
  const offered = new RegExp(pattern, flags);
  assert.ok(offered.test('x.tenet.yaml') && offered.test('X.TENET.YML') && !offered.test('x.yaml'));
  assert.equal(contributes.configuration.properties['tenet.preview'].default, true);
});
