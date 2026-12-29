import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

// Most tests are about tenet's own checks, and their fixtures hold made-up keys. The gitleaks tests turn it on.
process.env.TENET_GITLEAKS = 'off';
const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const tenet = (cwd, ...args) => spawnSync(process.execPath, [bin, ...args], {cwd, encoding: 'utf8'});

const design = `nodes:
  api: {type: service, controls: [SEC-AUTHN-01]}
  db: {type: database}
connects:
  - api -> db: {protocol: JDBC, controls: [SEC-TLS-01]}
`;
const app = `import requests
requests.get(url, verify=False)
key = "AKIAABCDEFGHIJKLMNOP"
DB_PASSWORD=hunter2hunter2
conn = "postgres://orders:s3cretpw@db/orders"
x()
`;

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-scan-'));
  const git = (...args) => execFileSync('git', args, {cwd: dir});
  git('init', '-q');
  for (const [name, content] of Object.entries({'src/app.py': app, 'design.tenet.yaml': design, ...files})) {
    mkdirSync(dirname(join(dir, name)), {recursive: true});
    writeFileSync(join(dir, name), content);
  }
  git('add', '-A', '-f');
  return dir;
}

test('only tracked, ordinary, non-secret files are listed', () => {
  const dir = repo({'.env': 'A=1', 'deploy/prod.env': 'A=1', '.env.local': 'A=1', 'server.pem': 'x', 'tls/a.KEY': 'x',
    'infra/terraform.tfstate.backup': '{}', 'infra/prod.tfvars': 'x', 'id_rsa': 'x', 'c.pfx': 'x', 'big.txt': 'x'.repeat(500_001),
    'logo.bin': 'a\0b', 'design.architecture.json': '{}', 'design.svg': '<svg/>', 'docs/scan-findings.json': '[]'});
  writeFileSync(join(dir, 'untracked.py'), 'x');
  symlinkSync('/etc/hostname', join(dir, 'host-link'));
  execFileSync('git', ['add', 'host-link'], {cwd: dir});
  const r = tenet(dir, 'scan-context', 'design.tenet.yaml', '--repo', '.');
  assert.equal(r.status, 0, r.stderr);
  const context = JSON.parse(r.stdout);
  assert.deepEqual(context.files, ['src/app.py']);
  assert.deepEqual(context.ids, ['api', 'db', 'r-api-db']);
  assert.deepEqual(context.controls.map(c => [c.element, c.control]), [['api', 'SEC-AUTHN-01'], ['r-api-db', 'SEC-TLS-01']]);
  assert.ok(context.controls[0].description);
});

test('a tracked folder swapped for a link out of the repository is not listed', () => {
  const dir = repo({'lib/passwd': 'x'});
  rmSync(join(dir, 'lib'), {recursive: true});
  symlinkSync('/etc', join(dir, 'lib'));
  assert.deepEqual(JSON.parse(tenet(dir, 'scan-context', 'design.tenet.yaml', '--repo', '.').stdout).files, ['src/app.py']);
});

test('not a git repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  writeFileSync(join(dir, 'design.tenet.yaml'), design);
  const r = tenet(dir, 'scan-context', 'design.tenet.yaml', '--repo', '.');
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /git repository/);
});

const gap = (line, quote, more = {}) =>
  ({element: 'api', control: 'SEC-TLS-01', message: 'certificate check off', file: 'src/app.py', line, quote, status: 'gap', ...more});

function verify(findings, files) {
  const dir = repo(files);
  writeFileSync(join(dir, 'findings.json'), typeof findings === 'string' ? findings : JSON.stringify(findings));
  const r = tenet(dir, 'scan-verify', 'findings.json', '--repo', '.', '--format', 'json');
  return {...r, out: () => JSON.parse(r.stdout)};
}

test('a quote that is on the line is kept, as a warning whatever the input says', () => {
  const r = verify([gap(2, '  verify=False ', {severity: 'error', source: 'validate'}),
    gap(1, 'import requests\nrequests.get(url')]);
  assert.equal(r.status, 0, r.stderr);
  const {findings, dropped} = r.out();
  assert.equal(dropped, 0);
  assert.deepEqual(findings.map(f => [f.severity, f.source, f.file, f.line]),
    [['warning', 'scan', 'src/app.py', 2], ['warning', 'scan', 'src/app.py', 1]]);
  assert.match(findings[0].message, /certificate check off.*verify=False/);
});

test('invented or unreachable evidence is dropped and counted', () => {
  const r = verify([gap(3, 'requests.get(url, verify=False)'), gap(99, 'verify=False'), gap(2, 'verify = False'),
    gap(2, 'url'), gap(1, 'root:x:0:0', {file: '../../etc/passwd'}), gap(1, 'root:x:0:0', {file: '/etc/passwd'}),
    gap(1, 'PRIVATE-DATA', {file: '.env'})], {'.env': 'PRIVATE-DATA=1'});
  assert.equal(r.status, 0, r.stderr);
  const {rejected, ...rest} = r.out();
  assert.deepEqual(rest, {findings: [], groups: [], coverage: null, skipped: [], withheld: [{file: '.env'}], secrets: [],
    secretScanner: {name: 'gitleaks', used: false, why: 'turned off by TENET_GITLEAKS'}, dropped: 7});
  assert.equal(rejected.length, 7);
  assert.match(rejected[0].why, /quote/);
  assert.match(rejected.at(-1).why, /not a file/);
});

test('a whole short line can be quoted', () => {
  assert.equal(verify([gap(6, 'x()')]).out().findings.length, 1);
});

