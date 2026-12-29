import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyWaivers} from '../src/waivers.mjs';

const error = {severity: 'error', source: 'standards', element: 'api', control: 'SEC-LOG-01', message: 'missing', file: null, line: null};
const waiver = {control: 'SEC-LOG-01', element: 'api', reason: 'batch only', 'approved-by': 'security', expires: '2027-03-01'};
const today = '2026-12-24';

test('a valid waiver turns the error into a warning naming approver and date', () => {
  const [f, ...rest] = applyWaivers([error], [waiver], today);
  assert.equal(f.severity, 'warning');
  assert.match(f.message, /missing.*security.*2027-03-01.*batch only/);
  assert.deepEqual(rest, []);
  assert.equal(applyWaivers([error], [{...waiver, expires: today}], today)[0].severity, 'warning');
});

test('an expired waiver leaves the error', () => {
  const [f] = applyWaivers([error], [{...waiver, expires: '2026-12-23'}], today);
  assert.equal(f.severity, 'error');
  assert.match(f.message, /expired on 2026-12-23/);
});

test('a waiver only covers its own control and part', () => {
  for (const other of [{...waiver, element: 'db'}, {...waiver, control: 'SEC-TLS-01'}])
    assert.equal(applyWaivers([error], [other], today)[0].severity, 'error');
});

test('an incomplete or wrong waiver is itself an error and waives nothing', () => {
  for (const [broken, message] of [
    [{...waiver, 'approved-by': undefined}, /approved-by/],
    [{...waiver, reason: ''}, /reason/],
    [{...waiver, expires: 'never'}, /expires/],
    [{...waiver, expires: '2027-02-30'}, /expires/],
    [{...waiver, approver: 'x'}, /approver/],
    ['SEC-LOG-01', /map/],
  ]) {
    const [f, extra] = applyWaivers([error], [broken], today);
    assert.equal(f.severity, 'error', JSON.stringify(broken));
    assert.equal(extra.severity, 'error');
    assert.match(extra.message, message);
  }
});

test('a waiver that covers nothing still shows', () => {
  const [f] = applyWaivers([], [waiver], today);
  assert.equal(f.severity, 'info');
  assert.match(f.message, /security/);
  assert.equal(applyWaivers([], [{...waiver, expires: '2020-01-01'}], today)[0].severity, 'warning');
});

const designError = {...error, element: null};
const {element, ...partless} = waiver;
const designWaiver = {...partless, scope: 'design'};

test('a design-wide waiver covers a control of the whole design, and no part', () => {
  const [f, ...rest] = applyWaivers([designError], [designWaiver], today);
  assert.equal(f.severity, 'warning');
  assert.deepEqual(rest, []);
  assert.equal(applyWaivers([error], [designWaiver], today)[0].severity, 'error');
  assert.equal(applyWaivers([designError], [waiver], today)[0].severity, 'error');
});

test('a waiver names a part or the design, not both and not neither', () => {
  for (const broken of [partless, {...waiver, scope: 'design'}, {...partless, scope: 'everything'}]) {
    const [f, extra] = applyWaivers([designError], [broken], today);
    assert.equal(f.severity, 'error', JSON.stringify(broken));
    assert.match(extra.message, /element|scope/);
  }
});
