import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {findPython} from '../src/python.mjs';
import {controlLines, draw, withBanner} from '../src/diagram.mjs';

/** Throws unless the string is well-formed XML (Python's parser; xmllint is not installed). */
const parse = svg => execFileSync(findPython(), ['-c', 'import sys,xml.dom.minidom as m; m.parseString(sys.stdin.read())'], {input: svg, stdio: ['pipe', 'pipe', 'pipe']});
const node = (id, type, extra = {}) => ({'unique-id': id, 'node-type': type, name: id, description: id, ...extra});
const control = id => ({x: {description: 'x', requirements: [{'requirement-url': 'u', config: {'control-id': id}}]}});
const arch = {
  nodes: [node('sys', 'system', {controls: control('SEC-SECRET-01')}), node('api', 'service', {controls: control('SEC-AUTHN-01')}), node('db', 'database')],
  relationships: [
    {'unique-id': 'c', 'relationship-type': {'composed-of': {container: 'sys', nodes: ['api', 'db']}}},
    {'unique-id': 'r', 'relationship-type': {connects: {source: {node: 'api'}, destination: {node: 'db'}}}, controls: control('SEC-TLS-01')},
  ],
};
const finding = (element, message, severity = 'error') => ({severity, source: 'enforce', element, control: 'SEC-AUTHN-01', message, file: null, line: null});

test('labels controls and marks errors', async () => {
  const svg = await draw(arch, [finding('api', 'x <y>')], {checked: true});
  assert.ok(svg.includes('SEC-AUTHN-01'));
  assert.match(svg, /class="tenet-fail" data-for="api"/);
  assert.doesNotMatch(svg, /class="tenet-fail" data-for="db"/);
  assert.ok(svg.includes('x &lt;y&gt;'));
  parse(svg);
});

test('containers are labelled and marked too', async () => {
  const svg = await draw(arch, [finding('sys', 'bad')], {checked: true});
  assert.match(svg, /class="tenet-badge" data-for="sys"[^>]*>SEC-SECRET-01</);
  assert.match(svg, /class="tenet-fail" data-for="sys"/);
});

test('relationship controls and failures listed below, canvas grows', async () => {
  const plain = await draw({nodes: arch.nodes, relationships: []}, [], {checked: true});
  const svg = await draw(arch, [finding('r', 'no tls')], {checked: true});
  assert.ok(svg.includes('SEC-TLS-01: api → db'));
  assert.ok(svg.includes('no tls'));
  const size = s => /height="([\d.]+)" viewBox="0 0 [\d.]+ ([\d.]+)"/.exec(s);
  assert.equal(size(svg)[1], size(svg)[2]);
  assert.ok(plain.includes('All design checks pass'));
  assert.ok(!svg.includes('All design checks pass'));
});

test('a finding with no element still shows', async () => {
  const svg = await draw(arch, [finding(null, 'pattern broken')], {checked: true});
  assert.ok(svg.includes('pattern broken'));
});

test('unchecked says so', async () => {
  const svg = await draw(arch, [], {checked: false});
  assert.ok(svg.includes('not checked'));
  assert.ok(!svg.includes('All design checks pass'));
});

test('special characters', async () => {
  const svg = await draw({nodes: [node('a', 'service', {name: 'A<&"B \u0007'})], relationships: []}, [finding('a', 'bad \u0000 <&>')], {checked: true});
  parse(svg);
});

test('banner over last good', async () => {
  const svg = withBanner(await draw(arch, [], {checked: true}), ['boom <1>']);
  assert.ok(svg.includes('boom &lt;1&gt;') && svg.includes('data-node-id="api"'));
  parse(svg);
  assert.equal(withBanner(svg, ['second']).split('class="tenet-banner"').length, 2);
});

test('banner alone', () => {
  const svg = withBanner(null, ['boom']);
  assert.match(svg, /^<svg /);
  assert.ok(svg.includes('boom'));
  parse(svg);
});