test('keys and passwords are redacted', () => {
  const r = verify([gap(3, 'key = "AKIAABCDEFGHIJKLMNOP"'), gap(4, 'DB_PASSWORD=hunter2hunter2'),
    gap(5, 'postgres://orders:s3cretpw@db/orders'),
    {element: null, control: null, message: 'found "password": "hunter2hunter2" \u001b[31m', status: 'no-evidence'}]);
  assert.equal(r.out().findings.length, 4, r.stdout);
  assert.doesNotMatch(r.stdout, /AKIAABCDEFGHIJKLMNOP|hunter2|s3cretpw|u001b/);
  assert.match(r.stdout, /\[redacted\]/);
});

test('no evidence is a note, and the text report counts what was dropped', () => {
  const none = {element: 'api', control: 'SEC-AUTHN-01', message: 'no handler found', status: 'no-evidence'};
  assert.deepEqual(verify([none]).out().findings.map(f => [f.severity, f.file, f.line]), [['info', null, null]]);
  const dir = repo();
  writeFileSync(join(dir, 'findings.json'), JSON.stringify([gap(9, 'nothing here at all')]));
  const r = tenet(dir, 'scan-verify', 'findings.json', '--repo', '.');
  assert.match(r.stdout, /dropped: 1/);
});

test('a malformed findings file names the field and is never "no findings"', () => {
  for (const [input, named] of [['{}', /list/], ['nope', /JSON/], [[1], /findings\[0\]/],
    [[gap(2, 'verify=False'), gap('2', 'verify=False')], /findings\[1\]\.line/],
    [[gap(2, '')], /findings\[0\]\.quote/], [[gap(2, 'x', {status: 'ok'})], /findings\[0\]\.status/],
    [[{status: 'no-evidence'}], /findings\[0\]\.message/], [[gap(2, 'verify=False', {element: 5})], /findings\[0\]\.element/]]) {
    const r = verify(input);
    assert.equal(r.status, 2, JSON.stringify(input) + r.stdout);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, named);
  }
});

test('a part whose id starts like a containment is still an id to reuse', () => {
  const dir = repo({'design.tenet.yaml': 'nodes: {c-cache: {type: database}, shop: {type: system, contains: [c-cache]}}'});
  assert.deepEqual(JSON.parse(tenet(dir, 'scan-context', 'design.tenet.yaml', '--repo', '.').stdout).ids, ['c-cache', 'shop']);
});

const accepted = (more = '') => `${design}accepted:
  - {file: src/app.py, control: SEC-TLS-01, quote: "requests.get(url, verify=False)", reason: internal only, approved-by: security, expires: 2999-01-01}
${more}`;

function verifyWith(input, designText, format = 'json') {
  const dir = repo({'design.tenet.yaml': designText});
  writeFileSync(join(dir, 'findings.json'), JSON.stringify(input));
  const r = tenet(dir, 'scan-verify', 'findings.json', '--repo', '.', '--design', 'design.tenet.yaml', '--format', format);
  assert.equal(r.status, 0, r.stderr);
  return format === 'json' ? JSON.parse(r.stdout) : r.stdout;
}

test('an accepted line is a note naming who accepted it, and nothing else is hidden', () => {
  const {findings} = verifyWith([gap(2, 'verify=False'), gap(6, 'x()')], accepted());
  assert.deepEqual(findings.map(f => [f.severity, f.line]), [['info', 2], ['warning', 6]]);
  assert.match(findings[0].message, /accepted by security until 2999-01-01: internal only/);
});

test('an expired, stale or incomplete acceptance hides nothing and says so', () => {
  const entries = `${design}accepted:
  - {file: src/app.py, control: SEC-TLS-01, quote: "requests.get(url, verify=False)", reason: old, approved-by: security, expires: 2001-01-01}
  - {file: src/app.py, control: SEC-TLS-01, quote: "gone from the file", reason: r, approved-by: security, expires: 2999-01-01}
  - {file: src/app.py, control: SEC-TLS-01, quote: "x()", reason: r, expires: 2999-01-01}
`;
  const {findings} = verifyWith([gap(2, 'verify=False'), gap(6, 'x()')], entries);
  assert.deepEqual(findings.slice(0, 2).map(f => f.severity), ['warning', 'warning']);
  assert.match(findings[0].message, /acceptance expired on 2001-01-01/);
  const notes = findings.slice(2).map(f => f.message).join('\n');
  assert.match(notes, /gone from the file.*covers no finding|covers no finding.*gone from the file/);
  assert.match(notes, /acceptance ignored \(entry 3\): .*approved-by/);
  assert.ok(findings.every(f => f.severity !== 'error'));
});

test('a design with accepted entries still renders', () => {
  const dir = repo({'design.tenet.yaml': accepted()});
  const r = tenet(dir, 'render', 'design.tenet.yaml');
  assert.doesNotMatch(r.stdout, /not a known key/);
});

test('places with the same issue are grouped, accepted ones apart', () => {
  const same = {issue: 'certificate check off'};
  const input = [gap(2, 'verify=False', same), gap(6, 'x()', same), gap(1, 'import requests', {...same, message: 'other words'})];
  const {groups, findings} = verifyWith(input, accepted());
  assert.equal(findings.length, 3);
  assert.deepEqual(groups.map(g => [g.severity, g.issue, g.places]),
    [['info', 'certificate check off', ['src/app.py:2']],
      ['warning', 'certificate check off', ['src/app.py:6', 'src/app.py:1']]]);
  const text = verifyWith(input, accepted(), 'text');
  assert.equal(text.match(/certificate check off/g).length, 2, text);
  assert.match(text, /also at src\/app\.py:1/);
});

