import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {findPython} from '../src/python.mjs';
import {KINDS} from '../src/kinds.mjs';
import {box, escapeXml, group, headingOf, sample, sizeOf, textWidth} from '../src/shapes.mjs';

/** Throws unless every fragment is well-formed XML. */
const parse = (...parts) => execFileSync(findPython(), ['-c', 'import sys,xml.dom.minidom as m; m.parseString(sys.stdin.buffer.read())'],
  {input: `<svg>${parts.join('')}</svg>`, stdio: ['pipe', 'pipe', 'pipe']});
const node = (type, more = {}) => ({'unique-id': 'n', 'node-type': type, name: 'A part', ...more});
const draw = (n, controls = [], more = {}) => box(n, controls, {x: 0, y: 0, ...sizeOf(n, controls), ...more});
const texts = svg => [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
  .map(m => ({attrs: m[1], text: m[2], x: Number(/ x="([\d.]+)"/.exec(` ${m[1]}`)[1]), y: Number(/ y="([\d.]+)"/.exec(` ${m[1]}`)[1])}));

test('every kind draws, with an icon', () => {
  const drawn = Object.keys(KINDS).map(kind => draw(node('service', {icon: kind})));
  parse(...drawn);
  for (const [i, svg] of drawn.entries()) {
    const kind = Object.keys(KINDS)[i];
    assert.match(svg, /^<g class="calm-node" data-node-id="n">/, kind);
    assert.match(svg, /class="tenet-icon"><(path|g|rect|circle|ellipse|polygon)/, kind);
    assert.ok(svg.includes(`>${KINDS[kind].word}<`), kind);
  }
  assert.equal(new Set(drawn.map(svg => /class="tenet-icon">(.*?)<\/g>/.exec(svg)[1])).size, drawn.length, 'two kinds share an icon');
});

test('the eight shapes have different outlines', () => {
  const shapes = new Map(Object.entries(KINDS).map(([kind, {shape}]) => [shape, kind]));
  assert.equal(shapes.size, 8);
  const outlines = [...shapes.values()].map(kind => /<g class="tenet-shape"[^>]*>(.*?)<\/g>/.exec(draw(node('service', {icon: kind})))[1]);
  assert.equal(new Set(outlines).size, 8);
});

for (const [what, name] of [['Latin', 'Wide Words '.repeat(19)], ['one long word', 'W'.repeat(200)], ['Chinese', '支付处理服务'.repeat(34)]]) {
  test(`a very long name stays inside its box: ${what}`, () => {
    const n = node('database', {name});
    const {width, height} = sizeOf(n, []);
    assert.ok(width <= 260);
    const svg = draw(n);
    const names = texts(svg).filter(t => t.attrs.includes('font-weight="bold"'));
    assert.equal(names.length, 2);
    assert.ok(names[1].text.endsWith('…'), names[1].text);
    for (const t of names) assert.ok(t.x + textWidth(t.text, 12.5) <= width && t.y < height, `${t.text} at ${t.x},${t.y} of ${width}x${height}`);
    assert.ok(svg.includes(`<title>${escapeXml(name)}</title>`));
    parse(svg);
  });
}

test('eight controls are all inside the box', () => {
  const ids = ['SEC-AUTHN-01', 'SEC-DATA-01', 'SEC-EXPOSE-01', 'SEC-LOG-01', 'SEC-NET-01', 'SEC-PIN-01', 'SEC-PORT-01', 'SEC-TLS-01'];
  for (const kind of ['database', 'queue', 'gateway', 'person']) {
    const n = node('service', {icon: kind});
    const {width, height} = sizeOf(n, ids);
    const badges = texts(draw(n, ids)).filter(t => t.attrs.includes('class="tenet-badge" data-for="n"'));
    assert.deepEqual(badges.flatMap(b => b.text.split(' · ')), ids, kind);
    for (const b of badges) assert.ok(b.y <= height - 6 && b.x + textWidth(b.text, 9.5) <= width - 4, `${kind}: ${b.text} at ${b.x},${b.y}`);
  }
});

test('one control too long for a line is squeezed, not cut', () => {
  const id = `ORG-${'VERY-LONG-'.repeat(8)}01`;
  const svg = draw(node('service'), [id]);
  assert.ok(svg.includes(`>${id}<`));
  assert.match(svg, /textLength="[\d.]+" lengthAdjust="spacingAndGlyphs"/);
});

test('a part outside is white and dashed', () => {
  const svg = draw(node('system', {metadata: [{runtime: {external: true}}]}));
  assert.match(svg, /fill="#FFFFFF"[^>]*stroke-dasharray/);
  assert.ok(svg.includes('>Outside system<'));
  assert.doesNotMatch(draw(node('system')), /stroke-dasharray/);
  assert.match(sample('system', true, 0, 0), /stroke-dasharray/);
});

test('a type from the icon packs keeps its icon, and one of your own is a plain box with its word', () => {
  const packed = draw(node('azure:key-vault'));
  assert.ok(packed.includes('r="1.2"'), packed);
  const own = draw(node('a-very-long-type-of-our-own-'.repeat(5)));
  assert.match(own, />a-very-long[^<]*…</);
  parse(packed, own);
});

test('awkward text parses', () => {
  const n = node('x<&"', {'unique-id': 'a<&"', name: 'A <&"\' \u0007 name'});
  parse(draw(n, ['C<&>']), Object.values(group(n, ['C<&>'], {x: 0, y: 0, width: 300, height: 100})).join(''));
});

test('a group has a heading with room for its title and controls', () => {
  const n = node('system', {name: 'Payments and settlement platform'});
  const heading = headingOf(n, ['SEC-LOG-01']);
  assert.ok(heading.width >= textWidth(n.name, 13) && heading.height >= 44);
  const {frame, title} = group(n, ['SEC-LOG-01'], {x: 0, y: 0, width: 400, height: 200});
  assert.match(frame, /class="calm-container" data-node-id="n"/);
  assert.ok(title.includes('>Payments and settlement platform<'));
  assert.match(title, /class="tenet-badge" data-for="n"[^>]*>SEC-LOG-01</);
  for (const t of texts(title)) assert.ok(t.y < heading.height, `${t.text} at ${t.y} of ${heading.height}`);
});

test('a sample in the key keeps its shape', () => {
  const shapes = new Map(Object.entries(KINDS).map(([kind, {shape}]) => [shape, kind]));
  const drawn = [...shapes.values()].map(kind => />(<.*)<\/g>$/.exec(sample(kind, false, 0, 0))[1]);
  assert.equal(new Set(drawn).size, 8, drawn.join('\n'));
  // Nothing of a small shape runs outside it.
  for (const d of drawn) assert.doesNotMatch(d, /h-(3[5-9]|[4-9]\d)|h(3[5-9]|[4-9]\d)/, d);
});

test('a group says what it is, unless it is only a system', () => {
  const title = n => group(n, [], {x: 0, y: 0, width: 400, height: 200}).title;
  assert.match(title(node('network')), />Network</);
  assert.match(title(node('system', {icon: 'cluster'})), />Cluster</);
  assert.match(title(node('system', {metadata: [{runtime: {external: true}}]})), />Outside system</);
  assert.match(title(node('mainframe')), />mainframe</);
  assert.doesNotMatch(title(node('system')), />System</);
  const heading = headingOf(node('network', {name: 'n'.repeat(30)}), []);
  assert.ok(heading.width >= textWidth('n'.repeat(30), 13) + textWidth('Network', 10.5));
});
