import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {run} from '../src/pipeline.mjs';

// Put together here, so this file does not itself hold what the check looks for.
const HEADER = `-----BEGIN ${'PRIVATE'} KEY-----`;
const LINE = `const SAMPLE: &str = "${HEADER}";`;

const entry = (more = {}) => ({file: 'src/rules.rs', control: 'SEC-SECRET-01', quote: LINE,
  reason: 'detection rule', 'approved-by': 'security', expires: '2999-01-01', ...more});

const block = a => `  - ${Object.entries(a).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n    ')}\n`;

async function check(accepted, files = {'src/rules.rs': `// rules\n    ${LINE}\n`}) {
  const repo = mkdtempSync(join(tmpdir(), 'tenet-'));
  const design = `title: t\ncontrols: [SEC-SECRET-01]\nnodes:\n  api: {type: service}\n${
    accepted.length ? `accepted:\n${accepted.map(block).join('')}` : ''}`;
  for (const [name, text] of Object.entries({...files, 'design.tenet.yaml': design})) {
    mkdirSync(dirname(join(repo, name)), {recursive: true});
    writeFileSync(join(repo, name), text);
  }
  const {findings} = await run(join(repo, 'design.tenet.yaml'), {repoChecks: true, repo});
  return findings.filter(f => f.control === 'SEC-SECRET-01' || /accept/.test(f.message));
}
const errors = found => found.filter(f => f.severity === 'error');

test('a line is an error until it is accepted, and then a note with who and why', async () => {
  assert.equal(errors(await check([])).length, 1);
  const found = await check([entry()]);
  assert.deepEqual(errors(found), [], JSON.stringify(found));
  assert.ok(found.some(f => f.file === 'src/rules.rs' && /accepted by security until 2999-01-01: detection rule/.test(f.message)),
    JSON.stringify(found));
});

test('a changed line, another file, another control or an expired date is still an error', async () => {
  for (const [name, more] of Object.entries({quote: {quote: `${LINE} `.replace('SAMPLE', 'OTHER')},
    file: {file: 'src/other.rs'}, control: {control: 'SEC-TLS-01'}, expired: {expires: '2020-01-01'}})) {
    const found = errors(await check([entry(more)]));
    assert.ok(found.some(f => f.file === 'src/rules.rs'), `${name}: ${JSON.stringify(found)}`);
  }
  const expired = await check([entry({expires: '2020-01-01'})]);
  assert.match(errors(expired).find(f => f.file === 'src/rules.rs').message, /acceptance expired on 2020-01-01/);
});

test('a second key on another line of the same file is still an error', async () => {
  const found = errors(await check([entry()], {'src/rules.rs': `${LINE}\nlet k = "${HEADER}abc";\n`}));
  assert.deepEqual(found.map(f => f.line), [2], JSON.stringify(found));
});

test('a quote that matches nothing accepts nothing in the design that holds it', async () => {
  const found = errors(await check([entry({file: 'src/gone.rs'})], {}));
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0].file, 'design.tenet.yaml');
});

test('a committed secret file cannot be accepted by line', async () => {
  const found = errors(await check([entry({file: '.env', quote: 'A=1'})], {'.env': 'A=1\n'}));
  assert.ok(found.some(f => f.file === '.env'), JSON.stringify(found));
});

const KEY = `AKIA${'ABCDEFGHIJKLMNOP'}`;
/** The check with the design's "accepted" block written out by hand. */
async function raw(block, files = {'src/rules.rs': `// rules\n    ${LINE}\n`}) {
  const repo = mkdtempSync(join(tmpdir(), 'tenet-'));
  const design = `title: t\ncontrols: [SEC-SECRET-01]\nnodes:\n  api: {type: service}\n${block}`;
  for (const [name, text] of Object.entries({...files, 'design.tenet.yaml': design})) {
    mkdirSync(dirname(join(repo, name)), {recursive: true});
    writeFileSync(join(repo, name), text);
  }
  const {findings} = await run(join(repo, 'design.tenet.yaml'), {repoChecks: true, repo});
  return findings.filter(f => f.control === 'SEC-SECRET-01');
}
const REST = 'file: src/rules.rs\n    control: SEC-SECRET-01\n    reason: rule\n    approved-by: sec\n    expires: 2999-01-01\n';
const quoted = JSON.stringify(LINE);

test('a quote on a line of its own is accepted with the line, in any of its forms', async () => {
  for (const quote of [`  - quote: ${quoted}\n    ${REST}`, `  - ${REST}    quote: ${quoted}\n`,
    `  - ${REST}    quote: '${LINE}'\n`, `  - ${REST}    quote: |-\n      ${LINE}\n`,
    `  - {quote: x}\n  - {\n     quote: ${quoted},\n     file: src/rules.rs, control: SEC-SECRET-01, reason: r, approved-by: a, expires: 2999-01-01}\n`])
    assert.deepEqual(errors(await raw(`accepted:\n${quote}`)), [], quote);
});

test('nothing else on a line of the design is accepted with the quote', async () => {
  for (const quote of [`  - ${REST}    quote: ${quoted} # ${KEY}\n`, `  - ${REST}    quote: |- # ${KEY}\n      ${LINE}\n`,
    `  - ${JSON.stringify(entry({reason: KEY}))}\n`]) {
    const found = errors(await raw(`accepted:\n${quote}`));
    assert.ok(found.some(f => f.file === 'design.tenet.yaml'), quote);
  }
});

test('one entry accepts one line, and two identical lines need two entries', async () => {
  const files = {'src/rules.rs': `${LINE}\nbody\n${LINE}\n`};
  assert.deepEqual(errors(await check([entry()], files)).filter(f => f.file === 'src/rules.rs').map(f => f.line), [3]);
  assert.deepEqual(errors(await check([entry(), entry()], files)), []);
});

test('lines are counted as the checker counts them', async () => {
  const files = {'src/rules.rs': `\fkey = "${KEY}"\nx = 1\n`};
  const found = errors(await check([entry({quote: 'x = 1'})], files));
  assert.ok(found.some(f => f.file === 'src/rules.rs'), JSON.stringify(found));
  assert.deepEqual(errors(await check([entry()], {'src/rules.rs': `a\f\n${LINE}\n`})), []);
});

test('a current entry is used even after an expired one for the same line', async () => {
  assert.deepEqual(errors(await check([entry({expires: '2020-01-01'}), entry()])), []);
});

test('a list given as an alias does not stop the check', async () => {
  const found = await raw(`metadata: &acc\n  - ${JSON.stringify(entry())}\naccepted: *acc\n`);
  assert.ok(Array.isArray(found));
});

test('an entry written on one line says why its quote is still reported', async () => {
  const found = errors(await raw(`accepted:\n  - ${JSON.stringify(entry())}\n`));
  assert.deepEqual(found.map(f => f.file), ['design.tenet.yaml']);
  assert.match(found[0].message, /`quote:` a line of its own/);
});
