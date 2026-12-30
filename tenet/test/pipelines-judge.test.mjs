import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readPipelines} from '../src/pipelines/read.mjs';
import {DEFAULT_RULES, judge, pipelineRules} from '../src/pipelines/judge.mjs';
import {repo} from './pipelines-repo.mjs';

const WF = '.github/workflows';
const rule = (pipeline, level = 'error', more = {}) => ({pipeline, before: 'production', level, ...more});
/** Judge a GitHub workflow whose jobs are given as YAML under `jobs:`. */
function judged(jobs, rules = [rule('tests')], more = {}) {
  const found = readPipelines(repo({[`${WF}/ci.yml`]: `on: push\njobs:\n${jobs.replace(/^/gm, '  ')}`, ...more}));
  return judge(found.pipelines, rules, found.unread);
}
const answers = result => result.rows.map(r => `${r.job}:${r.kind}:${r.answer}`);
const DEPLOY = 'ship: {needs: t, environment: production, steps: [{run: kubectl apply -f k}]}';
const answer = (jobs, rules, more) => {
  const {rows} = judged(jobs, rules, more);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  return rows[0];
};

test('before the deploy, in the same job or in a job it waits for, is met', () => {
  const same = answer('ship:\n  environment: production\n  steps:\n    - run: npm test\n    - run: kubectl apply -f k');
  assert.deepEqual([same.answer, same.at, same.environment], ['met', {file: `${WF}/ci.yml`, line: 6}, 'production']);
  const deep = answer(`t: {steps: [{run: npm test}]}\nb: {needs: t, steps: []}\nship: {needs: b, environment: prod, steps: [{run: helm upgrade a b}]}`);
  assert.equal(deep.answer, 'met');
});

test('after the deploy, or nowhere, is not met', () => {
  assert.equal(answer('ship:\n  environment: prod\n  steps:\n    - run: kubectl apply -f k\n    - run: npm test').answer, 'not met');
  assert.equal(answer('ship:\n  environment: prod\n  steps:\n    - run: |\n        kubectl apply -f k\n        npm test').answer, 'not met');
  assert.equal(answer('t: {steps: [{run: npm test}]}\nship: {environment: prod, steps: []}').answer, 'not met');
});

test('a step that may fail, or a deploy that runs anyway, is not met', () => {
  for (const jobs of [
    `t: {steps: [{run: npm test || true}]}\n${DEPLOY}`,
    `t: {steps: [{run: npm test, continue-on-error: true}]}\n${DEPLOY}`,
    `t: {continue-on-error: true, steps: [{run: npm test}]}\n${DEPLOY}`,
    `t: {steps: [{run: npm test}]}\nship: {needs: t, if: always(), environment: prod, steps: []}`,
    `t: {steps: [{run: npm test}]}\nb: {needs: t, if: always(), steps: []}\nship: {needs: b, environment: prod, steps: []}`,
    'ship:\n  environment: prod\n  steps:\n    - run: npm test\n    - run: kubectl apply -f k\n      if: always()',
  ]) assert.equal(answer(jobs).answer, 'not met', jobs);
});

test('conditional or manual is not verified', () => {
  for (const jobs of [
    `t: {if: github.ref == 'x', steps: [{run: npm test}]}\n${DEPLOY}`,
    `t: {steps: [{run: npm test, if: github.ref == 'x'}]}\n${DEPLOY}`,
    `t: {steps: [{run: "if [ -f a ]; then npm test; fi"}]}\n${DEPLOY}`,
  ]) assert.equal(answer(jobs).answer, 'not verified', jobs);
  const found = readPipelines(repo({'.gitlab-ci.yml': 't: {script: [pytest], when: manual}\nship: {stage: deploy, script: [x], environment: production}'}));
  assert.equal(judge(found.pipelines, [rule('tests')]).rows[0].answer, 'not verified');
});

test('found only in a pipeline the deploy does not wait for is not verified, saying where', () => {
  const row = answer('ship: {environment: prod, steps: []}', undefined,
    {[`${WF}/other.yml`]: 'jobs: {t: {steps: [{run: npm test}]}}'});
  assert.equal(row.answer, 'not verified');
  assert.match(row.why, /\.github\/workflows\/other\.yml/);
});

test('steps that could be in a file not read are not verified', () => {
  assert.equal(answer('t: {uses: a/b/.github/workflows/c.yml@v1}\nship: {needs: t, environment: prod, steps: []}').answer, 'not verified');
  assert.equal(answer('ship: {environment: prod, steps: [{uses: ./.github/actions/x}]}').answer, 'not verified');
});

test('approval can be set on an environment, which the files do not show', () => {
  const approval = [rule('approval')];
  const row = answer('ship: {environment: prod, steps: []}', approval);
  assert.equal(row.answer, 'not verified');
  assert.match(row.why, /platform/);
  assert.equal(answer('ship: {steps: [{run: kubectl apply -f k}]}', approval).answer, 'not met');
});

test('with an environment and no deploy step we know, the order in the job is unknown', () => {
  assert.equal(answer('ship:\n  environment: prod\n  steps:\n    - run: npm test\n    - run: ./deploy.sh').answer, 'not verified');
});

