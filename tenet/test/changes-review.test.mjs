import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readSide} from '../src/approved.mjs';
import {changes} from '../src/changes.mjs';
import {design} from './changes-fixture.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const controlsDir = fileURLToPath(new URL('../../controls', import.meta.url));
const WAF = 'waf: {type: network, zone: dmz, environment: prod}';
const waf = settings => [WAF, WAF.replace('}', `, ${settings}}`)];
const more = text => t => t + text;
const between = async (was, now) => changes(await readSide(design(was)), await readSide(design(now)));
const groups = list => new Set(list.map(c => c.group));
const fails = (list, group, label = '') => assert.ok(groups(list).has(group), `${label} expected ${group}, got ${JSON.stringify(list.map(c => `${c.group} ${c.message}`))}`);

const TWICE = ['  - customer -> waf: HTTPS\n', `  - customer -> waf: {protocol: HTTPS, controls: [SEC-ZONE-04]}
  - customer -> waf: {protocol: HTTP, unique-id: two, controls: [SEC-ZONE-04]}
`];

test('a control dropped from one of two copies of a connection, or a bare copy added, is seen', async () => {
  const one = [TWICE[0], TWICE[1].replace('two, controls: [SEC-ZONE-04]', 'two')];
  fails(await between(TWICE, one), 'security');
  fails(await between(['title: Zoned shop', 'title: Zoned shop'], ['  - waf -> shop-prod: HTTPS\n', '  - waf -> shop-prod: HTTPS\n  - customer -> waf: {unique-id: bare}\n']), 'board');
  const moved = [TWICE[0], TWICE[1].replace('HTTPS, controls: [SEC-ZONE-04]', 'HTTPS').replace('two, controls: [SEC-ZONE-04]', 'two, controls: [SEC-ZONE-04, SEC-ZONE-03]')];
  fails(await between(TWICE, moved), 'security');
});

test('metadata cannot mask a real field or a deployment setting', async () => {
  const hidden = 'waf: {type: network, zone: dmz, environment: staging, metadata: {zone: dmz, environment: prod}}';
  fails(await between(['title: Zoned shop', 'title: Zoned shop'], [WAF, hidden]), 'board', 'zone');
  const before = waf('runtime: {compose-service: b}');
  const after = [WAF, WAF.replace('}', ', metadata: [{runtime: {external: true}}, {runtime: {compose-service: b}}]}')];
  fails(await between(before, after), 'security', 'runtime');
});

const RELATIONSHIPS = text => ['connects:\n', `relationships:\n${text}connects:\n`];
const BOX = 'box: {type: system}\n  member: {type: service, zone: dmz, environment: prod}';
const boxed = t => t.replace(WAF, `${WAF}\n  ${BOX}`);
const rel = (id, type, extra = '') => `  - unique-id: ${id}\n    relationship-type: ${type}\n${extra}`;
const INTERFACES = i => `{connects: {source: {node: customer}, destination: {node: waf, interfaces: [${i}]}}}`;

test('the kind of a relationship, its interfaces and its controls are compared', async () => {
  const plain = text => design(() => `nodes:\n  customer: {type: actor}\n  waf: {type: network}\n  box: {type: system}\n  member: {type: service}\nrelationships:\n${text}`);
  const run = async (was, now, group, label) => fails(changes(await readSide(plain(was)), await readSide(plain(now))), group, label);
  const connects = '{connects: {source: {node: customer}, destination: {node: waf}}}';
  await run(rel('r', connects), rel('r', '{interacts: {actor: customer, nodes: [waf]}}'), 'board', 'kind');
  await run(rel('r', INTERFACES('public')), rel('r', INTERFACES('admin')), 'board', 'interfaces');
  await run(rel('c', '{composed-of: {container: box, nodes: [member]}}'), rel('c', '{deployed-in: {container: box, nodes: [member]}}'), 'board', 'containment kind');
  const controlled = '    controls: {x: {description: d, requirements: [{requirement-url: "https://example.invalid/a", config: {a: 1}}]}}\n';
  for (const type of ['{composed-of: {container: box, nodes: [member]}}', '{options: [{description: o, nodes: [waf], relationships: []}]}'])
    await run(rel('c', type, controlled), rel('c', type), 'security', type);
});