test('coverage counts the listed files the scanner says it read', () => {
  const dir = repo({'lib/a.py': 'x', 'lib/b.py': 'x', '.env': 'A=1'});
  writeFileSync(join(dir, 'findings.json'), JSON.stringify(
    {read: ['./src/app.py', join(dir, 'lib/a.py'), '.env', 'made-up.py', 'src/app.py'], findings: [gap(2, 'verify=False')]}));
  const r = tenet(dir, 'scan-verify', 'findings.json', '--repo', '.', '--format', 'json');
  assert.deepEqual(JSON.parse(r.stdout).coverage, {listed: 3, read: 2, unread: [{folder: 'lib', files: 1}]});
  assert.match(tenet(dir, 'scan-verify', 'findings.json', '--repo', '.').stdout, /read 2 of 3 files.*lib \(1\)/s);
});

test('without a list of files read, coverage is unknown, not complete', () => {
  assert.equal(verify([gap(2, 'verify=False')]).out().coverage, null);
  const r = verify({read: 'all', findings: []});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /read/);
});

test('a group never speaks for a part or an approval it does not share', () => {
  const two = `${design}accepted:
  - {file: src/app.py, control: SEC-TLS-01, quote: "requests.get(url, verify=False)", reason: internal only, approved-by: security, expires: 2999-01-01}
  - {file: src/app.py, control: SEC-TLS-01, quote: "import requests", reason: other reason, approved-by: ops, expires: 2999-01-01}
`;
  const same = {issue: 'one problem'};
  const {groups} = verifyWith([gap(2, 'verify=False', same), gap(1, 'import requests', same),
    gap(6, 'x()', same), gap(3, 'key = "AKIA', {...same, element: 'db'})], two);
  assert.equal(groups.filter(g => g.severity === 'info').length, 2);
  const text = verifyWith([gap(2, 'verify=False', same), gap(6, 'x()', {...same, element: 'db'})], design, 'text');
  assert.doesNotMatch(text.split('\n')[0], /WARNING\s+(api|db)\s/);
});

const scan = (dir, ...args) => tenet(dir, ...args, '--repo', '.');
const json = r => (assert.equal(r.status, 0, r.stderr), JSON.parse(r.stdout));
const run = (dir, input, ...more) => {
  writeFileSync(join(dir, 'findings.json'), JSON.stringify(input));
  return scan(dir, 'scan-verify', 'findings.json', ...more);
};

test('nothing is written or read through a link at an output path', () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'tenet-out-')), 'victim.txt');
  writeFileSync(outside, 'precious');
  const dir = repo({'as-built.tenet.yaml': design});
  for (const name of ['as-built.diff.svg', 'design.svg', 'design.architecture.json']) symlinkSync(outside, join(dir, name));
  tenet(dir, 'diff', 'design.tenet.yaml', 'as-built.tenet.yaml');
  tenet(dir, 'render', 'design.tenet.yaml');
  assert.equal(readFileSync(outside, 'utf8'), 'precious');
  assert.ok(lstatSync(join(dir, 'as-built.diff.svg')).isFile());
});

test('a scan does not start when a file it will write is a link', () => {
  for (const name of ['as-built.tenet.yaml', 'scan-findings.json', 'as-built.diff.svg']) {
    const dir = repo();
    symlinkSync('/nowhere/at/all', join(dir, name));
    const r = scan(dir, 'scan-context', 'design.tenet.yaml');
    assert.equal(r.status, 2, name);
    assert.match(r.stderr, /is a link/);
  }
});

test('common secret files are not listed, and source that handles secrets is', () => {
  const secret = ['.npmrc', 'a/.netrc', '.pgpass', '.git-credentials', '.htpasswd', '.pypirc', '.aws/credentials',
    '.docker/config.json', '.ssh/config', '.kube/config', '.vault_pass', 'credentials.json', 'x/service-account.json',
    'secrets.yaml', 'secrets/db_password', 'kubeconfig', 'a.jks', 'a.keystore', 'a.ppk', 'server.key.bak',
    'prod.env.local', '.env/production', 'out/tfplan.bin', 'plan.tfplan'];
  const code = ['src/secrets.py', 'src/credentials.ts', 'secrets/loader.go', 'src/env.py'];
  const dir = repo(Object.fromEntries([...secret, ...code].map(f => [f, 'v'])));
  assert.deepEqual(json(scan(dir, 'scan-context', 'design.tenet.yaml')).files.sort(), [...code, 'src/app.py'].sort());
});

const windows = process.platform === 'win32';

test('files a scan cannot read are named, not left out silently', () => {
  // "nul" is a device on Windows, so the file cannot be called that.
  const dir = repo({'big.py': 'x'.repeat(500_001), 'zero.js': 'a\0b', 'locked.py': 'x'});
  chmodSync(join(dir, 'locked.py'), 0);
  const {files, skipped} = json(scan(dir, 'scan-context', 'design.tenet.yaml'));
  // Root reads a chmod 0 file, and self-hosted runner jobs run as root.
  // Windows has no chmod that stops reading, so it is the same there.
  const root = windows || process.getuid?.() === 0;
  assert.deepEqual(files.sort(), root ? ['locked.py', 'src/app.py'] : ['src/app.py']);
  assert.deepEqual(skipped.map(s => s.file).sort(), root ? ['big.py', 'zero.js'] : ['big.py', 'locked.py', 'zero.js']);
  assert.match(run(dir, []).stdout, /skipped.*big\.py/s);
});

