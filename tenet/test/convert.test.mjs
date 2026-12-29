import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {loadLibrary} from '../src/library.mjs';
import {convert, readStandards} from '../src/yaml-to-calm.mjs';

const lib = loadLibrary([fileURLToPath(new URL('../../controls', import.meta.url))]);
const Y = `title: Order system
nodes:
  web: {type: webclient, name: Web app}
  api: {type: service, controls: [SEC-AUTHN-01]}
  db:  {type: database}
connects:
  - web -> api: HTTPS
  - api -> db: {protocol: JDBC, controls: [SEC-TLS-01]}
`;

test('short form', () => {
  const {arch} = convert(Y, lib);
  assert.equal(arch.title, 'Order system');
  assert.equal(arch.nodes[1].name, 'api');
  assert.equal(arch.nodes[1].description, 'api');
  assert.equal(arch.nodes[1].controls.authn.requirements[0].config['control-id'], 'SEC-AUTHN-01');
  assert.deepEqual(arch.relationships[0]['relationship-type'].connects,
    {source: {node: 'web'}, destination: {node: 'api'}});
  assert.equal(arch.relationships[0]['unique-id'], 'r-web-api');
  assert.equal(arch.relationships[0].protocol, 'HTTPS');
  assert.equal(arch.relationships[1].controls.transport.requirements.length, 1);
});

test('override merges over default without changing the library', () => {
  const {arch} = convert('nodes: {api: {type: service, controls: [{SEC-LOG-01: {retention-days: 365}}]}}', lib);
  const c = arch.nodes[0].controls.audit.requirements[0].config;
  assert.equal(c['retention-days'], 365);
  assert.ok(c.enforcement.length > 0);
  assert.equal(lib.controls.get('SEC-LOG-01').config['retention-days'], 90);
});

test('full CALM passes through', () => {
  const flows = [{'unique-id': 'f1', name: 'F', description: 'd', transitions: []}];
  const rel = {'unique-id': 'x', 'relationship-type': {interacts: {actor: 'u', nodes: ['a']}}};
  const {arch} = convert(JSON.stringify({nodes: {u: {type: 'actor'}, a: {type: 'service', owner: 'me', metadata: [{k: 1}]}},
    relationships: [rel], flows, metadata: [{team: 't'}]}), lib);
  assert.deepEqual(arch.flows, flows);
  assert.deepEqual(arch.relationships, [rel]);
  assert.deepEqual(arch.metadata, [{team: 't'}]);
  assert.equal(arch.nodes[1].owner, 'me');
  assert.deepEqual(arch.nodes[1].metadata, [{k: 1}]);
});

test('contains becomes composed-of, repeated pairs stay unique', () => {
  const {arch} = convert(`nodes:
  s: {type: system, contains: [a, b]}
  a: {type: service}
  b: {type: service}
connects: [a -> b, a -> b]
`, lib);
  assert.deepEqual(arch.relationships.map(r => r['unique-id']), ['c-s', 'r-a-b', 'r-a-b-2']);
  assert.deepEqual(arch.relationships[0]['relationship-type']['composed-of'], {container: 's', nodes: ['a', 'b']});
  assert.equal(arch.nodes[0].contains, undefined);
});

test('unknown control is named with its line', () => assert.throws(
  () => convert('nodes:\n  a: {type: service, controls: [NOPE]}', lib), {name: 'DesignError', line: 2, message: /NOPE/}));
test('unknown node in connects', () => assert.throws(
  () => convert('nodes: {a: {type: service}}\nconnects: [a -> b]', lib), {line: 2, message: /'b'/}));
test('unknown node in contains', () => assert.throws(
  () => convert('nodes: {s: {type: system, contains: [zz]}}', lib), {message: /'zz'/}));
test('node without type', () => assert.throws(() => convert('nodes: {a: {}}', lib), {message: /type/}));
test('empty file', () => assert.throws(() => convert('', lib), /empty/));
test('broken YAML has a line', () => assert.throws(() => convert('title: x\nnodes: [', lib), {name: 'DesignError', line: 2}));
test('standards are read before conversion', () => {
  const text = 'nodes: {a: {type: service}}\nstandards: {source: s, version: v1, sets: [x]}';
  assert.deepEqual(readStandards(text), {source: 's', version: 'v1', sets: ['x']});
  assert.equal(readStandards('nodes: {}'), null);
  assert.deepEqual(convert(text, lib).findings, []);
});

test('a mis-indented entry is an error, never silently dropped', () => {
  for (const [text, line] of [
    ['nodes: {a: {type: service}, b: {type: service}}\nconnects:\n  - a -> b:\n    protocol: HTTP\n    controls: [SEC-TLS-01]\n', 3],
    ['nodes:\n  a:\n    type: service\n    controls:\n      - SEC-LOG-01:\n        retention-days: 10\n', 5],
    ['nodes: {a: {type: service}, b: {type: service}}\nconnects:\n  - {a -> b: HTTPS, b -> a: JDBC}\n', 3],
    ['nodes: {a: {type: service, controls: [{SEC-LOG-01: 1}]}}', 1],
  ]) assert.throws(() => convert(text, lib), {name: 'DesignError', line}, text);
});

test('wrong shapes are design errors with a line', () => {
  for (const text of [
    'nodes: {s: {type: system, contains: s}}',
    'nodes: {a: {type: 7}}',
    'nodes: {a: {type: service, controls: SEC-TLS-01}}',
    'nodes: {a: {type: service}}\nrelationships: {x: 1}',
    'nodes: {a: {type: service}}\nrelationships: [5]',
    'nodes: {a: {type: service}}\npattern: 5',
    'nodes: {a: {type: service, name: *nope}}',
  ]) assert.throws(() => convert(text, lib), e => e.name === 'DesignError' && e.line > 0, text);
});

