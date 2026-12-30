import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {repo} from './pipelines-repo.mjs';

const at = rel => fileURLToPath(new URL(rel, import.meta.url));
const tenet = (...args) => spawnSync(process.execPath, [at('../bin/tenet.mjs'), ...args], {encoding: 'utf8'});
const WF = '.github/workflows';
const CI = `name: CI
on: push
jobs:
  test:
    steps: [{run: "npm test # TOKEN=hunter2"}]
  deploy:
    needs: test
    environment: production
    steps: [{run: kubectl apply -f secret-hunter3}]
`;
const BAD = `jobs:
  deploy:
    environment: prod
    steps: [{run: kubectl apply -f k}]
`;

/** A repository with workflows and, with rules, a design whose standards require them. */
function project(files = {[`${WF}/ci.yml`]: CI}, rules, design = '') {
  const dir = repo(files);
  if (rules) {
    cpSync(at('../../controls'), join(dir, 'std/controls'), {recursive: true});
    writeFileSync(join(dir, 'std/standards.yaml'), `library: controls\nsets:\n  mine:\n${rules.map(r => `    - ${r}\n`).join('')}`);
  }
  writeFileSync(join(dir, 'design.tenet.yaml'),
    `${rules ? 'standards: {source: ./std, sets: [mine]}\n' : ''}nodes: {a: {type: service}}\n${design}`);
  return dir;
}
const rule = (kind, level = 'error') => `{pipeline: ${kind}, before: production, level: ${level}}`;
const run = (dir, ...more) => tenet('pipeline', join(dir, 'design.tenet.yaml'), '--repo', dir, ...more);
const read = (dir, name) => readFileSync(join(dir, name), 'utf8');
const pictures = dir => readdirSync(dir).filter(n => n.endsWith('.svg')).sort();

test('it writes a record and a picture for each pipeline', () => {
  const dir = project({[`${WF}/ci.yml`]: CI, '.gitlab-ci.yml': 'unit: {script: [pytest]}'}, [rule('tests'), rule('sbom', 'warn')]);
  const done = run(dir);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.deepEqual(pictures(dir), ['design.pipeline-github-workflows-ci.svg', 'design.pipeline-gitlab-ci.svg']);
  const record = read(dir, 'design.pipeline.md');
  assert.match(record, /\| deploy \| production \| tests \| error \| met \| \.github\/workflows\/ci\.yml:5 \|/);
  assert.match(record, /\| sbom \| warn \| not met \|/);
  assert.match(done.stdout, /sbom before production is not met/);
  const svg = read(dir, 'design.pipeline-github-workflows-ci.svg');
  for (const part of ['data-node-id=".github/workflows/ci.yml#test"', 'data-node-id=".github/workflows/ci.yml#deploy"',
    '>deploy<', '<polyline', '<!--tenet-pipeline design -->'])
    assert.ok(svg.includes(part), part);
  assert.match(svg, />production[^<]*<\/text>/);
  assert.match(svg, />[^<]*tests[^<]*<\/text>/);
  assert.ok(!svg.includes('class="tenet-fail"'));
  assert.doesNotMatch(record + svg + done.stdout, /hunter/);
  const again = run(dir);
  assert.equal(read(dir, 'design.pipeline.md'), record);
  assert.equal(read(dir, 'design.pipeline-github-workflows-ci.svg'), svg);
  assert.equal(again.status, 0);
});

test('with no design: the defaults, and pipeline.md in the repository', () => {
  const dir = project();
  const done = tenet('pipeline', '--repo', dir);
  assert.equal(done.status, 0, done.stderr);
  assert.match(read(dir, 'pipeline.md'), /defaults/);
  assert.match(read(dir, 'pipeline.md'), /dependency-scan \| warn \| not met/);
  assert.ok(existsSync(join(dir, 'pipeline-github-workflows-ci.svg')));
});

test('exit codes', () => {
  assert.equal(run(project({[`${WF}/ci.yml`]: BAD}, [rule('tests')])).status, 1);
  const unsure = project({[`${WF}/ci.yml`]: BAD}, [rule('approval')]);
  assert.equal(run(unsure).status, 0);
  const strict = run(unsure, '--strict');
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /--strict: 1 not verified/);
  const none = run(project({}, [rule('tests')]));
  assert.equal(none.status, 2);
  assert.match(none.stderr + none.stdout, /no pipeline/);
  assert.equal(tenet('pipeline', 'absent.yaml').status, 2);
  assert.equal(tenet('pipeline', '--repo', '/no/such/place').status, 2);
});

test('--strict fails when no deploy to production is found, unless a design waiver says why', () => {
  const dir = project({[`${WF}/ci.yml`]: CI.split('\n  deploy:')[0]}, [rule('tests')]);
  assert.equal(run(dir).status, 0);
  const strict = run(dir, '--strict');
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  assert.match(strict.stdout, /no deploy to production was found/);
  assert.equal(check(dir, '--strict').status, 1);
  writeFileSync(join(dir, 'design.tenet.yaml'), `${read(dir, 'design.tenet.yaml')}waivers:
  - {control: PIPE-tests, scope: design, reason: a library, approved-by: sec, expires: 2099-01-01}
`);
  assert.equal(run(dir, '--strict').status, 0);
  assert.equal(check(dir, '--strict').status, 0);
});

