import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {jobsOf, repo, why} from './pipelines-repo.mjs';
import {readPipelines} from '../src/pipelines/read.mjs';

const read = (text, more = {}) => readPipelines(repo({'azure-pipelines.yml': text, ...more}));

test('steps alone are one job; scripts and tasks', () => {
  const found = read(`trigger: [main]
steps:
  - script: npm test
  - bash: npm audit
    continueOnError: true
  - pwsh: echo hi
    condition: eq(1, 1)
  - task: PowerShell@2
    inputs: {targetType: inline, script: dotnet test}
  - script: never
    enabled: false
`);
  const [p] = found.pipelines;
  assert.deepEqual([p.file, p.system, p.name, p.jobs.length], ['azure-pipelines.yml', 'azure', 'azure-pipelines.yml', 1]);
  assert.deepEqual(p.jobs[0].steps.map(s => [s.line, s.run, s.task, s.condition, s.mayFail, s.lastOnly, s.pipefail]), [
    [3, 'npm test', null, false, false, true, false],
    [4, 'npm audit', null, false, true, true, false],
    [6, 'echo hi', null, true, false, true, false],
    [8, 'dotnet test', 'PowerShell@2', false, false, true, false],
  ]);
  assert.deepEqual(p.jobs[0].steps[3].inputs, {targetType: 'inline', script: 'dotnet test'});
});

test('stages wait for the one before, jobs in a stage do not wait for each other', () => {
  const jobs = jobsOf(read(`stages:
  - stage: build
    jobs:
      - job: compile
        steps: []
      - job: lint
        continueOnError: true
        steps: []
      - job: test
        dependsOn: compile
        steps: []
  - stage: docs
    dependsOn: []
    jobs: [{job: site, steps: []}]
  - stage: release
    dependsOn: build
    condition: succeededOrFailed()
    jobs:
      - job: publish
        steps: []
  - stage: after
    condition: eq(variables['Build.SourceBranch'], 'refs/heads/main')
    jobs: [{job: j, condition: succeeded(), steps: []}]
`));
  assert.deepEqual(Object.keys(jobs), ['build.compile', 'build.lint', 'build.test', 'docs.site', 'release.publish', 'after.j']);
  assert.deepEqual(jobs['build.compile'].needs, []);
  assert.deepEqual(jobs['build.test'].needs, ['build.compile']);
  assert.deepEqual(jobs['docs.site'].needs, []);
  assert.deepEqual(jobs['release.publish'].needs, ['build.compile', 'build.lint', 'build.test']);
  assert.deepEqual([jobs['release.publish'].always, jobs['release.publish'].condition], [true, false]);
  assert.deepEqual(jobs['after.j'].needs, ['release.publish']);
  assert.deepEqual([jobs['after.j'].always, jobs['after.j'].condition], [true, true]);
  assert.equal(jobs['build.lint'].mayFail, true);
});

test('a deployment job takes its steps from its strategy and has its environment', () => {
  for (const strategy of ['runOnce', 'rolling', 'canary']) {
    const jobs = jobsOf(read(`jobs:
  - deployment: ship
    environment: {name: prod}
    strategy:
      ${strategy}:
        preDeploy: {steps: [{script: npm test}]}
        deploy: {steps: [{task: AzureWebApp@1}]}
        on: {failure: {steps: [{script: rollback}]}}
  - deployment: other
    environment: staging.web
    strategy: {runOnce: {deploy: {steps: []}}}
`));
    assert.deepEqual([jobs.ship.environment, jobs.ship.deploys, jobs.other.environment], ['prod', true, 'staging.web'], strategy);
    assert.deepEqual(jobs.ship.steps.map(s => [s.run ?? s.task, s.condition]),
      [['npm test', false], ['AzureWebApp@1', false], ['rollback', true]], strategy);
  }
});

test('local templates and extends are followed; other repositories are not', () => {
  const found = read(`extends:
  template: ci/main.yml
`, {
    'ci/main.yml': `parameters: [{name: extra, type: stepList}]
stages:
  - template: /stages/test.yml
  - stage: ship
    jobs:
      - template: jobs.yml@self
      - job: tail
        steps:
          - \${{ parameters.extra }}
          - template: missing.yml
          - template: x.yml@shared
`,
    'stages/test.yml': 'stages: [{stage: test, jobs: [{job: unit, steps: [{template: ../ci/steps.yml}]}]}]',
    'ci/steps.yml': 'steps: [{script: pytest}]',
    'ci/jobs.yml': 'jobs: [{job: pack, steps: []}]',
  });
  assert.equal(found.pipelines.length, 1);
  const jobs = jobsOf(found);
  assert.deepEqual(Object.keys(jobs), ['test.unit', 'ship.pack', 'ship.tail']);
  assert.deepEqual(jobs['test.unit'].steps.map(s => [s.file, s.line, s.run]), [['ci/steps.yml', 1, 'pytest']]);
  assert.deepEqual(jobs['ship.pack'].needs, ['test.unit']);
  assert.equal(jobs['ship.tail'].unread, true);
  assert.deepEqual(why(found), [
    ['ci/main.yml', '${{ parameters.extra }}', 'filled in from a parameter'],
    ['ci/main.yml', 'missing.yml', 'no such file'],
    ['ci/main.yml', 'x.yml@shared', 'in another repository'],
  ]);
});

test('what is under ${{ if }} is conditional', () => {
  const jobs = jobsOf(read(`jobs:
  - \${{ if eq(parameters.a, true) }}:
    - job: maybe
      steps: [{script: a}]
  - job: main
    steps:
      - \${{ if eq(1, 1) }}:
        - script: b
      - \${{ else }}:
        - script: c
      - script: d
`));
  assert.equal(jobs.maybe.condition, true);
  assert.deepEqual(jobs.main.steps.map(s => [s.run, s.condition]), [['b', true], ['c', true], ['d', false]]);
});

test('a stage that cannot be read keeps its place, so what waits for it knows', () => {
  const jobs = jobsOf(read(`stages:
  - template: t.yml@shared
  - stage: ship
    jobs: [{job: go, steps: []}]
  - stage: named
    dependsOn: nowhere
    jobs: [{job: j, steps: []}]
`));
  const [placeholder] = Object.values(jobs);
  assert.equal(placeholder.unread, true);
  assert.deepEqual(jobs['ship.go'].needs, [placeholder.id]);
  assert.equal(jobs['named.j'].unread, true);
});

test('templates that include themselves or multiply end, and a used template is not its own pipeline', () => {
  const ten = name => `steps:\n${`  - template: ${name}\n`.repeat(10)}`;
  const found = read('steps: [{template: .azure-pipelines/me.yml}, {template: .azure-pipelines/t0.yml}]', {
    ...Object.fromEntries(Array.from({length: 8}, (_, i) => [`.azure-pipelines/t${i}.yml`, ten(`t${i + 1}.yml`)])),
    '.azure-pipelines/t8.yml': 'steps: [{script: x}]',
    '.azure-pipelines/me.yml': 'steps: [{template: me.yml}]',
  });
  assert.deepEqual(found.pipelines.map(p => p.file), ['azure-pipelines.yml']);
  assert.match(JSON.stringify(found.unread), /itself/);
  assert.match(JSON.stringify(found.unread), /too many templates/);
});

test('a variables file is not a pipeline', () => {
  const found = read('steps: []', {'.azure-pipelines/vars.yml': 'variables: {a: 1}'});
  assert.deepEqual(found.pipelines.map(p => p.file), ['azure-pipelines.yml']);
});
