import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import rpc from 'vscode-jsonrpc/node';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));

/** A project whose standards, a plain directory, require SEC-DATA-01 on databases. */
function project(name = 'tenet lsp é-') {
  const dir = mkdtempSync(join(tmpdir(), name));
  mkdirSync(join(dir, 'std'));
  cpSync(path('../../controls'), join(dir, 'std/controls'), {recursive: true});
  writeFileSync(join(dir, 'std/standards.yaml'),
    'library: controls\nsets:\n  baseline:\n    - {control: SEC-DATA-01, on: {node-type: database}}\n');
  return dir;
}
const design = (controls = '') => `title: Orders
standards: {source: ./std, sets: [baseline]}
nodes:
  api: {type: service}
  db:
    type: database${controls}
connects:
  - api -> db: JDBC
`;
const missing = design(), fixed = design('\n    controls: [SEC-DATA-01]');

async function server(t, env = {}, args = [], capabilities = {}, initializationOptions) {
  const child = spawn(process.execPath, [path('../bin/tenet.mjs'), 'lsp', ...args],
    {stdio: ['pipe', 'pipe', 'inherit'], env: {...process.env, ...env}});
  const client = rpc.createMessageConnection(new rpc.StreamMessageReader(child.stdout), new rpc.StreamMessageWriter(child.stdin));
  const published = [], waiting = [];
  client.onNotification('textDocument/publishDiagnostics', p => waiting.length ? waiting.shift()(p) : published.push(p));
  client.listen();
  // Waited for: a server still writing would fill the temporary folder while it is being removed.
  t.after(async () => {
    client.dispose();
    if (child.exitCode !== null || child.signalCode) return;
    const gone = new Promise(done => child.once('exit', done));
    child.kill();
    await gone;
  });
  await client.sendRequest('initialize', {processId: process.pid, rootUri: null, capabilities, initializationOptions});
  client.sendNotification('initialized', {});
  const next = () => published.length ? Promise.resolve(published.shift()) : new Promise(done => waiting.push(done));
  const uri = file => pathToFileURL(file).href;
  let version = 1;
  // A test may end with a notification still being written, and the teardown closes the stream under it.
  const send = (method, params) => client.sendNotification(method, params).catch(error => {
    if (error.code !== 'ERR_STREAM_DESTROYED') throw error;
  });
  return {
    next, published, client, uri,
    open: (file, text) => send('textDocument/didOpen',
      {textDocument: {uri: uri(file), languageId: 'yaml', version: version++, text}}),
    change: (file, text) => send('textDocument/didChange',
      {textDocument: {uri: uri(file), version: version++}, contentChanges: [{text}]}),
    save: file => send('textDocument/didSave', {textDocument: {uri: uri(file)}}),
    close: file => send('textDocument/didClose', {textDocument: {uri: uri(file)}}),
    openUri: (uri, text) => send('textDocument/didOpen',
      {textDocument: {uri, languageId: 'yaml', version: version++, text}}),
  };
}
const brief = p => p.diagnostics.map(d => [d.range.start.line + 1, d.severity, d.message]);
const errors = p => brief(p).filter(([, severity]) => severity === 1);

test('open underlines without writing, save writes, and a fix clears it', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, missing);
  const s = await server(t);

  s.open(file, missing);
  const opened = await s.next();
  assert.deepEqual(errors(opened).map(([line]) => line), [5]);
  assert.match(errors(opened)[0][2], /^SEC-DATA-01 missing/);
  assert.ok(!existsSync(join(dir, 'a.svg')) && !existsSync(join(dir, 'a.architecture.json')));

  s.save(file);
  assert.deepEqual(errors(await s.next()).map(([line]) => line), [5]);
  assert.ok(existsSync(join(dir, 'a.svg')) && existsSync(join(dir, 'a.architecture.json')));
  assert.ok(!existsSync(join(dir, 'a.preview.svg')));

  s.change(file, `${missing}  - db -> nobody\n`);
  const typed = await s.next();
  assert.deepEqual(errors(typed).map(([line]) => line).sort(), [5, 9]);
  assert.match(errors(typed).find(([line]) => line === 9)[2], /no node called 'nobody'/);
  s.change(file, missing);
  assert.deepEqual(errors(await s.next()).map(([line]) => line), [5]);

  writeFileSync(file, fixed);
  s.save(file);
  assert.deepEqual(errors(await s.next()), []);

  s.close(file);
  assert.deepEqual((await s.next()).diagnostics, []);
});