test('a waiver in the design turns the error into a warning, and a design waiver is left alone', () => {
  const dir = project({[`${WF}/ci.yml`]: BAD}, [rule('tests')], `waivers:
  - {control: PIPE-tests, element: "${WF}/ci.yml#deploy", reason: "tested | elsewhere", approved-by: sec, expires: 2099-01-01}
  - {control: SEC-TLS-01, element: a, reason: r, approved-by: sec, expires: 2099-01-01}
`);
  const done = run(dir);
  assert.equal(done.status, 0, done.stdout);
  assert.doesNotMatch(done.stdout, /SEC-TLS-01/);
  assert.match(read(dir, 'design.pipeline.md'), /waived by sec until 2099-01-01: tested \\\| elsewhere/);
});

test('a failing deploy is outlined, unread files are listed, and cells are escaped', () => {
  const dir = project({[`${WF}/ci.yml`]: BAD.replace('deploy:', 'deploy:\n    needs: far'),
    [`${WF}/a|b.yml`]: 'jobs: {far: {uses: "o/r/x.yml@<main>"}}'}, [rule('tests')]);
  run(dir);
  assert.ok(read(dir, 'design.pipeline-github-workflows-ci.svg').includes('class="tenet-fail"'));
  const record = read(dir, 'design.pipeline.md');
  assert.match(record, /## Files not read/);
  assert.match(record, /a\\\|b\.yml \| 1 \| o\/r\/x\.yml@\\<main\\> \| in another repository/);
});

test('two pipelines with a job of the same name stay apart', () => {
  const dir = project({[`${WF}/a.yml`]: BAD, [`${WF}/b.yml`]: BAD}, [rule('tests')]);
  const done = run(dir);
  assert.match(done.stdout, /a\.yml#deploy[\s\S]*b\.yml#deploy/);
  assert.ok(read(dir, 'design.pipeline-github-workflows-a.svg').includes(`data-node-id="${WF}/a.yml#deploy"`));
  assert.ok(!read(dir, 'design.pipeline-github-workflows-a.svg').includes('b.yml#'));
});

test('only what tenet wrote is removed or overwritten', () => {
  const dir = project({[`${WF}/a.yml`]: CI, [`${WF}/b.yml`]: CI});
  run(dir);
  writeFileSync(join(dir, 'design.pipeline-mine.svg'), '<svg/>');
  rmSync(join(dir, WF, 'b.yml'));
  run(dir);
  assert.deepEqual(pictures(dir), ['design.pipeline-github-workflows-a.svg', 'design.pipeline-mine.svg']);
  writeFileSync(join(dir, 'pipeline.md'), 'my own notes');
  const done = tenet('pipeline', '--repo', dir);
  assert.equal(done.status, 2);
  assert.match(done.stderr, /did not write/);
  assert.equal(read(dir, 'pipeline.md'), 'my own notes');
});

test('when the run fails, what was written before says it is out of date', () => {
  const dir = project(undefined, [rule('tests')]);
  run(dir);
  writeFileSync(join(dir, 'std/standards.yaml'), 'nonsense: 1\n');
  assert.equal(run(dir).status, 2);
  assert.match(read(dir, 'design.pipeline.md'), /Out of date/);
  assert.match(read(dir, 'design.pipeline-github-workflows-ci.svg'), /tenet-banner/);
});

function check(dir, ...more) {
  return tenet('check', join(dir, 'design.tenet.yaml'), '--repo', dir, ...more);
}
test('check runs the pipeline rules of the standards, and waivers apply', () => {
  const dir = project({[`${WF}/ci.yml`]: BAD}, [rule('tests')]);
  const failed = check(dir);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /PIPE-tests {2}tests before production is not met/);
  writeFileSync(join(dir, 'design.tenet.yaml'), `${read(dir, 'design.tenet.yaml')}waivers:
  - {control: PIPE-tests, element: "${WF}/ci.yml#deploy", reason: r, approved-by: sec, expires: 2099-01-01}
`);
  const waived = check(dir);
  assert.equal(waived.status, 0, waived.stdout);
  assert.match(waived.stdout, /waived by sec/);
  const drawn = tenet('render', join(dir, 'design.tenet.yaml'));
  assert.equal(drawn.status, 0, drawn.stdout);
  assert.doesNotMatch(drawn.stdout, /PIPE-/);
});

test('check without pipeline rules says nothing about pipelines', () => {
  const dir = project({[`${WF}/ci.yml`]: BAD}, ['{control: SEC-LOG-01, on: {node-type: database}}']);
  const done = check(dir);
  assert.doesNotMatch(done.stdout + done.stderr, /PIPE|pipeline/);
});

test('check --strict fails for a pipeline rule it could not verify', () => {
  const dir = project({[`${WF}/ci.yml`]: BAD}, [rule('approval')]);
  assert.equal(check(dir).status, 0);
  assert.equal(check(dir, '--strict').status, 1);
});
