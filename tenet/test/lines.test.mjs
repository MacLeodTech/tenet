import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {loadLibrary} from '../src/library.mjs';
import {convert} from '../src/yaml-to-calm.mjs';

const lib = loadLibrary([fileURLToPath(new URL('../../controls', import.meta.url))]);
const design = `title: Orders
nodes:
  shop: {type: system, name: Shop, contains: [web, api]}
  web: {type: webclient}
  api:
    type: service
    controls:
      - SEC-AUTHN-01
      - SEC-LOG-01:
          retention-days: 365
  db:
    type: database
    controls:
      store:
        description: store controls
        requirements:
          - requirement-url: https://controls.example.invalid/security/sec-data-01.requirement.json
            config: {control-id: SEC-DATA-01, name: n, description: d}
connects:
  - web -> api: HTTPS
  - api -> db:
      protocol: JDBC
      controls: [SEC-TLS-01]
relationships:
  - unique-id: r-own
    relationship-type: {connects: {source: {node: web}, destination: {node: db}}}
controls: [SEC-SECRET-01]
`;

test('a finding goes on its control, else its part, else the title', () => {
  const {where} = convert(design, lib);
  for (const [element, control, line] of [
    ['shop', null, 3], ['api', null, 5], ['api', 'SEC-AUTHN-01', 8], ['api', 'SEC-LOG-01', 9],
    ['api', 'SEC-TLS-01', 5], ['c-shop', null, 3], ['db', 'SEC-DATA-01', 17], ['r-web-api', null, 20],
    ['r-api-db', null, 21], ['r-api-db', 'SEC-TLS-01', 23], ['r-own', null, 25], [null, 'SEC-SECRET-01', 27],
    [null, null, 1], ['gone', null, 1], [null, 'SEC-PIN-01', 1],
  ]) assert.equal(where(element, control), line, `${element} ${control}`);
});

test('a design without a title falls back to its first line', () => {
  assert.equal(convert('nodes:\n  a: {type: service}\n', lib).where(null, null), 1);
});

test('a control that cannot be read is reported on its own lines', () => {
  const line = text => {
    try {
      convert(text, lib);
    } catch (error) {
      return error.line;
    }
    assert.fail('accepted');
  };
  assert.equal(line(design.replace('sec-data-01.requirement.json', 'other.json')), 17);
  assert.equal(line(`${design.replace('controls: [SEC-SECRET-01]\n', '')}  - unique-id: r-two
    relationship-type: {connects: {source: {node: web}, destination: {node: api}}}
    controls: []
`), 29);
});

test('an unknown key, and a node with no type, are reported on the line of their name', () => {
  assert.equal(convert('nodes:\n  a: {type: service}\nextra:\n  deep: 1\n', lib).findings[0].line, 3);
  assert.throws(() => convert('nodes:\n  a:\n    name: A\n', lib), {line: 2});
});

test('a full relationship without a unique-id is refused with its line', () => {
  assert.throws(() => convert(`nodes:
  a: {type: service}
relationships:
  - relationship-type: {connects: {source: {node: a}, destination: {node: a}}}
`, lib), {name: 'DesignError', line: 4, message: /unique-id/});
});