test('two saves in a row end with the newest content, and nothing follows a close', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml'), other = join(dir, 'b.tenet.yaml');
  writeFileSync(file, fixed);
  const s = await server(t);
  s.open(file, fixed);
  await s.next();
  s.save(file);
  writeFileSync(file, missing);
  s.save(file);
  await s.next();
  assert.deepEqual(errors(await s.next()).map(([line]) => line), [5]);

  writeFileSync(other, missing);
  s.open(other, missing);
  s.close(other);
  assert.deepEqual((await s.next()).diagnostics, []);
  await new Promise(done => setTimeout(done, 4000));
  assert.deepEqual(s.published, []);
});

test('another YAML file is left alone', async t => {
  const dir = project(), file = join(dir, 'compose.yaml');
  writeFileSync(file, 'nodes: 5\n');
  const s = await server(t);
  s.open(file, 'nodes: 5\n');
  s.save(file);
  await new Promise(done => setTimeout(done, 2000));
  assert.deepEqual(s.published, []);
});

test('standards from Git that are not cached are neither fetched nor pinned', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  const git = (...args) => assert.equal(spawnSync('git', ['-C', join(dir, 'std'), '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]).status, 0);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one'); git('tag', 'v1');
  const text = missing.replace('source: ./std,', 'source: ./std, version: v1,');
  writeFileSync(file, text);
  const s = await server(t);
  s.open(file, text);
  const got = brief(await s.next());
  assert.equal(got.length, 1);
  assert.equal(got[0][0], 2);
  assert.match(got[0][2], /^design not checked: standards not fetched/);
  s.save(file);
  await s.next();
  assert.ok(!existsSync(join(dir, 'tenet.lock')));
});

const pause = ms => new Promise(done => setTimeout(done, ms));
async function appears(...files) {
  for (let n = 0; n < 300 && !files.every(f => existsSync(f)); n++) await pause(100);
  return files.every(f => existsSync(f));
}

test('a URL in a design is not loaded, whatever hosts the user allows', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml'), log = join(dir, 'net.log'), home = join(dir, 'home');
  // Records and refuses every lookup and connection, so nothing real is contacted.
  writeFileSync(join(dir, 'hook.cjs'), `
    const dns = require('dns'), net = require('net'), fs = require('fs');
    const note = what => fs.appendFileSync(${JSON.stringify(log)}, what + '\\n');
    const refuse = () => Object.assign(new Error('refused by the test'), {code: 'ECONNREFUSED'});
    dns.lookup = (host, options, done) => { note(host); process.nextTick(done ?? options, refuse()); };
    dns.promises.lookup = async host => { note(host); throw refuse(); };
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      const to = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (to && to.path && !to.port) return connect.apply(this, args);
      note(to?.host ?? String(to));
      process.nextTick(() => this.destroy(refuse()));
      return this;
    };`);
  mkdirSync(home);
  writeFileSync(join(home, '.calm.json'), JSON.stringify({allowedRemoteHosts: ['home.example.invalid']}));
  const urls = ['calm.finos.org', 'home.example.invalid', 'env.example.invalid'].map(h => `https://${h}/x.json`);
  const text = `adrs: [${urls.join(', ')}]\n${fixed}controls:
  x:
    description: d
    requirements:
${urls.map(url => `      - requirement-url: ${url}\n        config: {control-id: X-1, name: n, description: d}`).join('\n')}
`;
  writeFileSync(file, text);
  const s = await server(t, {HOME: home, NODE_OPTIONS: `--require ${JSON.stringify(join(dir, 'hook.cjs'))}`,
    CALM_ALLOWED_REMOTE_HOSTS: 'calm.finos.org,env.example.invalid'});
  s.open(file, text);
  const got = brief(await s.next());
  assert.equal(got.filter(([, , message]) => /the editor loads no URLs/.test(message)).length, 3, JSON.stringify(got));
  assert.deepEqual(got.filter(([, severity]) => severity === 1), []);
  assert.equal(existsSync(log) ? readFileSync(log, 'utf8') : '', '');
});

test('a diagram that cannot be written is reported beside what the check found', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, fixed);
  const s = await server(t);
  s.open(file, fixed);
  await s.next();
  mkdirSync(join(dir, 'a.svg'));
  writeFileSync(file, missing);
  s.save(file);
  const got = brief(await s.next());
  assert.ok(got.some(([line, severity, message]) => line === 5 && severity === 1 && message.startsWith('SEC-DATA-01 missing')), JSON.stringify(got));
  assert.ok(got.some(([, severity, message]) => severity === 2 && /could not be written/.test(message)), JSON.stringify(got));
});

