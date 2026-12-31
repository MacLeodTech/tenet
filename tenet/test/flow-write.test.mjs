import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {watch} from '../src/watch.mjs';

const TENET = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const NODES = `nodes:
  a: {type: service, name: Alpha}
  b: {type: service, name: Beta}
connects:
  - a -> b: HTTPS
`;
const journeys = (...ids) => `${NODES}flows:\n${ids.map(id => `  ${id}:\n    steps:\n      - a -> b: Says ${id}\n`).join('')}`;

function folder(text = journeys('order')) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-write-'));
  const file = join(dir, 'd.tenet.yaml');
  writeFileSync(file, text);
  const run = command => spawnSync(process.execPath, [TENET, command, file, '--repo', dir], {encoding: 'utf8'});
  const at = name => join(dir, name);
  const read = name => readFileSync(at(name), 'utf8');
  const made = () => readdirSync(dir).filter(name => /\.flows?[.-]/.test(name)).sort();
  return {dir, file, run, at, read, made};
}

for (const command of ['render', 'check'])
  test(`${command} writes a picture of each journey and the list`, () => {
    const {run, read, made} = folder(journeys('order', 'refund'));
    const done = run(command);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.deepEqual(made(), ['d.flow.order.svg', 'd.flow.refund.svg', 'd.flows.md']);
    assert.match(read('d.flow.order.svg'), />Alpha</);
    assert.match(read('d.flows.md'), /Says refund/);
  });

test('a journey or its style taken out removes what tenet wrote for it', () => {
  const {file, run, made} = folder(journeys('order', 'refund'));
  run('render');
  writeFileSync(file, journeys('order'));
  run('render');
  assert.deepEqual(made(), ['d.flow.order.svg', 'd.flows.md']);
  writeFileSync(file, NODES);
  run('render');
  assert.deepEqual(made(), []);
});

test('a CALM list of flows without flow-style is not drawn', () => {
  const calm = `${NODES}flows:\n  - {unique-id: order, name: Order, description: x, transitions: []}\n`;
  const {run, made} = folder(calm);
  run('render');
  assert.deepEqual(made(), []);
});

test('a CALM list with ids unfit for files, and broken entries, stays beside the design', () => {
  const flows = ['../out', 'a/b', 'A/B', 'x'.repeat(400)].map(id => `  - {unique-id: '${id}', name: N, description: x, transitions: []}\n`).join('');
  const {run, made} = folder(`${NODES}flow-style: context\nflows:\n${flows}  - 7\n  - {transitions: [{relationship-unique-id: nothing}]}\n`);
  const done = run('render');
  assert.doesNotMatch(done.stderr, /TypeError|ENOENT|ENAMETOOLONG/, done.stderr);
  const files = made();
  assert.equal(files.length, 6, files.join());
  assert.equal(new Set(files.map(name => name.toLowerCase())).size, 6);
  assert.ok(files.every(name => name.length < 100), files.join());
});

test('a file tenet did not write is left alone, and the other files are still written', () => {
  const {run, at, read} = folder(journeys('order', 'refund'));
  writeFileSync(at('d.flow.order.svg'), '<svg>mine</svg>');
  writeFileSync(at('d.flows.md'), 'mine');
  const done = run('render');
  assert.equal(done.status, 2);
  assert.match(done.stderr, /was not written by tenet/);
  assert.equal(read('d.flow.order.svg'), '<svg>mine</svg>');
  assert.equal(read('d.flows.md'), 'mine');
  assert.match(read('d.flow.refund.svg'), />Alpha</);
});

test('a failed run says so on the old pictures and list', () => {
  const {file, run, read} = folder();
  run('render');
  writeFileSync(file, 'nodes: [');
  run('render');
  assert.match(read('d.flow.order.svg'), /tenet-banner/);
  assert.match(read('d.flow.order.svg'), />Alpha</);
  assert.match(read('d.flows.md'), /Out of date/);
  assert.doesNotMatch(read('d.flows.md'), /Says order/);
});

test('watch writes them, and marks them when the design breaks', async t => {
  const {file, read, at} = folder();
  const watcher = watch(file, {}, {onDone: () => {}});
  t.after(() => watcher.close());
  const until = async (name, pattern) => {
    for (const end = Date.now() + 15000; Date.now() < end; await sleep(50)) if (existsSync(at(name)) && pattern.test(read(name))) return;
    assert.fail(`timed out on ${name}`);
  };
  await until('d.flow.order.svg', />Alpha</);
  await until('d.flows.md', /Says order/);
  writeFileSync(file, 'nodes: [');
  await until('d.flow.order.svg', /tenet-banner/);
  await until('d.flows.md', /Out of date/);
});

test('each style asked for has its own picture, and one dropped is removed', () => {
  const {file, run, made} = folder(`flow-style: [context, steps]\n${journeys('order')}`);
  run('render');
  assert.deepEqual(made(), ['d.flow-steps.order.svg', 'd.flow.order.svg', 'd.flows.md']);
  writeFileSync(file, `flow-style: steps\n${journeys('order')}`);
  run('render');
  assert.deepEqual(made(), ['d.flow-steps.order.svg', 'd.flows.md']);
});

test('the zones style has its own picture too', () => {
  const zoned = `flow-style: [context, steps, zones]\nenvironments:\n  prod: {}\nzones:\n  app: {}\nnodes:\n  a: {type: service, zone: app, environment: prod}\n  b: {type: service, zone: app, environment: prod}\nconnects:\n  - a -> b: HTTPS\nflows:\n  go:\n    steps:\n      - a -> b: Goes\n`;
  const {file, run, made} = folder(zoned);
  run('render');
  assert.deepEqual(made(), ['d.flow-steps.go.svg', 'd.flow-zones.go.svg', 'd.flow.go.svg', 'd.flows.md']);
  writeFileSync(file, zoned.replace('[context, steps, zones]', 'context'));
  run('render');
  assert.deepEqual(made(), ['d.flow.go.svg', 'd.flows.md']);
});
