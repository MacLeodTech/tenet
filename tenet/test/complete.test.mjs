import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {KINDS} from '../src/kinds.mjs';
import {complete, hover} from '../src/complete.mjs';

/** The labels offered where `|` is. */
function at(marked, options) {
  const before = marked.slice(0, marked.indexOf('|')).split('\n');
  const position = {line: before.length - 1, character: before.at(-1).length};
  return complete(marked.replace('|', ''), position, options).map(item => item.label);
}
const has = (labels, ...wanted) => wanted.forEach(w => assert.ok(labels.includes(w), `${w} not in ${labels}`));

const PARTS = `nodes:
  api: {type: service}
  db:
    type: database
`;

test('keys for where the cursor is', () => {
  has(at('|'), 'title', 'nodes', 'connects', 'waivers');
  assert.ok(!at('|').includes('unique-id'));
  has(at('nodes:\n  api:\n    |'), 'type', 'name', 'controls', 'runtime', 'contains');
  has(at('nodes:\n  api:\n    runtime:\n      |'), 'terraform-address', 'kubernetes-workload');
  has(at('nodes:\n  api: {|'), 'type', 'description');
  has(at('nodes:\n  api: {type: service, |'), 'controls');
  has(at('connects:\n  - api -> db: {|'), 'protocol', 'controls');
  has(at('waivers:\n  - |'), 'control', 'expires');
  has(at('waivers:\n  - control: x\n    |'), 'reason', 'approved-by');
  has(at('standards:\n  |'), 'source', 'version', 'sets');
});

test('a key already written is not offered again, and a new part id is not guessed', () => {
  assert.ok(!at('nodes:\n  api:\n    type: service\n    |').includes('type'));
  assert.ok(!at('nodes:\n  api: {type: service, |').includes('type'));
  assert.ok(!at('nodes:\n  api: {type: service, |').includes('node-type'));
  assert.ok(!at('nodes:\n  api:\n    node-type: service\n    |').includes('type'));
  assert.deepEqual(at('nodes:\n  |'), []);
});

test('known values', () => {
  has(at('nodes:\n  api:\n    type: |'), 'service', 'database', 'actor');
  has(at('nodes:\n  api: {type: da|'), 'database');
  assert.deepEqual(at('nodes:\n  api:\n    icon: |'), Object.keys(KINDS));
  has(at('connects:\n  - a -> b: |'), 'HTTPS', 'mTLS');
  has(at('connects:\n  - a -> b: {protocol: |'), 'JDBC');
  has(at('controls: [|'), 'SEC-SECRET-01');
  has(at('controls: [SEC-PIN-01, |'), 'SEC-PORT-01');
  has(at('controls:\n  - |'), 'SEC-PORT-01');
  has(at('nodes:\n  api:\n    controls:\n    - SEC-|'), 'SEC-AUTHN-01');
  has(at('controls:\n  - |', {controls: ['ORG-01']}), 'ORG-01', 'SEC-PIN-01');
});

test('the design\'s own part ids', () => {
  has(at(`${PARTS}connects:\n  - |`), 'api', 'db');
  has(at(`${PARTS}connects:\n  - api -> |`), 'api', 'db');
  has(at(`${PARTS}  shop: {type: system, contains: [|`), 'api', 'db');
  has(at(`${PARTS}waivers:\n  - element: |`), 'db');
  // While the rest of the file cannot be parsed.
  has(at(`${PARTS}connects:\n  - api -> |\nbroken: [`), 'db');
  assert.ok(!at(`${PARTS}connects:\n  - api -> db: |`).includes('api'));
});

test('without the schema, only part ids are offered', () => {
  assert.deepEqual(at('|', {schema: false}), []);
  assert.deepEqual(at('nodes:\n  api:\n    type: |', {schema: false}), []);
  has(at(`${PARTS}connects:\n  - |`, {schema: false}), 'api');
});

test('nothing is offered in a comment or in free text', () => {
  assert.deepEqual(at('# nodes: |'), []);
  assert.deepEqual(at('title: My |'), []);
  assert.deepEqual(at('description: >\n  type: |'), []);
  assert.deepEqual(at('title: "a: {|'), []);
});

test('an item replaces the whole word typed, hyphens and all', () => {
  const [item] = complete('controls: [SEC-PI', {line: 0, character: 17}).filter(i => i.label === 'SEC-PIN-01');
  assert.deepEqual(item.textEdit.range, {start: {line: 0, character: 11}, end: {line: 0, character: 17}});
  const [key] = complete('nod', {line: 0, character: 3}).filter(i => i.label === 'nodes');
  assert.equal(key.textEdit.newText, 'nodes: ');
});

test('hover says what a key is for', () => {
  const text = 'nodes:\n  api:\n    runtime:\n      terraform-address: x\n';
  assert.match(hover(text, {line: 3, character: 8}), /Terraform/);
  assert.match(hover(text, {line: 0, character: 2}), /parts of the system/);
  assert.equal(hover(text, {line: 1, character: 3}), null);
  assert.equal(hover(text, {line: 3, character: 26}), null);
});

/** The design after accepting `label` where `|` is. */
function accept(marked, label) {
  const before = marked.slice(0, marked.indexOf('|')).split('\n');
  const position = {line: before.length - 1, character: before.at(-1).length};
  const text = marked.replace('|', '');
  const item = complete(text, position).find(i => i.label === label);
  assert.ok(item, `${label} is not offered in ${JSON.stringify(marked)}`);
  const lines = text.split('\n');
  const {start, end} = item.textEdit.range;
  lines[start.line] = lines[start.line].slice(0, start.character) + item.textEdit.newText + lines[start.line].slice(end.character);
  return lines.join('\n');
}
const nothing = (...marked) => marked.forEach(m => assert.deepEqual(at(m), [], JSON.stringify(m)));