test('closing right after a save still writes', async t => {
  const dir = project(), s = await server(t);
  const queued = join(dir, 'a.tenet.yaml'), running = join(dir, 'b.tenet.yaml');
  writeFileSync(queued, missing);
  s.open(queued, missing);
  s.save(queued);
  s.close(queued);
  assert.ok(await appears(join(dir, 'a.svg'), join(dir, 'a.architecture.json')));

  writeFileSync(running, missing);
  s.open(running, missing);
  await s.next();
  await s.next();
  s.save(running);
  s.close(running);
  assert.ok(await appears(join(dir, 'b.svg'), join(dir, 'b.architecture.json')));
});

test('typing leaves the underlines to the editor, and moves them when it has to send them again', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, missing);
  const s = await server(t);
  s.open(file, missing);
  await s.next();
  const longer = `# one\n# two\n${missing}`;
  s.change(file, longer);
  await pause(1000);
  assert.deepEqual(s.published, []);
  s.change(file, `${longer}  - db -> nobody\n`);
  assert.deepEqual(errors(await s.next()).map(([line]) => line).sort((a, b) => a - b), [7, 11]);
});

const messages = p => p.diagnostics.map(d => d.message);

test('text that is broken when opened is underlined, though the file on disk is not', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, fixed);
  const s = await server(t);
  s.open(file, `${fixed}  - db -> nobody\n`);
  let got = await s.next();
  while (!errors(got).length) got = await s.next();
  assert.match(errors(got)[0][2], /no node called 'nobody'/);
});

test('an error found on open goes when the typing fixes it, and the design is not shown clean', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml'), broken = `${fixed}  - db -> nobody\n`;
  writeFileSync(file, broken);
  const s = await server(t);
  s.open(file, broken);
  let got = await s.next();
  while (!errors(got).length) got = await s.next();
  await pause(500);
  s.published.length = 0;
  s.change(file, fixed);
  got = await s.next();
  assert.deepEqual(errors(got), []);
  assert.deepEqual(messages(got), ['not checked yet: save to check this design']);
});

test('a burst of typing is read once', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, fixed);
  const s = await server(t);
  s.open(file, fixed);
  await s.next();
  for (let i = 0; i < 20; i++) s.change(file, `${fixed}  - db -> nobody${i}\n`);
  assert.match(errors(await s.next())[0][2], /nobody19/);
  await pause(1000);
  assert.deepEqual(s.published, []);
});

test('an address that is not a local file is said to be unchecked, without a crash', async t => {
  const s = await server(t);
  for (const uri of ['file://host/x.tenet.yaml', 'file:///tmp/%ZZ.tenet.yaml']) {
    s.openUri(uri, 'nodes: {}\n');
    const got = await s.next();
    assert.equal(got.uri, uri);
    assert.match(messages(got)[0], /^design not checked/);
  }
});

/** Poll until the check holds, for what the server writes without saying so. */
async function until(check) {
  for (const end = Date.now() + 10000; !check();) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise(done => setTimeout(done, 20));
  }
}
const contents = file => existsSync(file) && statSync(file).isFile() ? readFileSync(file, 'utf8') : '';

test('--preview draws what is being typed, and leaves the committed files to save', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  const read = () => contents(join(dir, 'a.preview.svg'));
  writeFileSync(file, missing);
  const s = await server(t, {}, ['--preview']);

  s.open(file, missing);
  await until(() => read().includes('Design not checked'));
  s.change(file, missing.replace('api:', 'gateway:').replace('api ->', 'gateway ->'));
  await until(() => read().includes('gateway'));
  assert.ok(!existsSync(join(dir, 'a.svg')) && !existsSync(join(dir, 'a.architecture.json')));
  s.change(file, 'nodes: [');
  await until(() => read().includes('tenet-banner'));
  assert.ok(read().includes('gateway'));
});

test('--preview shows the checked diagram after a save, until the text changes', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  const read = () => contents(join(dir, 'a.preview.svg'));
  writeFileSync(file, missing);
  const s = await server(t, {}, ['--preview']);

  s.open(file, missing);
  s.save(file);
  await until(() => read().includes('SEC-DATA-01 missing'));
  assert.ok(!read().includes('Design not checked'));
  await new Promise(done => setTimeout(done, 600));   // past the typing pause
  assert.ok(!read().includes('Design not checked'));
  s.change(file, fixed);
  await until(() => read().includes('Design not checked'));
  s.close(file);
  assert.ok(read());
});