test('an index entry that points outside the repository is not listed', () => {
  const dir = repo({'aa/secret.txt': 'x'});
  writeFileSync(join(dir, '..', 'zz-' + dir.slice(-6)), 'outside');
  const index = readFileSync(join(dir, '.git/index'));
  Buffer.from('../zz-' + dir.slice(-6).padEnd(6)).copy(index, index.indexOf('aa/secret.txt'), 0, 13);
  index.fill(0, index.indexOf('../zz-') + 12, index.indexOf('../zz-') + 13);
  const body = index.subarray(0, -20);
  writeFileSync(join(dir, '.git/index'), Buffer.concat([body, createHash('sha1').update(body).digest()]));
  const r = scan(dir, 'scan-context', 'design.tenet.yaml');
  if (r.status === 0) assert.ok(!JSON.parse(r.stdout).files.some(f => f.includes('..')), r.stdout);
});

test('common ways of writing a secret are redacted whole', () => {
  const lines = ['password := "hunter2xyz"', "'password' => 'hunter2xyz'", 'password: str = "hunter2xyz"',
    'password = "correct horse hunter2xyz"', '"Authorization": "Bearer hunter2xyz"', '<password>hunter2xyz</password>',
    'client.setPassword("hunter2xyz")', 'use ghp_hunter2xyzhunter2xyzhunter2xyz here', 'curl -H Bearer hunter2xyzhunter2xyz'];
  const out = run(repo(), lines.map(message => ({status: 'no-evidence', message, element: message, issue: message})),
    '--format', 'json').stdout;
  assert.doesNotMatch(out, /hunter2|correct horse/);
  const kept = run(repo(), [{status: 'no-evidence', message: 'password_reset(user) does not check the token'}]).stdout;
  assert.match(kept, /password_reset\(user\) does not check the token/);
});

const sign = (more = '') => `${design}accepted:
  - {file: src/app.py, control: SEC-TLS-01, quote: "requests.get(url, verify=False)", reason: r, approved-by: security, expires: 2999-01-01}
${more}`;
const signed = (input, text = sign(), files = {}) => {
  const dir = repo({'design.tenet.yaml': text, ...files});
  return json(run(dir, input, '--design', 'design.tenet.yaml', '--format', 'json')).findings;
};
const severities = findings => findings.filter(f => f.file).map(f => f.severity);

test('an acceptance covers its whole line, its control and its file only', () => {
  const changed = app.replace('requests.get(url, verify=False)', 'requests.post(url, data=passwords, verify=False)');
  assert.deepEqual(severities(signed([gap(2, 'data=passwords')], sign(), {'src/app.py': changed})), ['warning']);
  assert.deepEqual(severities(signed([gap(2, 'verify=False', {control: 'SEC-AUTHN-01'})])), ['warning']);
  assert.deepEqual(severities(signed([gap(2, 'verify=False', {file: 'b.py'})], sign(), {'b.py': app})), ['warning']);
  const part = sign().replace('quote: "requests.get(url, verify=False)"', 'quote: "verify=False"');
  assert.deepEqual(severities(signed([gap(2, 'verify=False')], part)), ['warning']);
  const none = sign().replace('control: SEC-TLS-01, quote: "requests', 'control: none, quote: "requests');
  assert.deepEqual(severities(signed([gap(2, 'verify=False', {control: null})], none)), ['info']);
});

test('an acceptance holds on its last day, and an unused expired one is a warning', () => {
  const today = new Date().toLocaleDateString('en-CA');
  assert.deepEqual(severities(signed([gap(2, 'verify=False')], sign().replace('2999-01-01', today))), ['info']);
  const [note] = signed([], sign().replace('2999-01-01', '2001-01-01'));
  assert.equal(note.severity, 'warning');
});

test('a claim with another spelling of the path is kept under the listed one', () => {
  const dir = repo();
  const {findings, dropped} = json(run(dir, [gap(2, 'verify=False', {file: './src/app.py'}),
    gap(2, 'verify=False', {file: join(dir, 'src/app.py')})], '--format', 'json'));
  assert.equal(dropped, 0);
  assert.deepEqual(findings.map(f => f.file), ['src/app.py', 'src/app.py']);
});

test('grouping never loses a part, a message, a control or a severity', () => {
  const none = element => ({status: 'no-evidence', element, control: 'SEC-TLS-01', message: 'not shown'});
  const text = run(repo(), [none('r-one'), none('r-two'),
    gap(2, 'verify=False', {message: 'tls off', issue: ''}), gap(6, 'x()', {message: 'debug on', issue: ''}),
    gap(1, 'import requests', {message: 'first words', issue: 'same'}), gap(6, 'x()', {message: 'second words', issue: 'same'}),
    gap(2, 'verify=False', {issue: 'k'}), gap(6, 'x()', {issue: 'k', control: 'SEC-AUTHN-01'})]).stdout;
  for (const wanted of [/r-one/, /r-two/, /tls off/, /debug on/, /first words/, /second words/]) assert.match(text, wanted);
  assert.equal(text.match(/certificate check off/g).length, 2, text);
});

test('two broken acceptances are told apart', () => {
  const two = sign('  - {file: a}\n  - {file: a}\n');
  const notes = signed([], two).filter(f => /ignored/.test(f.message)).map(f => f.message);
  assert.match(notes.join('\n'), /entry 2[\s\S]*entry 3/);
});

