import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readPipelines} from '../src/pipelines/read.mjs';
import {judge} from '../src/pipelines/judge.mjs';
import {jobsOf, repo, why} from './pipelines-repo.mjs';

const rule = (pipeline, level = 'error') => ({pipeline, before: 'production', level});
const judged = (files, rules = [rule('tests')]) => {
  const found = readPipelines(repo(files));
  return judge(found.pipelines, rules, found.unread);
};
const answer = (run, environment = 'production') => judged({'.github/workflows/ci.yml':
  `on: push\njobs:\n  ship:\n    environment: ${environment}\n    steps:\n      - run: ${run}\n      - run: kubectl apply -f k\n`})
  .rows.map(r => r.answer);

test('a root Azure file that another one uses is part of that one', () => {
  const found = readPipelines(repo({
    'azure-pipelines.yml': 'stages:\n- template: azure-pipelines-deploy.yml\n',
    'azure-pipelines-deploy.yml': 'stages:\n- stage: ship\n  jobs:\n  - job: a\n    steps:\n    - script: kubectl apply -f k\n',
    'azure-pipelines-nightly.yml': 'steps:\n- script: npm test\n',
  }));
  assert.deepEqual(found.pipelines.map(p => p.file), ['azure-pipelines-nightly.yml', 'azure-pipelines.yml']);
});

test('a GitLab file with a spec header is read, and its lines are the file\'s', () => {
  const found = readPipelines(repo({'.gitlab-ci.yml': 'spec:\n  inputs:\n    stage:\n      default: test\n---\nunit:\n  script: npm test\n'}));
  assert.deepEqual(why(found), []);
  assert.deepEqual([jobsOf(found).unit.line, jobsOf(found).unit.steps[0].line], [6, 7]);
});

test('a job that only adds the URL of an environment keeps its name, through extends and includes', () => {
  const extended = readPipelines(repo({'.gitlab-ci.yml':
    '.prod:\n  environment:\n    name: production\nship:\n  extends: .prod\n  environment:\n    url: https://a.example\n  script: x\n'}));
  assert.equal(jobsOf(extended).ship.environment, 'production');
  const included = readPipelines(repo({
    '.gitlab-ci.yml': 'include: base.yml\nship:\n  environment:\n    url: https://a.example\n  script: x\n',
    'base.yml': 'ship:\n  environment:\n    name: production\n'}));
  assert.equal(jobsOf(included).ship.environment, 'production');
});

test('a test told to pass when there is nothing to run is not met', () => {
  assert.deepEqual(answer('npm test'), ['met']);
  for (const run of ['npm run test --if-present', 'npm test -- --passWithNoTests', 'npx jest --passWithNoTests',
    'npx vitest run --passWithNoTests=true'])
    assert.deepEqual(answer(run), ['not verified'], run);
  assert.deepEqual(answer('npx jest --passWithNoTests=false'), ['met']);
});

test('production written with a number or in capitals inside a word is production', () => {
  for (const name of ['prod1', 'ProdEU', 'prodEast', 'prd02', 'live2'])
    assert.equal(answer('npm test', name).length, 1, name);
  for (const name of ['products', 'PreProd', 'nonProd1', 'delivery', 'staging2'])
    assert.equal(answer('npm test', name).length, 0, name);
});

test('the warning that no deploy was found is not filed under one of the rules', () => {
  const found = judged({'.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    steps:\n      - run: npm test\n'},
    [rule('tests', 'warn'), rule('dependency-scan', 'warn')]);
  assert.deepEqual(found.findings.map(f => f.control), ['PIPE-deploy']);
});