test('swapping the ids a waiver names is seen', async () => {
  const waiver = `waivers:\n  - {control: SEC-ZONE-03, element: old, reason: r, approved-by: s, expires: 2030-01-01}\n`;
  const named = (a, b) => text => text.replace('- customer -> waf: HTTPS', `- customer -> waf: {protocol: HTTPS, unique-id: ${a}}`)
    .replace('- waf -> shop-prod: HTTPS', `- waf -> shop-prod: {protocol: HTTPS, unique-id: ${b}}`) + waiver;
  fails(await between(named('old', 'new'), named('new', 'old')), 'security');
});

test('a waiver cannot be widened beside another, and a repeated acceptance is a new one', async () => {
  const waivers = list => more(`waivers:\n${list.map(extra => `  - {control: SEC-ZONE-01, element: r-customer-waf, reason: r, approved-by: s, ${extra}}\n`).join('')}`);
  const full = 'expires: "2027-01-01"', narrow = 'only: not-verified, expires: "2030-01-01"';
  fails(await between(waivers([full, narrow]), waivers(['expires: "2029-01-01"', narrow])), 'security', 'extended');
  fails(await between(waivers(['expires: none']), waivers(['expires: "2028-01-01"'])), 'security', 'made usable');
  const entry = '  - {file: a.py, control: SEC-LOG-01, quote: x, reason: r, approved-by: s, expires: "2030-01-01"}\n';
  fails(await between(more(`accepted:\n${entry}`), more(`accepted:\n${entry}${entry}`)), 'security', 'repeated');
});

test('a deployment address emptied or given fewer resources is a security change; one added needs the board', async () => {
  const address = value => waf(`runtime: {terraform-address: ${value}}`);
  for (const empty of ["''", 'null', '[]', '[a.one]']) fails(await between(address('[a.one, a.two]'), address(empty)), 'security', empty);
  fails(await between(address('a.one'), address("''")), 'security', 'emptied');
  fails(await between(['title: Zoned shop', 'title: Zoned shop'], waf('runtime: {compose-service: db}')), 'board', 'added');
});

test('ids that collide across kinds hide nothing', async () => {
  const flow = controls => more(`flows:\n  - {unique-id: waf, name: F, description: D, transitions: []${controls}}\n`);
  const held = 'controls: {x: {description: d, requirements: [{requirement-url: "https://example.invalid/a", config: {a: 1}}]}}';
  const onPart = t => flow('')(t.replace(...waf(held)));
  const onFlow = flow(`, ${held}`);
  fails(await between(onPart, onFlow), 'security', 'part to flow');
  const list = await between(['title: Zoned shop', 'title: Zoned shop'], t => t.replace('controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]\n', '')
    .replace('  waf:', '  the design: {type: service, zone: app, environment: prod}\n  waf:'));
  assert.equal(list.filter(c => c.group === 'security' && /removed/.test(c.message)).length, 4);
});

test('repeated flow ids and a flows map are not dropped', async () => {
  const two = extra => more(`flows:\n  - {unique-id: f, name: F, description: D, transitions: [], n: ${extra}}\n  - {unique-id: f, name: F, description: D, transitions: [], n: 9}\n`);
  fails(await between(two(1), two(2)), 'board', 'repeated');
  fails(await between(more('flows: {a: 1}\n'), more('flows: {a: 2}\n')), 'board', 'map');
});

test('the order inside a pattern and the $schema count', async () => {
  const pattern = items => design(['title: Zoned shop', 'title: Zoned shop\npattern: p.json'], {files: {'p.json': JSON.stringify({prefixItems: items})}});
  fails(changes(await readSide(pattern([1, 2])), await readSide(pattern([2, 1]))), 'security', 'pattern');
  fails(await between(['title: Zoned shop', 'title: Zoned shop'], more('$schema: https://example.invalid/other.json\n')), 'board', '$schema');
});