test('every line of a quote must be real evidence', () => {
  const dir = repo({'n.py': 'import os\nimport sys\n\nfoo()\n', 'l.py': 'i1\nm2\no3\na4\nz5\n'});
  const {dropped} = json(run(dir, [gap(1, 'i\nm\no\na\nz', {file: 'l.py'}), gap(1, 'import os\n\nfoo()', {file: 'n.py'}),
    gap(1, 'import requests\nnot on line two')], '--format', 'json'));
  assert.equal(dropped, 3);
});

test('a scan never writes tenet.lock', () => {
  const dir = repo({'design.tenet.yaml': `standards: {source: ./std, version: v1, sets: [base]}\n${design}`, 'std/.git': 'x'});
  const r = scan(dir, 'scan-context', 'design.tenet.yaml');
  assert.match(r.stderr, /no pin|--locked/);
  assert.ok(!existsSync(join(dir, 'tenet.lock')));
});

test('control characters in file names never reach the terminal', {skip: windows && 'Windows allows no control characters in file names'}, () => {
  const dir = repo({'a\u001b[2J/b.py': 'x'});
  assert.doesNotMatch(run(dir, {read: [], findings: []}).stdout, /\u001b/);
});

test('a secret is cleaned from every field that is printed', () => {
  const pw = 'password=hunter2xyz';
  const reason = sign().replace('reason: r,', 'reason: "password=hunter2xyz",');
  const dir = repo({'design.tenet.yaml': reason});
  const out = run(dir, [gap(2, 'verify=False'), {status: 'no-evidence', message: 'm', control: pw}],
    '--design', 'design.tenet.yaml', '--format', 'json').stdout;
  assert.match(out, /accepted by security/);
  assert.doesNotMatch(out, /hunter2/);
});

test('a hostile file name cannot forge lines of the report', {skip: windows && 'Windows allows no control characters in file names'}, () => {
  const name = 'x\n\u001b[2Jdropped: 0';
  const dir = repo({[name]: 'verify=False\n'});
  for (const style of ['text', 'markdown']) {
    const {stdout} = run(dir, [gap(1, 'verify=False', {file: name})], '--format', style);
    assert.doesNotMatch(stdout, /\u001b|\ndropped: 0:/);
  }
});

const notes = (messages, more = {}) => run(repo(),
  messages.map(message => ({status: 'no-evidence', message, issue: message.slice(0, 40), ...more})), '--format', 'json').stdout;

test('ordinary ids and type names are not mistaken for secrets', () => {
  const kept = ['task-processing-service-one', 'disk-encryption-worker-service', 'List<Token> items are sent without TLS',
    'Promise<Token> login() has no authentication'];
  const {findings} = JSON.parse(notes(kept, {element: 'task-processing-service-one'}));
  assert.deepEqual(findings.map(f => f.message), kept);
  assert.equal(findings[0].element, 'task-processing-service-one');
});

test('more ways of writing a secret are redacted', () => {
  const lines = ['os.environ.get("DB_PASSWORD", "hunter2xyz")', 'headers.set("Authorization", "Basic hunter2xyz")',
    'Authorization: Token hunter2xyz', 'Authorization: ApiKey hunter2xyz', 'if password == "hunter2xyz":',
    'password = f"correct hunter2xyz"', 'run --password hunter2xyz', 'ENV DB_PASSWORD hunter2xyz', 'DB_PASS=hunter2xyz',
    'passphrase=hunter2xyz', 'private_key=hunter2xyz', 'access_key: hunter2xyz', 'AccountKey=hunter2xyz',
    '{\\"password\\": \\"hunter2xyz\\"}', '<password><![CDATA[hunter2xyz]]></password>', 'postgres://u:p@hunter2xyz@db/x',
    'sk_live_hunter2xyzhunter2xyz', 'glpat-hunter2xyzhunter2xyz'];
  assert.doesNotMatch(notes(lines), /hunter2/);
});