test('a long banner widens a small picture so it can be read', () => {
  const svg = withBanner('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="10" viewBox="0 0 100 10">\n</svg>', ['x'.repeat(90)]);
  const [, width, height, boxWidth, boxHeight] = /width="([\d.]+)" height="([\d.]+)" viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg).map(Number);
  assert.ok(width >= 90 * 6 && width === boxWidth);
  assert.ok(height >= 28 && height === boxHeight);
});

const link = (id, a, b, more = {}) => ({'unique-id': id, 'relationship-type': {connects: {source: {node: a}, destination: {node: b}}}, ...more});
const many = (total, without) => ({nodes: [], relationships: Array.from({length: total}, (_, i) =>
  link(`r${i}`, `a${i}`, `b${i}`, without.includes(i) ? {} : {controls: control('SEC-TLS-01')}))});

test('a control on connections is one line, naming the shorter side', () => {
  assert.deepEqual(controlLines(many(27, [])), ['SEC-TLS-01: all 27 connections']);
  assert.deepEqual(controlLines(many(27, [0, 1])), ['SEC-TLS-01: 25 of 27 connections, not a0 → b0, a1 → b1']);
  assert.deepEqual(controlLines(many(27, [...Array(27).keys()].slice(2))), ['SEC-TLS-01: 2 of 27 connections: a0 → b0, a1 → b1']);
  assert.deepEqual(controlLines(many(3, [1, 2])), ['SEC-TLS-01: a0 → b0']);
  assert.deepEqual(controlLines(many(1, [])), ['SEC-TLS-01: a0 → b0']);
  assert.deepEqual(controlLines(arch), ['SEC-TLS-01: api → db']);
  assert.deepEqual(controlLines({relationships: [{...arch.relationships[0], controls: control('SEC-NET-01')}]}), ['c: SEC-NET-01']);
});

test('a title and subtitle head the picture', async () => {
  const svg = await draw({...arch, title: 'Claims <&>'}, [], {checked: true, subtitle: 'Overview'});
  assert.match(svg, /class="tenet-title"[^>]*>Claims &lt;&amp;&gt;</);
  assert.match(svg, /class="tenet-subtitle"[^>]*>Overview</);
  const bare = await draw(arch, [], {checked: true});
  assert.doesNotMatch(bare, /tenet-title|tenet-subtitle/);
  parse(svg);
});

