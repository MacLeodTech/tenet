import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as bundle from '../vendor/calm-diagram.mjs';

test('the bundle gives what tenet draws with, and no renderer of its own', () => {
  assert.deepEqual(Object.keys(bundle).sort(), ['expandEdgesToInstances', 'initAllPacks', 'isNestedContainment',
    'planContainment', 'relationshipToEdges', 'resolvePackNode']);
  bundle.initAllPacks();
  assert.match(bundle.resolvePackNode('azure:key-vault').icon, /^<svg /);
});