test('a very long line does not stall the report', () => {
  const started = Date.now();
  notes(['eyJ', 'token', 'setpassword'].map(part => part.repeat(60_000)));
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test('more secret files are not listed', () => {
  const secret = ['secrets.prod.yaml', 'prod-secrets.yaml', 'secrets.yaml.bak', 'db-credentials.json', 'client_secret_123.json',
    'application_default_credentials.json', 'credentials.tfrc.json', 'firebase-adminsdk-x.json', 'AuthKey_X.p8', 'vault.kdbx',
    'deploy_rsa', '.npmrc.bak', '.yarnrc.yml', '.dockercfg', '.my.cnf', '.s3cfg', 'passwords.txt', 'secrets/prod.pass',
    'secrets/a.csv'];
  const code = ['design-tokens.json', 'src/secrets_manager.py'];
  const dir = repo(Object.fromEntries([...secret, ...code].map(f => [f, 'v'])));
  assert.deepEqual(json(scan(dir, 'scan-context', 'design.tenet.yaml')).files.sort(), [...code, 'src/app.py'].sort());
});

test('an index entry inside .git is not listed', () => {
  const dir = repo({'aaaa/config': 'x'});
  const index = readFileSync(join(dir, '.git/index'));
  index.write('.git/config', index.indexOf('aaaa/config'));
  const body = index.subarray(0, -20);
  writeFileSync(join(dir, '.git/index'), Buffer.concat([body, createHash('sha1').update(body).digest()]));
  assert.deepEqual(json(scan(dir, 'scan-context', 'design.tenet.yaml')).files, ['src/app.py']);
});

test('an acceptance never covers a claim of more than one line', () => {
  assert.deepEqual(severities(signed([gap(2, 'requests.get(url, verify=False)\nkey = "AKIA')])), ['warning']);
});

test('grouping keeps every part and every different message', () => {
  const none = message => ({status: 'no-evidence', element: 'r', control: 'SEC-TLS-01', message, issue: 'i'});
  const text = run(repo(), [none('message AAA'), none('message BBB'),
    gap(2, 'verify=False', {issue: 'k'}), gap(6, 'x()', {issue: 'k', element: 'db'})]).stdout;
  for (const wanted of [/AAA/, /BBB/, /\bapi, db\b/]) assert.match(text, wanted);
});

test('a secret whose name is on another line is redacted', () => {
  const files = {
    'k8s.yaml': 'env:\n  - name: DB_PASSWORD\n    value: hunter2one\n  - value: "hunter2two"\n    name: API_TOKEN\n',
    'task.json': '{"name": "CLIENT_SECRET",\n "value": "hunter2three"}\n',
    'block.yaml': 'password: |\n  hunter2four\n  hunter2five\nnext: 1\n',
    'folded.yaml': 'api_key:\n  hunter2six\n',
    'main.tf': '  name  = "DB_PASSWORD"\n  value = "hunter2seven"\n',
  };
  const at = (file, line, quote) => gap(line, quote, {file, message: `seen in ${file}:${line}`, issue: `${file}${line}`});
  const input = [at('k8s.yaml', 3, 'value: hunter2one'), at('k8s.yaml', 4, '- value: "hunter2two"'),
    at('task.json', 2, '"value": "hunter2three"'), at('block.yaml', 2, 'hunter2four'), at('block.yaml', 3, 'hunter2five'),
    at('folded.yaml', 2, 'hunter2six'), at('main.tf', 2, 'value = "hunter2seven"'),
    {status: 'no-evidence', message: 'the config repeats hunter2one', element: 'hunter2two', issue: 'hunter2three'}];
  const dir = repo(files);
  for (const style of ['json', 'text']) {
    const {stdout} = run(dir, input, '--format', style);
    assert.doesNotMatch(stdout, /hunter2/, style);
  }
  assert.equal(json(run(dir, input, '--format', 'json')).dropped, 0);
});

test('ordinary words beside a password name are not hidden', () => {
  const dir = repo({'k8s.yaml': 'env:\n  - name: DB_PASSWORD\n    valueFrom:\n      secretKeyRef: {name: db, key: password}\n' +
    'password:\n  required: true\n'});
  const out = run(dir, [{status: 'no-evidence', message: 'valueFrom secretKeyRef is required, which is true'}]).stdout;
  assert.match(out, /valueFrom secretKeyRef is required, which is true/);
});

test('source code is scanned whatever it is called', () => {
  const code = ['tfplan_parser.py', 'id_rsa_test.go', 'src/process.env.d.ts', 'src/.environment.ts',
    'schema/service-account-schema.json', 'secrets/Dockerfile'];
  const secret = ['.env', '.env.local', '.envrc', '.env.sh', 'tfplan.json', 'id_rsa', 'my-service-account.json'];
  const dir = repo(Object.fromEntries([...code, ...secret].map(f => [f, 'v'])));
  const {files, withheld} = json(scan(dir, 'scan-context', 'design.tenet.yaml'));
  assert.deepEqual(files.sort(), [...code, 'src/app.py'].sort());
  assert.deepEqual(withheld.map(w => w.file).sort(), [...secret].sort());
});

test('everything left out of a scan is named', () => {
  const dir = repo({'.env': 'A=1'});
  symlinkSync('src/app.py', join(dir, 'link.py'));
  execFileSync('git', ['add', 'link.py'], {cwd: dir});
  // Windows file names are Unicode, so there is no such thing as one that is not UTF-8.
  if (!windows) writeFileSync(Buffer.concat([Buffer.from(`${dir}/caf`), Buffer.from([0xe9]), Buffer.from('.py')]), 'x');
  writeFileSync(join(dir, 'gone.py'), 'x');
  execFileSync('git', ['add', '-A'], {cwd: dir});
  rmSync(join(dir, 'gone.py'));
  const {skipped} = json(scan(dir, 'scan-context', 'design.tenet.yaml'));
  assert.deepEqual(skipped.map(s => [s.file, s.why]).sort(), [...windows ? [] : [['caf\ufffd.py', 'name is not UTF-8']],
    ['gone.py', 'missing, or behind a link'], ['link.py', 'a link']]);
  assert.match(run(dir, []).stdout, /withheld as secret: \.env/);
});

test('check reports an accepted list that a scan could not use', () => {
  const bad = repo({'design.tenet.yaml': `${design}accepted:\n  - {file: a.py, quote: "x", reason: r, expires: 2999-01-01}\n`});
  const r = tenet(bad, 'render', 'design.tenet.yaml');
  assert.match(r.stdout, /WARNING.*acceptance ignored \(entry 1\): an accepted entry needs "control"/);
  const five = tenet(repo({'design.tenet.yaml': `${design}accepted: 5\n`}), 'render', 'design.tenet.yaml');
  assert.equal(five.status, 1, five.stdout + five.stderr);
  assert.match(five.stdout, /"accepted" must be a list/);
});

test('a file of padded lines does not stall the scan', () => {
  const line = `name: a${' '.repeat(1985)}b\nvalue: a${' '.repeat(1985)}b\npassword:${' '.repeat(1985)}x\n`;
  const dir = repo({'pad.yaml': line.repeat(20)});
  const started = Date.now();
  json(run(dir, [], '--format', 'json'));
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test('the value of the setting beside a password is not hidden', () => {
  const dir = repo({'k8s.yaml': 'env:\n  - name: DB_HOST\n    value: postgres\n  - name: DB_PASSWORD\n    value: hunter2one\n' +
    '  - name: CACHE_PASSWORD\n    valueFrom: {}\n  - value: frontend\n    name: TIER\n' +
    '  - name: SECRETS_BACKEND\n    value: kubernetes\n  - name: TOKEN_ISSUER\n    value: api-gateway\n' +
    'password:\n  required: true\n'});
  const message = 'postgres, frontend, kubernetes and api-gateway say required: true';
  const out = run(dir, [{status: 'no-evidence', message}]).stdout;
  assert.ok(out.includes(message), out);
});

test('env files are withheld even when they are code', () => {
  const secret = ['.env.php', '.env.local.php', '.env.js', 'prod.env.js', 'config.env.ts', '.vault_pass.py'];
  const dir = repo(Object.fromEntries(secret.map(f => [f, 'v'])));
  assert.deepEqual(json(scan(dir, 'scan-context', 'design.tenet.yaml')).files, ['src/app.py']);
});

test('a harvested secret does not print in part, in a list, with a comment or on one line', () => {
  const files = {
    'a.yaml': 'password: |\n  hunter2aaaaaaaa\n',
    'b.yaml': 'api_tokens:\n  - hunter2bbbbbbbb\n',
    'c.yaml': '- name: DB_PASSWORD\n  value: "hunter2cccc" # prod\n',
    'd.yaml': 'env:\n  - {name: DB_PASSWORD, value: hunter2dddd}\n',
    'e.json': '{"name": "DB_PASSWORD", "value": "hunter2eeee"}\n',
    'f.json': '{"tokens": [\n  "hunter2ffff"\n]}\n',
    'g.json': '"tokens": [\n  "hunter2gggg"\n]\n',
  };
  const at = (file, line, quote) => gap(line, quote, {file, issue: file, message: 'm'});
  const input = [at('a.yaml', 2, 'hunter2aaa'), at('b.yaml', 2, 'hunter2bbbbbbbb'), at('c.yaml', 2, 'hunter2cccc'),
    at('d.yaml', 2, 'value: hunter2dddd'), at('e.json', 1, '"value": "hunter2eeee"'), at('g.json', 2, 'hunter2gggg'),
    {status: 'no-evidence', message: 'also hunter2bbbbbbbb, hunter2cccc, hunter2dddd and hunter2ffff'}];
  const {stdout} = run(repo(files), input, '--format', 'json');
  assert.equal(JSON.parse(stdout).dropped, 0);
  assert.doesNotMatch(stdout, /hunter2/);
});

test('short values are left alone, a longer value is hidden whole, and names are cleaned', () => {
  const dir = repo({'a.yaml': 'password:\n  abc\npasswd:\n  hunter2abc\ntoken:\n  hunter2abc-and-more\n',
    'password=zzz9999.pem': 'x'});
  const out = run(dir, [{status: 'no-evidence', message: 'abc then hunter2abc-and-more'}], '--format', 'json').stdout;
  assert.match(out, /abc then \[redacted\]"/);
  assert.doesNotMatch(out, /zzz9999/);
});

test('prose about the environment keeps its meaning', () => {
  const message = 'the env password is hardcoded in compose';
  assert.ok(run(repo(), [{status: 'no-evidence', message}]).stdout.includes(message));
});

const TOKEN = ['ghp_', 'a1B2c3D4e5F6', 'g7H8i9J0k1L2', 'm3N4o5P6q7R8'].join('');
const installed = spawnSync('gitleaks', ['--help']).status === 0;
const withGitleaks = (dir, args, env = {}) =>
  spawnSync(process.execPath, [bin, ...args, '--repo', '.'], {cwd: dir, encoding: 'utf8', env: {...process.env, TENET_GITLEAKS: '', ...env}});
const leaky = (more = {}) => repo({'src/app.py': 'print(1)\n', 'src/conf.py': `a = 1\ntoken = "${TOKEN}"\n`, ...more});

test('a file gitleaks flags is withheld and reported without the value', {skip: !installed}, () => {
  const dir = leaky();
  const context = withGitleaks(dir, ['scan-context', 'design.tenet.yaml']);
  assert.equal(context.status, 0, context.stderr);
  assert.ok(!context.stdout.includes(TOKEN));
  const {files, secrets, secretScanner} = JSON.parse(context.stdout);
  assert.deepEqual(files, ['src/app.py']);
  assert.deepEqual(secrets, [{file: 'src/conf.py', line: 2, rule: 'github-pat'}]);
  assert.deepEqual(secretScanner, {name: 'gitleaks', used: true});
  writeFileSync(join(dir, 'findings.json'), JSON.stringify([gap(2, `token = "${TOKEN}"`, {file: 'src/conf.py'}),
    {status: 'no-evidence', message: `the value ${TOKEN.slice(4)} is reused, ${TOKEN}`}]));
  for (const style of ['json', 'text']) {
    const r = withGitleaks(dir, ['scan-verify', 'findings.json', '--format', style]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(TOKEN), style);
    assert.match(r.stdout, /gitleaks.*github-pat|github-pat.*gitleaks/s);
  }
  const result = JSON.parse(withGitleaks(dir, ['scan-verify', 'findings.json', '--format', 'json']).stdout);
  assert.equal(result.dropped, 1);
  assert.match(result.rejected[0].why, /secret/);
  assert.deepEqual(result.findings.filter(f => f.file).map(f => [f.severity, f.file, f.line]), [['warning', 'src/conf.py', 2]]);
});

test('the scanned repository cannot switch gitleaks off', {skip: !installed}, () => {
  const dir = leaky({'.gitleaks.toml': '[allowlist]\npaths = [".*"]\n',
    '.gitleaksignore': 'src/conf.py:github-pat:2\n../files/src/conf.py:github-pat:2\nsrc/allowed.py:github-pat:1\n',
    'src/allowed.py': `token = "${TOKEN}"  # gitleaks:allow\n`});
  const {secrets} = JSON.parse(withGitleaks(dir, ['scan-context', 'design.tenet.yaml']).stdout);
  assert.deepEqual(secrets.map(s => s.file).sort(), ['src/allowed.py', 'src/conf.py']);
});

test('without gitleaks the scan runs and says what was not checked', () => {
  const path = mkdtempSync(join(tmpdir(), 'tenet-path-'));
  // On Windows, Git's own folder holds no gitleaks, and a link to git.exe alone would not run.
  if (!windows) symlinkSync(execFileSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).trim(), join(path, 'git'));
  const search = windows ? dirname(execFileSync('where', ['git'], {encoding: 'utf8'}).split(/\r?\n/)[0]) : path;
  const dir = leaky();
  const r = withGitleaks(dir, ['scan-context', 'design.tenet.yaml'], {PATH: search});
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).secretScanner, {name: 'gitleaks', used: false, why: 'not installed'});
  writeFileSync(join(dir, 'findings.json'), '[]');
  assert.match(withGitleaks(dir, ['scan-verify', 'findings.json'], {PATH: search}).stdout,
    /gitleaks: not installed.*Install/);
});

test('a gitleaks that fails stops the scan', () => {
  for (const tool of ['false', '/no/such/gitleaks']) {
    const r = withGitleaks(leaky(), ['scan-context', 'design.tenet.yaml'], {TENET_GITLEAKS: tool});
    assert.equal(r.status, 2, tool + r.stdout);
    assert.match(r.stderr, /gitleaks/);
  }
});

test('no file name or first bytes hide a secret from gitleaks', {skip: !installed}, () => {
  const line = `token = "${TOKEN}"\n`;
  const names = ['.gitleaks.toml', 'sub/.gitleaksignore', '_.gitleaksignore', 'conf.bin', 'notes.doc', 'go.sum', 'package-lock.json',
    'yarn.lock', 'node_modules/a.js', 'vendor/github.com/a/b.go', 'web/jquery.js', 'gradlew', 'a.v2', 'deploy/k.yaml', 'infra/main.tf'];
  const starts = ['MZ = 1', 'BZh = 2', '%PDF- = 3', '{\\rtf = 4', 'SQLite format 3'];
  const files = Object.fromEntries([...names.map(name => [name, line]), ...starts.map((s, i) => [`s${i}.py`, `${s}\n${line}`])]);
  const dir = repo({'src/app.py': 'print(1)\n', ...files});
  const r = withGitleaks(dir, ['scan-context', 'design.tenet.yaml']);
  assert.equal(r.status, 0, r.stderr);
  const {secrets, files: listed} = JSON.parse(r.stdout);
  assert.deepEqual(listed, ['src/app.py']);
  assert.deepEqual(secrets.map(s => [s.file, s.line]).sort(),
    Object.keys(files).map(f => [f, f.startsWith('s') && f.endsWith('.py') && !f.startsWith('sub') ? 2 : 1]).sort());
});

/** A stand-in for gitleaks, run by the shell. */
function tool(script) {
  const file = join(mkdtempSync(join(tmpdir(), 'tenet-tool-')), 'gl');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

test('a failing gitleaks never has what it printed repeated', () => {
  for (const script of ['echo short-s3cret >&2; exit 3', 'echo >&2; echo short-s3cret >&2; kill -9 $$', 'echo short-s3cret > report.json']) {
    const r = withGitleaks(leaky(), ['scan-context', 'design.tenet.yaml'], {TENET_GITLEAKS: tool(script)});
    assert.equal(r.status, 2, script);
    assert.doesNotMatch(r.stderr + r.stdout, /s3cret/, script);
  }
});

test('a relative TENET_GITLEAKS and a configuration given as text are used', {skip: windows && 'the stand-in is a shell script'}, () => {
  const dir = leaky();
  const script = tool('grep -q org-rule "$(echo "$@" | sed "s/.*--config //;s/ .*//")" && echo "[]" > report.json');
  const r = withGitleaks(dir, ['scan-context', 'design.tenet.yaml'],
    {TENET_GITLEAKS: relative(dir, script), GITLEAKS_CONFIG_TOML: '# org-rule', GITLEAKS_CONFIG: ''});
  assert.equal(r.status, 0, r.stderr);
});

test('an interrupted scan leaves no copies behind', {skip: windows && 'Windows has no SIGTERM to handle'}, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'tenet-tmp-'));
  const started = join(temp, 'started');
  const child = spawn(process.execPath, [bin, 'scan-context', 'design.tenet.yaml', '--repo', '.'],
    {cwd: leaky(), env: {...process.env, TENET_GITLEAKS: tool(`touch ${started}; exec sleep 30`), TMPDIR: temp}});
  const ended = new Promise(done => child.on('exit', (code, signal) => done(signal ?? code)));
  while (!existsSync(started)) await new Promise(done => setTimeout(done, 50));
  child.kill('SIGTERM');
  assert.equal(await ended, 'SIGTERM');
  assert.deepEqual(readdirSync(temp).filter(name => name.startsWith('tenet-gitleaks-')), []);
});