test('a full-form relationship naming a missing node', () => {
  for (const type of ['connects: {source: {node: a}, destination: {node: ghost}}', 'composed-of: {container: a, nodes: [ghost]}',
    'deployed-in: {container: ghost, nodes: [a]}', 'interacts: {actor: ghost, nodes: [a]}']) {
    assert.throws(() => convert(`nodes: {a: {type: service}}\nrelationships:\n  - {unique-id: x, relationship-type: {${type}}}\n`, lib),
      {name: 'DesignError', line: 3, message: /ghost/}, type);
  }
});

test('a library control cannot be pointed at another requirement', () => {
  const bad = {x: {description: 'x', requirements: [{'requirement-url': 'https://controls.example.invalid/security/enforcement.defs.json',
    config: {'control-id': 'SEC-LOG-01', 'retention-days': 1}}]}};
  const node = {a: {type: 'service'}, b: {type: 'service'}};
  for (const design of [
    {nodes: {a: {type: 'service', controls: bad}}},
    {nodes: node, connects: [{'a -> b': {controls: bad}}]},
    {nodes: node, controls: bad},
    {nodes: node, flows: [{'unique-id': 'f', controls: bad}]},
    {nodes: node, relationships: [{'unique-id': 'x', 'relationship-type': {interacts: {actor: 'a', nodes: ['b']}}, controls: bad}]},
  ]) assert.throws(() => convert(JSON.stringify(design), lib), {name: 'DesignError', message: /SEC-LOG-01.*requirement-url/});
});

test('keys that do nothing are warned about', () => {
  const {findings} = convert('nodes: {a: {type: service}}\nconnections: [a -> a]\nconection: []\n', lib);
  assert.deepEqual(findings.map(f => [f.severity, f.line]), [['warning', 2], ['warning', 3]]);
  assert.match(findings[0].message, /connections/);
});

test('a changed library check is visible, an added one is quiet', () => {
  const own = lib.controls.get('SEC-TLS-01').config.enforcement;
  const changed = value => convert(JSON.stringify({nodes: {api: {type: 'service',
    controls: [{'SEC-TLS-01': {enforcement: value}}]}}}), lib).findings;

  assert.deepEqual(changed(own), []);
  assert.deepEqual(changed([...own, {check: 'forbid-file', paths: ['x'], message: 'more'}]), []);

  const [moved] = changed([{...own[0], paths: ['elsewhere/*.txt']}]);
  assert.deepEqual([moved.severity, moved.element, moved.control], ['warning', 'api', 'SEC-TLS-01']);
  assert.match(moved.message, /forbid-pattern.*changed: paths/);

  assert.match(changed([{check: 'forbid-file', paths: ['x'], message: 'm'}])[0].message, /forbid-pattern.*removed/);
});

test('controls are grouped under the names the repository already uses', () => {
  const sample = JSON.parse(readFileSync(new URL('../../controls/tests/fixture/repo/architecture/sample.architecture.json', import.meta.url)));
  const used = [sample, ...sample.nodes, ...sample.relationships, ...sample.flows ?? []]
    .flatMap(el => Object.entries(el.controls ?? {}))
    .flatMap(([domain, c]) => c.requirements.map(r => [r.config['control-id'], domain]));
  assert.equal(new Set(used.map(([id]) => id)).size, 8);
  for (const [id, domain] of used) assert.equal(lib.controls.get(id).domain, domain, id);
});

test('a misspelled standards key is an error, not an unapplied standard', () => {
  for (const key of ['standard', 'Standards', 'STANDARD'])
    assert.throws(() => readStandards(`nodes: {}\n${key}: {source: s, sets: [x]}`), {name: 'DesignError', line: 2}, key);
});

test('a badly shaped controls block is a design error, wherever it is', () => {
  const requirement = config => ({x: {description: 'x', requirements: [{'requirement-url': 'u', config}]}});
  for (const controls of [{x: 1}, {x: {requirements: {}}}, {x: {requirements: ['y']}}, requirement('y'),
    requirement({enforcement: 5}), requirement({enforcement: [5]}), requirement({enforcement: [{}]})]) {
    for (const design of [{nodes: {a: {type: 'service', controls}}}, {nodes: {}, controls},
      {nodes: {}, flows: [{'unique-id': 'f', controls}]}])
      assert.throws(() => convert(JSON.stringify(design), lib), {name: 'DesignError', message: /controls/}, JSON.stringify(design));
  }
  assert.throws(() => convert('nodes:\n  a:\n    type: service\n    controls: {x: 1}\n', lib), {line: 4});
  assert.throws(() => convert('nodes: {a: {type: service, controls: [{SEC-TLS-01: {enforcement: 5}}]}}', lib), {name: 'DesignError'});
});

test('controls on the design as a whole are written as a list too', () => {
  const {arch} = convert(`controls: [SEC-EXPOSE-01]\n${Y}`, lib);
  assert.equal(arch.controls.expose.requirements[0].config['control-id'], 'SEC-EXPOSE-01');
});

test('an icon is one of the known kinds, or the design is wrong on that line', () => {
  assert.equal(convert('nodes:\n  a: {type: service, icon: queue}\n', lib).arch.nodes[0].icon, 'queue');
  for (const icon of ['qeue', 'toString', 'null', '7', '[queue]', '{a: 1}'])
    assert.throws(() => convert(`nodes:\n  a:\n    type: service\n    icon: ${icon}\n`, lib),
      {name: 'DesignError', line: 4, message: /^"icon" of node 'a' is not one of person, webapp, service, .*, system$/}, icon);
});