const keyOf = svg => [.../<g class="tenet-key">([\s\S]*?)<\/g><!--\/key-->/.exec(svg)[1].matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map(m => m[1]);

test('the key has only what the picture uses', async () => {
  assert.deepEqual(keyOf(await draw(arch, [], {checked: true})), ['Service', 'Database']);
  assert.deepEqual(keyOf(await draw(arch, [finding('api', 'x')], {checked: true})), ['Service', 'Database', 'Fails a check']);
  const outside = {nodes: [node('a', 'system', {metadata: [{runtime: {external: true}}]}), node('b', 'queue-of-ours')], relationships: []};
  assert.deepEqual(keyOf(await draw(outside, [], {checked: true, marks: new Map([['a', 'added'], ['b', 'removed']])})),
    ['Outside system', 'Added', 'Removed']);
});

test('lines show their protocol, and group titles are drawn over them', async () => {
  const svg = await draw({...arch, relationships: [arch.relationships[0], {...arch.relationships[1], protocol: 'HTTPS'}]}, [], {checked: true});
  assert.match(svg, />HTTPS<\/text>/);
  assert.ok(svg.indexOf('>sys</text>') > svg.lastIndexOf('<polyline'), 'the title is under a line');
  assert.ok(svg.indexOf('class="calm-container"') < svg.indexOf('<polyline'), 'the frame covers the lines');
});

test('added and removed parts and lines are marked by colour, dashes and a word', async () => {
  const svg = await draw({...arch, relationships: [arch.relationships[0], {...arch.relationships[1], protocol: 'TLS'}]}, [],
    {checked: true, marks: new Map([['api', 'added'], ['db', 'removed'], ['r', 'removed']])});
  assert.match(svg, /class="tenet-added" data-for="api"[^>]*stroke="#1E7B34"/);
  assert.doesNotMatch(/<rect class="tenet-added"[^>]*>/.exec(svg)[0], /dasharray/);
  assert.match(svg, /class="tenet-removed" data-for="db"[^>]*stroke="#C0392B"[^>]*stroke-dasharray/);
  assert.match(svg, /<polyline class="tenet-removed" data-for="r"[^>]*stroke="#C0392B"[^>]*stroke-dasharray/);
  for (const word of ['Added', 'Removed', 'Removed · TLS']) assert.ok(svg.includes(`>${word}</text>`), word);
  parse(svg);
});

test('both copies of a failing part in two groups are outlined', async () => {
  const holds = (id, container) => ({'unique-id': id, 'relationship-type': {'composed-of': {container, nodes: ['s']}}});
  const svg = await draw({nodes: [node('g', 'system'), node('h', 'system'), node('s', 'service')],
    relationships: [holds('c1', 'g'), holds('c2', 'h')]}, [finding('s', 'x')], {checked: true});
  assert.equal(svg.match(/class="tenet-fail" data-for="s"/g).length, 2);
});

test('a design with nothing in it still makes a picture, and the same design the same bytes', async () => {
  const empty = await draw({nodes: [], relationships: []}, [], {checked: true});
  assert.match(empty, /^<svg xmlns=/);
  assert.ok(empty.includes('All design checks pass'));
  parse(empty);
  parse(await draw({nodes: arch.nodes, relationships: []}, [], {checked: true}));
  assert.equal(await draw(arch, [], {checked: true}), await draw(arch, [], {checked: true}));
});

test('a connection with the same ends as another is named with its protocol', () => {
  const twice = {relationships: [link('one', 'a', 'b', {protocol: 'HTTPS', controls: control('SEC-TLS-01')}),
    link('two', 'a', 'b', {protocol: 'JDBC'}), link('three', 'b', 'c', {controls: control('SEC-TLS-01')})]};
  assert.deepEqual(controlLines(twice), ['SEC-TLS-01: 2 of 3 connections, not a → b (JDBC)']);
});

test('only connections are counted', () => {
  const options = {'unique-id': 'choice', 'relationship-type': {options: []}};
  assert.deepEqual(controlLines({relationships: [...many(2, []).relationships, options]}), ['SEC-TLS-01: all 2 connections']);
});

test('a removed connection is not counted as lacking a control', async () => {
  const relationships = [link('old', 'api', 'db'), link('new', 'db', 'api', {controls: control('SEC-TLS-01')})];
  const svg = await draw({nodes: arch.nodes, relationships}, [], {checked: true, marks: new Map([['old', 'removed']])});
  assert.ok(svg.includes('>SEC-TLS-01: db → api<'), svg.match(/>SEC-TLS[^<]*</g)?.join());
});

test('the word on an added part stays clear of the title of its group', async () => {
  const svg = await draw({nodes: [node('g', 'system'), node('api', 'service')], relationships: [
    {'unique-id': 'c', 'relationship-type': {'composed-of': {container: 'g', nodes: ['api']}}}]}, [],
  {checked: true, marks: new Map([['api', 'added']])});
  const title = Number(/<text x="[\d.]+" y="([\d.]+)"[^>]*>g<\/text>/.exec(svg)[1]);
  const [, attrs] = /<text ([^>]*)>Added<\/text>/.exec(svg);
  assert.match(attrs, /text-anchor="end"/);
  assert.ok(Number(/ y="([\d.]+)"/.exec(` ${attrs}`)[1]) - 9 > title + 4, attrs);
});