test('which deploys are production', () => {
  const judgedEnv = (environment, rules) => judged(`ship: {environment: ${environment}, steps: []}`, rules).rows.length;
  for (const name of ['production', 'Prod-EU', 'eu_prd', 'live']) assert.equal(judgedEnv(name), 1, name);
  for (const name of ['staging', 'product-docs', 'non-prod', 'pre-prod', 'delivery', 'review/$X'])
    assert.equal(judgedEnv(`'${name}'`), 0, name);
  assert.equal(judgedEnv('blue', [rule('tests', 'error', {environments: ['Blue']})]), 1);
  assert.equal(judgedEnv('production', [rule('tests', 'error', {environments: ['blue']})]), 0);
  const tier = readPipelines(repo({'.gitlab-ci.yml': 'ship: {script: [x], environment: {name: eu, deployment_tier: production}}'}));
  assert.equal(judge(tier.pipelines, [rule('tests')]).rows.length, 1);
});

test('no environment, or one that is an expression, is held to production and says so', () => {
  assert.match(answer('ship: {steps: [{run: terraform apply}]}').why, /no environment is named/);
  assert.match(answer("ship: {environment: '${{ inputs.env }}', steps: []}").why, /expression/);
});

test('levels and findings', () => {
  const jobs = 'ship: {environment: prod, steps: []}';
  const at = level => judged(jobs, [rule('tests', level)]).findings;
  assert.deepEqual(at('error').map(f => [f.severity, f.source, f.control, f.element, f.unverified]),
    [['error', 'pipeline', 'PIPE-tests', `${WF}/ci.yml#ship`, undefined]]);
  assert.deepEqual(at('warn').map(f => f.severity), ['warning']);
  assert.deepEqual(at('show'), []);
  const unsure = level => judged(`t: {if: x, steps: [{run: npm test}]}\n${DEPLOY}`, [rule('tests', level)]).findings;
  assert.deepEqual(unsure('error').map(f => [f.severity, f.unverified]), [['warning', true]]);
  assert.deepEqual(unsure('warn').map(f => [f.severity, f.unverified]), [['warning', undefined]]);
  assert.deepEqual(unsure('show'), []);
});

test('two rules of one kind are answered once, at the stricter level, with both lists', () => {
  const result = judged('ship:\n  environment: prod\n  steps:\n    - run: ./t.sh\n    - run: kubectl apply -f k',
    [rule('tests', 'warn', {also: ['./t.sh']}), rule('tests', 'error')]);
  assert.deepEqual(answers(result), ['ship:tests:met']);
  assert.equal(result.rows[0].level, 'error');
});

test('when nothing can be judged, it says so', () => {
  const rules = [rule('tests'), rule('sbom', 'warn')];
  assert.deepEqual(judge([], rules).findings.map(f => [f.control, f.severity, f.unverified]), [['PIPE-tests', 'warning', true]]);
  const none = judged('t: {steps: [{run: npm test}]}', rules).findings;
  // An error rule that was never applied is not verified; a warning rule has nothing to add to that.
  assert.deepEqual(none.map(f => [f.control, f.element, f.severity, f.unverified]), [['PIPE-tests', null, 'warning', true]]);
  assert.match(none[0].message, /no deploy/);
  const warned = judged('t: {steps: [{run: npm test}]}', [rule('tests', 'warn'), rule('sbom', 'warn')]).findings;
  assert.deepEqual(warned.map(f => [f.severity, f.unverified]), [['warning', undefined]]);
  assert.deepEqual(judged('t: {steps: [{run: npm test}]}', [rule('tests', 'show')]).findings, []);
  const broken = judged(`t: {steps: [{run: npm test}]}\n${DEPLOY}`, rules, {[`${WF}/bad.yml`]: 'jobs: [x'}).findings;
  assert.deepEqual(broken.filter(f => f.unverified).map(f => [f.element, f.control]), [[`${WF}/bad.yml`, 'PIPE-tests']]);
});

test('a rule whose environments match no deploy is not verified, though another rule found one', () => {
  const found = judged('ship: {environment: prod, steps: [{run: npm test}, {run: kubectl apply -f k}]}',
    [rule('tests'), rule('sbom', 'error', {environments: ['live-eu']})]);
  assert.deepEqual(found.findings.map(f => [f.control, f.element, f.unverified]), [['PIPE-sbom', null, true]]);
});

test('with no rules: tests and dependency scans, as warnings', () => {
  assert.deepEqual(DEFAULT_RULES.map(r => [r.pipeline, r.level]), [['tests', 'warn'], ['dependency-scan', 'warn']]);
});

test('rules are taken from the named sets', () => {
  const standards = {sets: new Map([['a', [rule('tests'), {control: 'x', on: {}}]], ['b', [rule('sbom')]], ['c', [rule('signing')]]])};
  assert.deepEqual(pipelineRules(standards, ['a', 'b']).map(r => [r.pipeline, r.set]), [['tests', 'a'], ['sbom', 'b']]);
});

test('publishing to GitHub Pages is a deploy to production', () => {
  const row = answer('ship:\n  environment: github-pages\n  steps:\n    - uses: actions/deploy-pages@v5');
  assert.deepEqual([row.answer, row.environment], ['not met', 'github-pages']);
});
