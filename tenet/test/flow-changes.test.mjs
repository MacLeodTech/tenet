import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {design} from './changes-fixture.mjs';

const journey = (steps, more = '') => text => `${more}flows:\n  order:\n    name: Orders\n    steps:\n${steps.map(s => `      - ${s}\n`).join('')}${text}`;
const diffed = async (before, after) => changes(await readSide(design(before)), await readSide(design(after)));
const groups = list => [...new Set(list.map(c => c.group))];
const shown = list => list.map(c => `${c.group} ${c.message}`).join('\n');
const BUY = 'customer -> waf: Buys', REPLY = 'waf -> customer: Confirms';

test('a journey added or removed, or a step changed, needs the board', async () => {
  const same = text => text;
  for (const [before, after] of [[same, journey([BUY])], [journey([BUY]), same], [journey([BUY]), journey([BUY, REPLY])],
    [journey([BUY, REPLY]), journey([REPLY, BUY])], [journey([BUY]), journey(['customer -> waf: Pays'])], [journey([BUY]), journey([REPLY])]]) {
    const list = await diffed(before, after);
    assert.ok(list.some(c => c.group === 'board' && /order/.test(c.message)), shown(list));
    assert.deepEqual(groups(list).filter(g => g === 'security'), []);
  }
});

test('a journey\'s name, its description and the style are only noted', async () => {
  for (const [before, after] of [
    [journey([BUY]), text => journey([BUY])(text).replace('name: Orders', 'name: Buying')],
    [journey([BUY]), text => journey([BUY])(text).replace('name: Orders', 'name: Orders\n    description: How one is placed')],
    [journey([BUY]), journey([BUY], 'flow-style: [context, steps]\n')],
    [journey([BUY]), journey([BUY], 'flow-style: context\n')],
  ]) {
    const list = await diffed(before, after);
    assert.deepEqual(groups(list).filter(g => g !== 'noted'), [], shown(list));
  }
});

test('a step moved to another connection between the same parts needs the board', async () => {
  const twice = protocol => text => journey([`customer -> waf: {says: Buys, protocol: ${protocol}}`])(
    text.replace('  - customer -> waf: HTTPS\n', '  - customer -> waf: HTTPS\n  - customer -> waf: SFTP\n'));
  const list = await diffed(twice('HTTPS'), twice('SFTP'));
  assert.deepEqual(groups(list), ['board'], shown(list));
});
