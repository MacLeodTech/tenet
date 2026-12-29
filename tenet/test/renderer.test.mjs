import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {renderELKDiagram} from '../vendor/calm-diagram.mjs';

test('renders the sample model', async () => {
  const arch = JSON.parse(readFileSync(new URL('../../models/opsdeck.full.architecture.json', import.meta.url)));
  const svg = await renderELKDiagram(arch);
  assert.match(svg, /^<svg /);
  for (const n of arch.nodes) assert.ok(svg.includes(`data-node-id="${n['unique-id']}"`), n['unique-id']);
});
