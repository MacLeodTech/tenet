import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {readPipelines} from '../src/pipelines/read.mjs';

/** A repository holding the given files. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-pipe-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), {recursive: true});
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const WF = '.github/workflows';
const jobsOf = result => Object.fromEntries(result.pipelines.flatMap(p => p.jobs).map(j => [j.id, j]));
const why = result => result.unread.map(u => [u.file, u.ref, u.why]);

test('a workflow: needs, environment, conditions, steps and line numbers', () => {
  const found = readPipelines(repo({[`${WF}/ci.yml`]: `name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
        if: github.ref == 'main'
      - run: npm run lint
        continue-on-error: true
  scan:
    needs: test
    continue-on-error: \${{ matrix.soft }}
    steps:
      - uses: aquasecurity/trivy-action@v0
        if: always()
        with: {scan-type: fs}
  deploy:
    needs: [test, scan]
    if: always()
    environment: {name: production}
    steps: [{run: ./deploy.sh}]
  staging:
    needs: [test]
    if: always() && github.ref == 'main'
    environment: staging
    steps: []
`}));
  assert.equal(found.pipelines.length, 1);
  const [p] = found.pipelines;
  assert.deepEqual([p.file, p.system, p.name], [`${WF}/ci.yml`, 'github', 'CI']);
  const {test: t, scan, deploy, staging} = jobsOf(found);
  assert.deepEqual([t.needs, t.line, t.environment, t.condition, t.always, t.mayFail, t.manual, t.unread],
    [[], 4, null, false, false, false, false, false]);
  assert.deepEqual(t.steps.map(s => [s.line, s.uses, s.run, s.condition, s.mayFail]), [
    [7, 'actions/checkout@v4', null, false, false],
    [8, null, 'npm test', true, false],
    [10, null, 'npm run lint', false, true],
  ]);
  assert.deepEqual([scan.needs, scan.mayFail, scan.steps[0].condition, scan.steps[0].inputs],
    [['test'], true, false, {'scan-type': 'fs'}]);
  assert.deepEqual([deploy.needs, deploy.environment, deploy.always, deploy.condition], [['test', 'scan'], 'production', true, false]);
  assert.deepEqual([staging.environment, staging.always, staging.condition], ['staging', true, true]);
  assert.deepEqual(found.unread, []);
});

test('Forgejo and Gitea folders are read the same way', () => {
  const text = 'jobs: {a: {steps: []}}';
  const found = readPipelines(repo({'.forgejo/workflows/a.yml': text, '.gitea/workflows/b.yaml': text}));
  assert.deepEqual(found.pipelines.map(p => [p.file, p.system]),
    [['.forgejo/workflows/a.yml', 'forgejo'], ['.gitea/workflows/b.yaml', 'forgejo']]);
});

test('a local reusable workflow is read as part of its caller', () => {
  const found = readPipelines(repo({
    [`${WF}/ci.yml`]: `on: push
jobs:
  build: {steps: []}
  checks:
    needs: build
    if: github.ref == 'main'
    uses: ./.github/workflows/scan.yml
  deploy:
    needs: checks
    steps: []
`,
    [`${WF}/scan.yml`]: `on:
  workflow_call:
jobs:
  one: {steps: [{run: gitleaks detect}]}
  two: {needs: one, steps: []}
`}));
  assert.deepEqual(found.pipelines.map(p => p.file), [`${WF}/ci.yml`]);
  const jobs = jobsOf(found);
  assert.deepEqual(Object.keys(jobs), ['build', 'checks/one', 'checks/two', 'deploy']);
  assert.deepEqual(jobs['checks/one'].needs, ['build']);
  assert.deepEqual(jobs['checks/two'].needs, ['checks/one', 'build']);
  assert.deepEqual(jobs.deploy.needs, ['checks/one', 'checks/two']);
  assert.equal(jobs['checks/one'].condition, true);
  assert.deepEqual([jobs['checks/one'].file, jobs['checks/one'].line, jobs['checks/one'].steps[0].file],
    [`${WF}/scan.yml`, 4, `${WF}/scan.yml`]);
});

test('a callable workflow nothing calls is listed on its own, and so is a ring of them', () => {
  const call = to => `on: workflow_call\njobs: {j: {uses: ./.github/workflows/${to}}}`;
  const alone = readPipelines(repo({[`${WF}/a.yml`]: 'on: [workflow_call]\njobs: {j: {steps: []}}'}));
  assert.deepEqual(alone.pipelines.map(p => p.file), [`${WF}/a.yml`]);
  const ring = readPipelines(repo({[`${WF}/a.yml`]: call('b.yml'), [`${WF}/b.yml`]: call('a.yml')}));
  assert.ok(ring.pipelines.length >= 1);
  assert.match(JSON.stringify(ring.unread), /itself/);
});

test('what is in another repository, or in a local action, is not read and says so', () => {
  const found = readPipelines(repo({[`${WF}/ci.yml`]: `jobs:
  shared:
    uses: acme/flows/.github/workflows/build.yml@v1
  local:
    steps:
      - uses: ./.github/actions/setup
`}));
  const jobs = jobsOf(found);
  assert.equal(jobs.shared.unread, true);
  assert.equal(jobs.local.unread, true);
  assert.deepEqual(why(found), [
    [`${WF}/ci.yml`, 'acme/flows/.github/workflows/build.yml@v1', 'in another repository'],
    [`${WF}/ci.yml`, './.github/actions/setup', 'a local action, whose steps are not read'],
  ]);
  assert.deepEqual(found.unread.map(u => u.line), [3, 6]);
});

test('hostile or broken files are listed, never a crash', () => {
  const bomb = `a: &a [x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\njobs: *c\n`;
  const outside = repo({'x.yml': 'jobs: {j: {steps: []}}'});
  const dir = repo({
    [`${WF}/broken.yml`]: 'jobs: [unclosed',
    [`${WF}/bomb.yml`]: bomb,
    [`${WF}/big.yml`]: `# ${'x'.repeat(1024 * 1024)}\njobs: {}`,
    [`${WF}/odd.yml`]: 'jobs: {a: 3, b: {steps: nope, needs: {x: 1}}, c: {steps: [1, null]}}',
    [`${WF}/up.yml`]: 'jobs: {j: {uses: ./../x.yml}}',
    [`${WF}/me.yml`]: 'jobs: {j: {uses: ./.github/workflows/me.yml}}',
    [`${WF}/url.yml`]: 'jobs: {j: {uses: "https://user:hunter2@example.com/w.yml?token=abc"}}',
    [`${WF}/scalar.yml`]: 'just text',
  });
  symlinkSync(join(outside, 'x.yml'), join(dir, WF, 'link.yml'));
  const found = readPipelines(dir);
  const reasons = Object.fromEntries(found.unread.map(u => [u.file.replace(`${WF}/`, ''), u.why]));
  assert.match(reasons['broken.yml'], /not valid YAML/);
  assert.match(reasons['bomb.yml'], /not valid YAML/);
  assert.match(reasons['big.yml'], /over 1 MB/);
  assert.match(reasons['link.yml'], /outside the repository/);
  assert.match(reasons['up.yml'], /outside the repository/);
  assert.match(reasons['me.yml'], /itself/);
  assert.doesNotMatch(JSON.stringify(found), /hunter2|token=abc/);
});

test('reusable workflows that multiply are cut off', () => {
  const files = {};
  for (let i = 0; i < 9; i++)
    files[`${WF}/w${i}.yml`] = `on: ${i ? 'workflow_call' : 'push'}\njobs:\n` +
      Array.from({length: 10}, (_, j) => `  j${j}: {uses: ./.github/workflows/w${i + 1}.yml}`).join('\n');
  files[`${WF}/w9.yml`] = 'on: workflow_call\njobs: {end: {steps: []}}';
  const found = readPipelines(repo(files));
  assert.ok(found.pipelines.every(p => p.jobs.length <= 500));
  assert.match(JSON.stringify(found.unread), /more than 500 jobs/);
});

test('a workflow folder that links outside the repository is not listed', () => {
  const outside = repo({'secret.yml': 'jobs: {j: {steps: []}}'});
  const dir = repo({'.github/keep': ''});
  symlinkSync(outside, join(dir, WF));
  const found = readPipelines(dir);
  assert.deepEqual(found.pipelines, []);
  assert.match(found.unread[0].why, /outside the repository/);
  assert.doesNotMatch(JSON.stringify(found), /secret/);
});