test('nothing follows a finished value', () => {
  nothing('nodes:\n  api:\n    type: service |', 'nodes:\n  api:\n    type: "service" |', `${PARTS}connects:\n  - api -> db |`,
    `${PARTS}connects:\n  - api |`, `${PARTS}connects:\n  - api -> db: HTTPS |`, 'controls:\n  - SEC-PIN-01 |',
    'controls: [SEC-PIN-01 |', 'controls: [\n  SEC-PIN-01\n  |]', `${PARTS}connects:\n  - api -|`);
});

test('a key written below or after the cursor is not offered again', () => {
  assert.ok(!at('nodes:\n  api:\n    |\n    type: service').includes('type'));
  assert.ok(!at('nodes:\n  api: {|, type: service}').includes('type'));
  assert.ok(!at('|\nnodes:\n  a: {type: service}').includes('nodes'));
  has(at('nodes:\n  api:\n    |\n  db:\n    type: database'), 'type');
});

test('a space is added after a colon, a dash or an arrow', () => {
  assert.match(accept('nodes:\n  api:\n    type:|', 'service'), /type: service$/);
  assert.match(accept('nodes:\n  api: {type:|}', 'service'), /\{type: service\}/);
  assert.match(accept(`${PARTS}connects:\n  - api -> db:|`, 'AMQP'), /-> db: AMQP$/);
  assert.match(accept(`${PARTS}connects:\n  -|`, 'api'), /\n  - api$/);
  assert.match(accept(`${PARTS}connects:\n  - api ->|`, 'db'), /-> db$/);
});

test('keys only where one can be written, ids only after a dash or an arrow', () => {
  nothing('nodes:\n  api:\n    type: service\n   |', 'nodes:\n  api:\n    name: x\n        |',
    'nodes:\n  api:\n|\n    type: service', `${PARTS}connects:\n  - api -> db: HTTPS\n    |`,
    `${PARTS}connects:\n  - api -> db\n    |`);
  has(at('nodes:\n  api:\n    name: x\n    |'), 'type');
  has(at('nodes:\n  api:\n      |'), 'type');
});

test('a word the cursor is in is replaced whole', () => {
  assert.match(accept('nodes:\n  api:\n    ty|pe: service', 'type'), /    type: service$/);
  assert.match(accept('nodes:\n  api:\n    type: data|base', 'database'), /type: database$/);
});

test('a bracket or quote inside ordinary text changes nothing', () => {
  has(at('title: Cache {v2\nnodes:\n  api:\n    |'), 'type');
  has(at('description: see [docs\nnodes:\n  api:\n    type: |'), 'service');
  has(at('description: the teams\' own [list\nnodes:\n  api:\n    |'), 'type');
  has(at('nodes:\n  api: &a\n    |'), 'type');
  nothing('description: "abc\n  |');
});

test('contains gets a list, and an id that needs quoting is quoted', () => {
  assert.match(accept(`${PARTS}  s:\n    type: system\n    contains: |`, 'api'), /contains: \[api\]$/);
  const odd = 'nodes:\n  "a: b": {type: service}\n  my api: {type: service}\nconnects:\n  - ';
  assert.match(accept(`${odd}|`, 'a: b'), /- "a: b"$/);
  assert.match(accept(`${odd}my a|`, 'my api'), /- "my api"$/);
});

test('nothing is put where the next entry would run into it', () => {
  nothing('nodes:\n  api:\n    {type: service}\n    |', 'waivers:\n  - {control: x}\n    |', 'nodes:\n  api: {type: service,| name: x}',
    'nodes:\n  api:\n    {|\n      type: service}', 'nodes:\n  api: {type: actor,| name: x}',
    'nodes:\n  api:\n    |\n    {type: service}', 'nodes:\n  api: {type: actor,\n|\n    name: x}', 'contains: |[a]');
  has(at('nodes:\n  api: {type: service,\n    |\n  }'), 'name');
});

test('accepting a suggestion never breaks a design that parses', {timeout: 120_000}, async () => {
  const {parseDocument} = await import('yaml');
  const {readFileSync} = await import('node:fs');
  const broken = [];
  const file = new URL('../../examples/azure-claims-platform/design.tenet.yaml', import.meta.url);
  const lines = readFileSync(file, 'utf8').split('\n');
  const tryAt = (all, line, character) => {
    const text = all.join('\n');
    // Ids all go in the same way, so a few of the items at each place stand for the rest.
    const items = complete(text, {line, character});
    for (const {label, textEdit: {range, newText}} of items.filter((_, i) => i < 3 || i === items.length - 1)) {
      const made = [...all];
      made[line] = made[line].slice(0, range.start.character) + newText + made[line].slice(range.end.character);
      if (parseDocument(made.join('\n')).errors.length) broken.push([line + 1, character, label, made[line]]);
    }
  };
  lines.forEach((written, line) => {
    for (let c = 0; c <= written.length; c++) tryAt(lines, line, c);
    for (let indent = 0; indent <= 8; indent++)
      tryAt([...lines.slice(0, line), ' '.repeat(indent), ...lines.slice(line)], line, indent);
  });
  assert.deepEqual(broken.slice(0, 10), []);
});