/** Every value of a design is changed and removed in turn: none may go unseen. */
test('no value of a design can change or go without being seen', async () => {
  const rich = t => boxed(t).replace(...waf('description: d, icon: cache, detail: [a, b], runtime: {terraform-address: a.b, external: true, allowed-sources: [10.0.0.0/24]}, controls: [SEC-TLS-01]'))
    .replace('connects:\n', `relationships:\n${rel('raw', INTERFACES('public'), '    protocol: HTTPS\n    metadata: {owner: x}\n')}${rel('c', '{composed-of: {container: box, nodes: [member]}}')}connects:\n`)
    + 'flows:\n  - {unique-id: f, name: F, description: D, transitions: [{relationship-unique-id: raw, sequence-number: 1, description: t}]}\n'
    + 'metadata: {owner: me}\nadrs: [x]\nwaivers:\n  - {control: SEC-ZONE-01, element: raw, reason: r, approved-by: s, expires: "2030-01-01"}\n';
  const side = await readSide(design(rich));
  const paths = [];
  const walk = (value, path) => {
    if (value === null || typeof value !== 'object') return paths.push(path);
    for (const [key, child] of Object.entries(value)) walk(child, [...path, key]);
  };
  walk({arch: side.arch, data: {waivers: side.data.waivers}}, []);
  const silent = [];
  for (const path of paths) {
    const where = path.join('.');
    // What a connection is called matters only to what names it; a control's domain heading is wording.
    if (/^arch\.relationships\.\d+\.unique-id$|^arch\.\$schema$/.test(where)
      || /controls\.[^.]+\.description$/.test(where) || /metadata\..*tenet-/.test(where)) continue;
    for (const remove of [false, true]) {
      const copy = structuredClone({arch: side.arch, data: side.data});
      const last = path.at(-1);
      const holder = path.slice(0, -1).reduce((o, k) => o[k], copy);
      if (remove) Array.isArray(holder) ? holder.splice(Number(last), 1) : delete holder[last];
      else holder[last] = typeof holder[last] === 'boolean' ? !holder[last] : `${holder[last]}-x`;
      try {
        if (!changes(side, {...side, ...copy}).length) silent.push(`${remove ? 'removed' : 'changed'} ${where}`);
      } catch { /* a design that cannot be read is exit 2, never a pass */ }
    }
  }
  assert.deepEqual(silent, []);
});

const tenet = (dir, ...args) => spawnSync(process.execPath, [bin, 'diff', ...args], {cwd: dir, encoding: 'utf8'});
const naming = () => {
  const approved = design();
  const file = design(t => `${t}approved: {source: ${JSON.stringify(dirname(approved))}, design: design.tenet.yaml}\n`);
  return {file, approved};
};

test('a project library cannot change what a named approval means', () => {
  const {file} = naming();
  cpSync(controlsDir, join(dirname(file), 'lib'), {recursive: true});
  const r = tenet(dirname(file), 'design.tenet.yaml', '--library', 'lib');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /--library/);
});

test('an approval that is not pinned says so in the output, and a design cannot approve itself', () => {
  const {file} = naming();
  const r = tenet(dirname(file), 'design.tenet.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /not pinned/);
  writeFileSync(file, 'nodes:\n  a: {type: service}\napproved: {source: ./, design: design.tenet.yaml}\n');
  const self = tenet(dirname(file), 'design.tenet.yaml');
  assert.equal(self.status, 2, self.stdout + self.stderr);
  assert.match(self.stderr, /compared with itself/);
});

test('an approved standards folder cannot read a library outside itself', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'lib-'));
  cpSync(controlsDir, outside, {recursive: true});
  const approved = design(['title: Zoned shop', 'title: Zoned shop\nstandards: {source: ./standards, sets: [net]}'],
    {files: {'standards/standards.yaml': `library: ${JSON.stringify(outside)}\nsets:\n  net:\n    - {control: SEC-ZONE-01, on: {relationship: connects}}\n`}});
  await assert.rejects(readSide(approved, {within: dirname(approved)}), /outside/);
});
