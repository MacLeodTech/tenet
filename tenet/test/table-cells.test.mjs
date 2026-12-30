import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {changesMarkdown} from '../src/changes.mjs';
import {crossingsMarkdown} from '../src/crossings.mjs';
import {run} from '../src/pipeline.mjs';
import {format} from '../src/report.mjs';
import {write} from './zones-fixture.mjs';

/** The cells of a table row as Markdown reads them: a pipe splits unless a backslash escapes it. */
const cells = row => row.match(/(\\.|[^|\\])+/g);
const HOSTILE = 'a\\| b';

test('a backslash cannot split a cell of the change list', () => {
  const text = changesMarkdown([{group: 'board', message: 'm', was: HOSTILE, now: 'c'}], {title: 't', source: 's'});
  const row = text.split('\n').find(line => line.startsWith('| m '));
  assert.equal(cells(row).length, 3, row);
});

test('a backslash cannot split a cell of the crossings list', async () => {
  const {arch, findings} = await run(write());
  arch.nodes.find(n => n['unique-id'] === 'customer').name = HOSTILE;
  const row = crossingsMarkdown(arch, findings).split('\n').find(line => line.startsWith('| a'));
  assert.equal(cells(row).length, 7, row);
});

test('a backslash cannot split a cell of the findings report', () => {
  const text = format([{severity: 'error', element: 'e', control: 'c', message: HOSTILE, file: 'f'}], 'markdown');
  const row = text.split('\n').find(line => line.startsWith('| error '));
  assert.equal(cells(row).length, 5, row);
});
