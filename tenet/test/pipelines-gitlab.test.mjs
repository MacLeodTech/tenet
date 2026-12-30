import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {jobsOf, repo, why} from './pipelines-repo.mjs';
import {readPipelines} from '../src/pipelines/read.mjs';

const read = (text, more = {}) => readPipelines(repo({'.gitlab-ci.yml': text, ...more}));

test('jobs wait for earlier stages unless they say what they need', () => {
  const found = read(`variables: {A: b}
workflow: {rules: []}
.hidden: {script: [x]}
compile: {stage: build, script: [make]}
unit: {script: pytest}
lint: {stage: test, needs: [], script: [ruff]}
ship:
  stage: deploy
  script: [./ship.sh]
pkg:
  stage: deploy
  needs: [{job: compile}]
  script: [x]
first: {stage: .pre, script: [x]}
last: {stage: .post, script: [x]}
`);
  const [p] = found.pipelines;
  assert.deepEqual([p.file, p.system], ['.gitlab-ci.yml', 'gitlab']);
  const jobs = jobsOf(found);
  assert.deepEqual(Object.keys(jobs), ['compile', 'unit', 'lint', 'ship', 'pkg', 'first', 'last']);
  assert.deepEqual(jobs.compile.needs, ['first']);
  assert.deepEqual(jobs.unit.needs, ['compile', 'first']);
  assert.deepEqual(jobs.lint.needs, []);
  assert.deepEqual(jobs.ship.needs, ['compile', 'unit', 'lint', 'first']);
  assert.deepEqual(jobs.pkg.needs, ['compile']);
  assert.equal(jobs.last.needs.length, 6);
  assert.deepEqual([jobs.unit.line, jobs.unit.steps[0].line, jobs.unit.steps[0].run], [5, 5, 'pytest']);
  assert.deepEqual([jobs.unit.steps[0].pipefail, jobs.unit.steps[0].lastOnly], [true, false]);
});

test('extends and default are merged; before, script and after are steps', () => {
  const jobs = jobsOf(read(`default: {before_script: [setup]}
.base:
  stage: test
  allow_failure: true
  script:
    - npm test
  after_script: [tidy]
.more: {extends: .base, when: manual}
a: {extends: .more}
b: {extends: [.base], allow_failure: false, before_script: [], rules: [{if: $X}], when: always}
c: {script: [x], only: [main]}
d: {script: [x], except: [tags], allow_failure: {exit_codes: [3]}, when: on_failure}
`));
  assert.deepEqual(jobs.a.steps.map(s => [s.run, s.at.map(a => a.line), s.mayFail]),
    [['setup\nnpm test', [1, 6], false], ['tidy', [7], true]]);
  assert.deepEqual([jobs.a.mayFail, jobs.a.manual, jobs.a.condition, jobs.a.always], [true, true, false, false]);
  assert.deepEqual(jobs.b.steps.map(s => s.run), ['npm test', 'tidy']);
  assert.deepEqual([jobs.b.mayFail, jobs.b.condition, jobs.b.always], [false, true, true]);
  assert.equal(jobs.c.condition, true);
  assert.deepEqual([jobs.d.mayFail, jobs.d.condition, jobs.d.always], [true, true, true]);
});

test('environment and deployment tier', () => {
  const jobs = jobsOf(read(`a: {script: [x], environment: production}
b: {script: [x], environment: {name: eu, deployment_tier: production}}
c: {script: [x], environment: {name: production, action: stop}}
`));
  assert.deepEqual([jobs.a.environment, jobs.a.tier], ['production', null]);
  assert.deepEqual([jobs.b.environment, jobs.b.tier], ['eu', 'production']);
  assert.equal(jobs.c.environment, null);
});

test('local includes are merged and the file that includes wins', () => {
  const found = read(`include:
  - local: /ci/test.yml
  - ci/scan.yml
unit: {allow_failure: false}
`, {
    'ci/test.yml': 'unit:\n  script: [pytest]\n  allow_failure: true\n',
    'ci/scan.yml': 'include: {local: ci/deep.yml}\n',
    'ci/deep.yml': 'scan: {script: [gitleaks detect]}\n',
  });
  const jobs = jobsOf(found);
  assert.deepEqual(Object.keys(jobs).sort(), ['scan', 'unit']);
  assert.deepEqual([jobs.unit.mayFail, jobs.unit.file, jobs.unit.steps[0].file, jobs.unit.steps[0].line], [false, '.gitlab-ci.yml', 'ci/test.yml', 2]);
  assert.deepEqual(found.unread, []);
});

test('a conditional include makes its jobs conditional', () => {
  const jobs = jobsOf(read('include: [{local: a.yml, rules: [{if: $X}]}]', {'a.yml': 'j: {script: [x]}'}));
  assert.equal(jobs.j.condition, true);
});

test('GitLab scan templates give a job; their scans do not stop the pipeline', () => {
  const found = read(`include:
  - template: Security/SAST.gitlab-ci.yml
  - template: Jobs/Secret-Detection.gitlab-ci.yml
  - template: Jobs/Deploy.gitlab-ci.yml
ship: {stage: deploy, script: [x]}
`);
  const jobs = jobsOf(found);
  assert.deepEqual(jobs['Security/SAST'].steps.map(s => [s.uses, s.mayFail]), [['gitlab:Security/SAST', false]]);
  assert.equal(jobs['Security/SAST'].mayFail, true);
  assert.equal(jobs['Jobs/Secret-Detection'].mayFail, true);
  assert.deepEqual([jobs['Jobs/Deploy'].mayFail, jobs['Jobs/Deploy'].unread], [false, true]);
  assert.deepEqual(jobs.ship.needs, ['Security/SAST', 'Jobs/Secret-Detection', 'Jobs/Deploy']);
  assert.deepEqual(why(found), [['.gitlab-ci.yml', 'Jobs/Deploy.gitlab-ci.yml', 'a GitLab template, whose steps are not read']]);
});

test('what is elsewhere, referenced or missing is listed and marks the job', () => {
  const found = read(`include:
  - remote: https://user:pw@example.com/a.yml
  - project: group/ci
    file: b.yml
  - component: gitlab.com/x/y@1
  - local: 'ci/*.yml'
  - local: gone.yml
.s: {script: [x]}
a: {script: [!reference [.s, script]]}
b: {extends: .nowhere, script: [x]}
c: {trigger: {include: child.yml}}
d: {needs: [ghost], script: [x]}
e: {stage: nowhere, script: [x]}
`);
  const jobs = jobsOf(found);
  for (const id of ['a', 'b', 'c', 'd', 'e']) assert.equal(jobs[id].unread, true, id);
  const text = JSON.stringify(found);
  assert.doesNotMatch(text, /user:pw/);
  for (const reason of ['at a URL', 'in another repository', 'a component', 'a pattern', 'no such file']) assert.match(text, new RegExp(reason));
});

test('rings of includes and extends end', () => {
  const found = read('include: a.yml\nx: {extends: y, script: [s]}\ny: {extends: x, script: [s]}\n', {'a.yml': 'include: .gitlab-ci.yml'});
  assert.match(JSON.stringify(found.unread), /itself/);
  assert.equal(jobsOf(found).x.unread, true);
});
