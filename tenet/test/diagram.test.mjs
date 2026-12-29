import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {findPython} from '../src/python.mjs';
import {draw, withBanner} from '../src/diagram.mjs';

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
  assert.ok(svg.includes('api → db: SEC-TLS-01'));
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

test('the first line of labels stays inside its box, clear of the arrows below', async () => {
  const svg = await draw(arch, [], {checked: true});
  const [, y, height] = /data-node-id="api"[^>]*>\s*<rect x="[\d.]+" y="([\d.]+)" width="[\d.]+" height="([\d.]+)"/.exec(svg).map(Number);
  const baseline = Number(/class="tenet-badge" data-for="api" x="[\d.]+" y="([\d.]+)"/.exec(svg)[1]);
  assert.ok(baseline < y + height, `${baseline} is below ${y + height}`);
});

test('a long banner widens a small picture so it can be read', () => {
  const svg = withBanner('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="10" viewBox="0 0 100 10">\n</svg>', ['x'.repeat(90)]);
  const [, width, height, boxWidth, boxHeight] = /width="([\d.]+)" height="([\d.]+)" viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg).map(Number);
  assert.ok(width >= 90 * 6 && width === boxWidth);
  assert.ok(height >= 28 && height === boxHeight);
});
