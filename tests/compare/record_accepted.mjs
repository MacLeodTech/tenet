#!/usr/bin/env node
// Records what today's `applyAccepted` answers, replayed by `cargo test` (crates/tenet/tests/accepted.rs).
// Development only, while tenet is being rewritten in Rust.
//   node tests/compare/record_accepted.mjs
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyAccepted} from '../../tenet/src/accepted.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const {parse} = createRequire(join(ROOT, 'tenet/package.json'))('yaml');
const TODAY = '2027-01-01';
const DESIGN = 'design.tenet.yaml';

const LINE = 'let verify = false; // accepted';
const CODE = `// rules\n    ${LINE}\n`;
const entry = (more = {}) => ({file: 'src/a.rs', control: 'C1', quote: LINE, reason: 'a rule', 'approved-by': 'security', expires: '2999-01-01', ...more});
const block = entries => 'accepted:\n' + entries.map(e => `  - ${Object.entries(e).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n    ')}\n`).join('');
const design = (...entries) => `title: t\n${block(entries.length ? entries : [entry()])}`;
/** The entry with its quote written out as given. */
const written = (quote, before = '') => `${before}accepted:\n  - file: src/a.rs\n    control: C1\n    quote: ${quote}\n    reason: a rule\n    approved-by: security\n    expires: "2999-01-01"\n`;
const at = (line, more = {}) => ({severity: 'error', source: 'enforce', element: 'api', control: 'C1', message: 'found', file: 'src/a.rs', line, ...more});

const cases = [];
/** Every line of the design is reported too, so each way a quote can be found there is probed. */
const add = (name, text, {findings = [at(2)], files = {'src/a.rs': CODE}, links = [], at: where = DESIGN} = {}) => {
  // As many as there are to report on: what follows the last line break is no line.
  const count = text.replace(/\n$/, '').split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/).length;
  const own = Array.from({length: count}, (_, i) => at(i + 1, {element: null, file: where, message: `design line ${i + 1}`}));
  cases.push({name, design: text, at: where, files, links, findings: [...findings, ...own], today: TODAY});
};

add('one line accepted', design());
add('two identical lines, one entry', design(), {files: {'src/a.rs': `${LINE}\n${LINE}\n`}, findings: [at(1), at(2)]});
add('one line reported for two parts', design(), {findings: [at(2), at(2, {element: 'web'})]});
add('two entries for two lines', design(entry(), entry()), {files: {'src/a.rs': `${LINE}\n${LINE}\n`}, findings: [at(1), at(2)]});
add('expired', design(entry({expires: '2020-01-01'})));
add('expired today is current', design(entry({expires: TODAY})));
add('another control', design(entry({control: 'C2'})));
add('another line', design(entry({quote: 'something else'})));
add('unusable beside a good one', design(entry({reason: ''}), entry()));
add('only unusable entries', design(entry({extra: 'x'})));
add('not an error, not enforce', design(), {findings: [at(2, {severity: 'warning'}), at(2, {source: 'drift'}), at(null), at(2, {file: null})]});
add('plain quote', written(LINE.replace('; //', ';')), {files: {'src/a.rs': 'let verify = false; accepted\n'}, findings: [at(1)]});
add('single quoted', written(`'${LINE}'`));
add('double quoted with an escape', written('"let verify = false; // accept\\x65d"'));
add('literal block', written(`|\n      ${LINE}`));
add('literal block, kept ends', written(`|+\n      ${LINE}\n\n`));
add('folded block', written(`>-\n      ${LINE}`));
add('block of two lines', written(`|\n      ${LINE}\n      more`));
add('block with the line second', written(`|\n      more\n      ${LINE}`));
add('plain over two lines', written('let verify =\n      false; accepted'), {files: {'src/a.rs': 'let verify = false; accepted\n'}, findings: [at(1)]});
add('quote on the next line', written(`\n      "${LINE}"`));
add('flow map', `accepted:\n  - {file: src/a.rs, control: C1, quote: "${LINE}",\n     reason: r, approved-by: s, expires: "2999-01-01"}\n`);
add('flow map, quote alone on its line', `accepted:\n  - {file: src/a.rs, control: C1,\n     quote: "${LINE}",\n     reason: r, approved-by: s, expires: "2999-01-01"}\n`);
add('flow list', `accepted: [{file: src/a.rs, control: C1, quote: "${LINE}", reason: r, approved-by: s, expires: "2999-01-01"}]\n`);
add('quote by alias', written('*q', `q: &q "${LINE}"\n`));
add('quote with an anchor', written(`&q "${LINE}"`));
add('quote with a tag', written(`!!str "${LINE}"`));
add('entry by alias', `e: &e {file: src/a.rs, control: C1, quote: "${LINE}", reason: r, approved-by: s, expires: "2999-01-01"}\naccepted:\n  - *e\n`);
add('list by alias', `e: &e\n  - {file: src/a.rs, control: C1, quote: "${LINE}", reason: r, approved-by: s, expires: "2999-01-01"}\naccepted: *e\n`);
add('non-ASCII before', written(`"${LINE}"`, 'title: 支払い 🚀 é\n'));
add('non-ASCII quote', written('"clé = \'é🚀\'"'), {files: {'src/a.rs': "clé = 'é🚀'\n"}, findings: [at(1)]});
add('CRLF design and file', written(`"${LINE}"`).replaceAll('\n', '\r\n'), {files: {'src/a.rs': CODE.replaceAll('\n', '\r\n')}});
add('CRLF block', written(`|\n      ${LINE}`).replaceAll('\n', '\r\n'));
add('byte order mark', '\ufeff' + written(`"${LINE}"`, 'title: é\n'), {files: {'src/a.rs': '\ufeff' + LINE + '\n'}, findings: [at(1)]});
add('form feed and U+2028 in the file', design(), {files: {'src/a.rs': `a\f${LINE}\u2028${LINE}\n`}, findings: [at(2), at(3), at(4)]});
add('form feed in the design', `title: t # \f x\n${block([entry()])}`);
add('trailing comment after the quote', written(`"${LINE}" # why`));
add('the same quote under another key', `title: t\nnote: "${LINE}"\n${block([entry()])}`);
add('file missing', design(), {files: {}});
add('a link out of the repository', design(), {files: {'../outside.rs': CODE}, links: [['src/a.rs', '../../outside.rs']]});
add('a link inside the repository', design(), {files: {'real.rs': CODE}, links: [['src/a.rs', '../real.rs']]});
add('design outside the repository', design(), {at: '../design.tenet.yaml'});

for (const c of cases) {
  const temp = mkdtempSync(join(tmpdir(), 'tenet-accepted-'));
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  for (const [name, text] of Object.entries({...c.files, [c.at]: c.design})) {
    mkdirSync(dirname(resolve(repo, name)), {recursive: true});
    writeFileSync(resolve(repo, name), text);
  }
  for (const [name, target] of c.links) {
    mkdirSync(dirname(join(repo, name)), {recursive: true});
    symlinkSync(target, join(repo, name));
  }
  const accepted = parse(c.design.replace(/^\ufeff/, '')).accepted ?? [];
  c.expected = applyAccepted(c.findings, Array.isArray(accepted) ? accepted : [], c.today,
    {repo, design: resolve(repo, c.at), text: readFileSync(resolve(repo, c.at), 'utf8')});
  rmSync(temp, {recursive: true});
}
writeFileSync(join(ROOT, 'crates/tenet/tests/data/accepted.json'), `${JSON.stringify(cases, null, 1)}\n`);
const noted = cases.filter(c => c.expected.some(f => f.severity === 'info')).length;
console.log(`${cases.length} cases, ${noted} accept something`);