test('--preview shows the error of a design broken at open, and survives an unwritable preview', async t => {
  const dir = project(), broken = join(dir, 'a.tenet.yaml'), blocked = join(dir, 'b.tenet.yaml');
  writeFileSync(broken, 'nodes: [');
  writeFileSync(blocked, missing);
  mkdirSync(join(dir, 'b.preview.svg'));
  const s = await server(t, {}, ['--preview']);

  s.open(broken, 'nodes: [');
  await until(() => contents(join(dir, 'a.preview.svg')).includes('tenet-banner'));
  s.open(blocked, missing);
  await until(() => s.published.some(p => p.uri.endsWith('b.tenet.yaml') && errors(p).some(e => e[2].startsWith('SEC-DATA-01'))));
});

test('--preview keeps the last preview under the banner when a broken design is saved', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  const read = () => contents(join(dir, 'a.preview.svg'));
  writeFileSync(file, missing);
  const s = await server(t, {}, ['--preview']);

  s.open(file, missing);
  await until(() => read().includes('Design not checked'));
  s.change(file, missing.replace('api:', 'gateway:').replace('api ->', 'gateway ->'));
  await until(() => read().includes('gateway'));
  writeFileSync(file, 'nodes: [');
  s.change(file, 'nodes: [');
  s.save(file);
  await until(() => contents(join(dir, 'a.svg')).includes('tenet-banner'));
  await new Promise(done => setTimeout(done, 600));
  assert.ok(read().includes('tenet-banner') && read().includes('gateway'));
});

test('a broken save is still underlined when the diagram beside it cannot be read', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  writeFileSync(file, 'nodes: [');
  mkdirSync(join(dir, 'a.svg'));
  const s = await server(t);

  s.open(file, 'nodes: [');
  await s.next();
  s.save(file);
  await until(() => s.published.some(p => p.diagnostics.some(d => d.message.startsWith('a file beside the design could not be written'))));
});

const CAN_SHOW = {window: {showDocument: {support: true}}};
const actions = (s, file) => s.client.sendRequest('textDocument/codeAction', {textDocument: {uri: s.uri(file)},
  range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}}, context: {diagnostics: []}});

test('a design offers to open its preview, and asks the editor to show the file', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml'), preview = join(dir, 'a.preview.svg');
  writeFileSync(file, missing);
  const s = await server(t, {}, ['--preview'], CAN_SHOW);
  const shown = [];
  s.client.onRequest('window/showDocument', p => { shown.push(p); return {success: true}; });

  s.open(file, missing);
  await until(() => contents(preview));
  const [action, ...rest] = await actions(s, file);
  assert.equal(rest.length, 0);
  assert.equal(action.title, 'Open preview');
  await s.client.sendRequest('workspace/executeCommand', action.command);
  assert.deepEqual(shown.map(p => [p.uri, p.takeFocus]), [[s.uri(preview), true]]);
});

test('no preview action without --preview, without editor support, or for another file', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml'), other = join(dir, 'b.yaml');
  writeFileSync(file, missing);
  writeFileSync(join(dir, 'a.preview.svg'), '<svg/>');
  writeFileSync(join(dir, 'b.preview.svg'), '<svg/>');
  for (const [args, capabilities, target] of [[[], CAN_SHOW, file], [['--preview'], {}, file], [['--preview'], CAN_SHOW, other]]) {
    const s = await server(t, {}, args, capabilities);
    s.open(target, missing);
    assert.deepEqual(await actions(s, target) ?? [], [], `${args} ${JSON.stringify(capabilities)} ${target}`);
  }
});

test('completion offers the design\'s library and part ids, and the schema only when asked', async t => {
  const dir = project(), file = join(dir, 'a.tenet.yaml');
  const text = `${missing}controls: [\n`;
  writeFileSync(file, missing);
  for (const [options, expected] of [[{completion: true}, true], [undefined, false]]) {
    const s = await server(t, {}, [], {}, options);
    s.open(file, text);
    const ask = async (line, character) => (await s.client.sendRequest('textDocument/completion',
      {textDocument: {uri: s.uri(file)}, position: {line, character}})).map(i => i.label);
    assert.equal((await ask(8, 11)).includes('SEC-DATA-01'), expected);
    s.change(file, `${missing}  - \n`);
    assert.ok((await ask(8, 4)).includes('db'));
    const hovered = await s.client.sendRequest('textDocument/hover',
      {textDocument: {uri: s.uri(file)}, position: {line: 2, character: 1}});
    assert.equal(Boolean(hovered), expected);
  }
});
