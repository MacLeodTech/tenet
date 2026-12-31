import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {design} from './changes-fixture.mjs';

const WAF = 'waf: {type: network, zone: dmz, environment: prod}';
const HTTPS = 'customer -> waf: HTTPS';
/** The approved and the changed design, both asking for the context view. */
async function between(before, after) {
  const side = edit => readSide(design(text => edit(`context: {}\n${text}`)));
  return changes(await side(before), await side(after));
}
const same = text => text;
const waf = settings => text => text.replace(WAF, `${WAF.slice(0, -1)}, ${settings}}`);
const connected = settings => text => text.replace(HTTPS, `customer -> waf: {protocol: HTTPS, ${settings}}`);
const groups = list => list.map(c => c.group);
const shown = list => list.map(c => `${c.group} ${c.message}`).join('\n');

test('a changed status needs the board', async () => {
  for (const [before, after] of [[same, waf('status: new')], [waf('status: new'), waf('status: retiring')],
    [same, connected('status: new')], [connected('status: new'), connected('status: retiring')]]) {
    const list = await between(before, after);
    assert.deepEqual(groups(list), ['board'], shown(list));
  }
});

test('notes, what a line says, where a box sits and the banner are only noted', async () => {
  for (const [before, after] of [
    [same, waf('notes: [a]')], [waf('notes: [a]'), waf('notes: [b]')], [waf('area: inbound'), waf('area: outbound')],
    [same, connected('says: Signs in')], [connected('says: Signs in'), connected('says: Signs out')],
    [connected('says: Signs in'), same],
    [same, text => text.replace('context: {}', 'context: {banner: Draft}')],
  ]) {
    const list = await between(before, after);
    assert.ok(list.length, 'nothing listed');
    assert.deepEqual(groups(list).filter(g => g !== 'noted'), [], shown(list));
  }
});

test('adding context to a design is noted', async () => {
  const list = await changes(await readSide(design()), await readSide(design(text => `context: {}\n${text}`)));
  assert.deepEqual(groups(list), ['noted'], shown(list));
});

test('without context, the same keys need the board as before', async () => {
  const plain = async edit => changes(await readSide(design()), await readSide(design(edit)));
  assert.deepEqual(groups(await plain(waf('notes: [a]'))), ['board']);
  assert.deepEqual(groups(await plain(connected('says: Signs in'))), ['board']);
});
