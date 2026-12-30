// What the whole-branch review found: a "met" the pipeline does not show, and files that hang or crash reading.
import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {judge} from '../src/pipelines/judge.mjs';
import {readPipelines} from '../src/pipelines/read.mjs';
import {kindsOf} from '../src/pipelines/classify.mjs';
import {repo} from './pipelines-repo.mjs';

const rule = (pipeline, more = {}) => ({pipeline, before: 'production', level: 'error', ...more});
const answers = (files, rules = [rule('tests')]) => {
  const found = readPipelines(repo(files));
  return judge(found.pipelines, rules, found.unread).rows.map(r => r.answer);
};
const WF = '.github/workflows/ci.yml';
const gh = (jobs, rules) => answers({[WF]: `jobs:\n${jobs.replace(/^/gm, '  ')}`}, rules);
const SHIP = 'ship: {needs: t, environment: production, steps: [{run: kubectl apply -f k}]}';
const after = (step, rules) => gh(`t: {steps: [${step}]}\n${SHIP}`, rules);
const script = text => after(JSON.stringify({run: text}));
const gitlab = (job, more = '', rules) =>
  answers({'.gitlab-ci.yml': `${more}t: ${job}\nship: {stage: deploy, script: [kubectl apply -f k], environment: production}\n`}, rules);
const azure = (yaml, rules) => answers({'azure-pipelines.yml': yaml}, rules);
const no = (result, why) => assert.ok(result.length && !result.includes('met'), `${why}: ${result}`);
const yes = (result, why) => assert.deepEqual(result, ['met'], why);

test('C1: a GitLab job runs before_script and script as one script', () => {
  for (const job of ['{script: [set +e, npm test, echo done]}', '{before_script: [set +e], script: [npm test, echo done]}',
    '{script: [exit 0, npm test]}', '{script: ["if [ -f a ]; then", npm test, fi]}']) no(gitlab(job), job);
  yes(gitlab('{before_script: [npm ci], script: [npm test, echo done]}'));
});

test('C2: a GitLab rule with when: always deploys after a failure', () => {
  const text = 't: {script: [pytest]}\nship: {stage: deploy, script: [x], environment: production, rules: [{if: $A, when: always}]}';
  assert.deepEqual(answers({'.gitlab-ci.yml': text}), ['not met']);
  no(gitlab('{script: [pytest], rules: [{if: $A, allow_failure: true}]}'), 'allow_failure in a rule');
});

test('C3: a condition counts as waiting only where it is known to', () => {
  const deploy = when => gh(`t: {steps: [{run: npm test}]}\nship: {needs: t, if: ${JSON.stringify(when)}, environment: production, steps: []}`);
  for (const when of ["success() || github.event_name == 'workflow_dispatch'", 'success() || true', '!success()', '!(cancelled())',
    'cancelled() == false', 'Always()', "${{ !cancelled() }}"]) no(deploy(when), when);
  for (const when of ['success()', '${{ !failure() && !cancelled() }}', "success() && github.ref == 'x'"])
    assert.ok(!deploy(when).includes('not met'), `${when}: ${deploy(when)}`);
  assert.deepEqual(deploy("always() && needs.t.result == 'success'"), ['not verified']);
  const stage = condition => azure(`stages:
  - stage: build
    jobs: [{job: b, steps: []}]
  - stage: test
    jobs: [{job: t, steps: [{script: npm test}]}]
  - stage: ship
    dependsOn: [build, test]
    condition: ${JSON.stringify(condition)}
    jobs: [{deployment: go, environment: production, strategy: {runOnce: {deploy: {steps: []}}}}]
`);
  for (const c of ["or(succeeded(), eq(variables['force'],'true'))", 'not(succeeded())', 'or(succeeded(), failed())', "succeeded('build')"])
    no(stage(c), c);
  for (const c of ['succeeded()', "and(succeeded(), eq(variables['a'],'b'))", 'and(not(failed()), not(canceled()))',
    "in(dependencies.test.result, 'Succeeded', 'SucceededWithIssues')"]) assert.ok(!stage(c).includes('not met'), `${c}: ${stage(c)}`);
});

test('C3/I4: a called workflow that always deploys still waits for what the call waits for', () => {
  const files = {[WF]: 'jobs:\n  t: {steps: [{run: npm test}]}\n  call: {needs: t, uses: ./.github/workflows/d.yml}\n',
    '.github/workflows/d.yml': 'on: workflow_call\njobs:\n  go: {if: always(), environment: production, steps: []}\n'};
  yes(answers(files));
});

test('C4: shell that may skip or swallow the tests is never met', () => {
  for (const text of [
    '[ -f package.json ] && npm test\necho ok', '[ -z "$CI" ] && exit 0\nnpm test', 'if [ -n "$SKIP" ]; then exit 0; fi\nnpm test',
    'npm test |& tee log.txt', '{ npm test; } || true', '(\n  cd app\n  npm test\n) || true', 'set +o errexit\nnpm test\necho',
    'npm test || echo failed || exit 1', 'run_tests() {\n  npm test\n}', 'function t {\n  npm test\n}',
    'if a; then\n  if b; then x; else if c; then y; fi; fi\n  npm test\nfi', "<#\nnpm test\n#>", 'cat <<\\EOF\nnpm test\nEOF',
    'trap "exit 0" EXIT\nnpm test', '( npm test ) | tee log', 'exit\nnpm test',
  ]) no(script(text) .length ? script(text) : ['not met'], JSON.stringify(text));
  no(after('{run: "npm test || exit /b 0", shell: cmd}'), 'exit /b 0');
});

test('C4/I4: common ways of stopping on a failure are still met', () => {
  for (const text of ['npm test || { echo failed; exit 1; }', 'if ! npm test; then exit 1; fi', '(cd app && npm test)',
    'cd app && npm test', 'set -euo pipefail\nset +x\nnpm test', 'npm test || exit $?', 'if [ -z "$A" ]; then exit 1; fi\nnpm test'])
    yes(script(text), JSON.stringify(text));
});

test('C5: what runs after the deploy does not count, and every deploy is judged', () => {
  const ship = steps => gh(`ship:\n  environment: production\n  steps:\n${steps.map(s => `    - ${s}\n`).join('')}`);
  no(ship([`run: ${JSON.stringify('npm run test:unit || true\nkubectl apply -f k\nnpm run test:smoke')}`]), 'order in one script');
  no(ship(['run: npm test', 'run: kubectl apply -f a', '{run: kubectl apply -f b, if: always()}']), 'second deploy');
  yes(ship(['run: "npm test\\nkubectl apply -f k"']));
});

test('C6: the team\'s command counts only where it is run', () => {
  const also = [rule('code-scan', {also: ['./scripts/sast.sh']})];
  assert.deepEqual(after('{run: chmod +x ./scripts/sast.sh}', also), ['not met']);
  assert.deepEqual(after('{run: "chmod +x ./scripts/sast.sh\\n./scripts/sast.sh || true"}', also), ['not met']);
  yes(after('{run: bash ./scripts/sast.sh --all}', also));
  yes(after('{run: ./scripts/sast.sh}', also));
  assert.deepEqual(after('{run: ./scripts/sast.sh.bak}', also), ['not met']);
});

test('C7: a yes written another way', () => {
  no(gitlab('{script: [pytest], allow_failure: yes}'), 'allow_failure: yes');
  for (const more of ['continueOnError: yes', 'continueOnError: $(soft)', 'enabled: "false"', 'enabled: no', 'enabled: ${{ parameters.r }}'])
    no(azure(`jobs:
  - job: t
    steps:
      - script: npm test
        ${more}
  - deployment: go
    dependsOn: t
    environment: production
    strategy: {runOnce: {deploy: {steps: []}}}
`), more);
});

test('C8: a test or scan that cannot fail, or only installs', () => {
  const step = over => ({uses: null, task: null, inputs: {}, run: null, pipefail: true, lastOnly: false, ...over});
  const state = s => kindsOf(step(s)).filter(k => k.kind !== 'build').map(k => k.kind + (k.mayFail ? '?' : ''));
  for (const run of ['semgrep scan --config auto', 'grype img:1', 'trufflehog git file://.', 'detect-secrets scan', 'gosec -no-fail ./...',
    'sonar-scanner', 'mvn -Dmaven.test.failure.ignore=true verify', 'mvn -fn verify']) assert.match(state({run})[0], /\?$/, run);
  for (const run of ['semgrep scan --error', 'semgrep ci', 'grype --fail-on high img', 'trufflehog git --fail x', 'detect-secrets-hook a',
    'sonar-scanner -Dsonar.qualitygate.wait=true']) assert.doesNotMatch(state({run})[0], /\?$/, run);
  for (const run of ['cargo test --no-run', 'pytest --collect-only']) assert.deepEqual(state({run}), [], run);
  for (const uses of ['snyk/actions/setup@v1', 'sonarsource/sonarqube-scan-action/install-build-wrapper@v4'])
    assert.deepEqual(state({uses}), [], uses);
  assert.deepEqual(state({uses: 'snyk/actions/node@v1', inputs: {command: 'monitor'}}), []);
  assert.deepEqual(state({uses: 'trstringer/manual-approval@v1', inputs: {'fail-on-denial': 'false'}}), ['approval?']);
  assert.deepEqual(state({task: 'ManualValidation@0', inputs: {onTimeout: 'resume'}}), ['approval?']);
});

test('I5: the ordinary ways to test are known', () => {
  const step = over => ({uses: null, task: null, inputs: {}, run: null, pipefail: true, ...over});
  const kinds = over => kindsOf(step(over)).map(k => k.kind).sort();
  for (const run of ['make test', 'make check']) assert.deepEqual(kinds({run}), ['tests'], run);
  for (const run of ['mvn package', './gradlew build']) assert.deepEqual(kinds({run}), ['build', 'tests'], run);
  assert.deepEqual(kinds({run: 'snyk test'}), ['dependency-scan']);
  assert.deepEqual(kinds({task: 'Npm@1', inputs: {command: 'custom', customCommand: 'test'}}), ['tests']);
  assert.deepEqual(kinds({task: 'Maven@4', inputs: {}}), ['build', 'tests']);
  assert.deepEqual(kinds({task: 'Gradle@3', inputs: {tasks: 'test'}}), ['tests']);
});

test('I1: an include that was not read leaves it not verified', () => {
  const text = 'include: [{project: g/ci, file: t.yml}]\nship: {stage: deploy, script: [x], environment: production}';
  assert.deepEqual(answers({'.gitlab-ci.yml': text}), ['not verified']);
});

test('I2: an expression that mentions pre-production is still held', () => {
  const env = "${{ github.ref == 'refs/heads/main' && 'production' || 'pre-prod' }}";
  assert.deepEqual(gh(`ship: {environment: ${JSON.stringify(env)}, steps: []}`), ['not met']);
});

test('I3: a scanning template made to stop the pipeline can be met', () => {
  for (const name of ['sast', 'semgrep-sast'])
    yes(gitlab('{script: [x]}', `include: [{template: Security/SAST.gitlab-ci.yml}]\n${name}: {allow_failure: false}\n`, [rule('code-scan')]), name);
});

test('I6: an Azure deploy under a conditional key is not lost', () => {
  const rows = azure(`stages:
  - stage: ship
    \${{ if eq(1, 1) }}:
      jobs: [{deployment: go, environment: production, strategy: {runOnce: {deploy: {steps: []}}}}]
  - stage: two
    jobs:
      - deployment: d
        environment: production
        strategy:
          runOnce:
            deploy:
              steps:
                - \${{ if eq(1, 1) }}:
                  - script: a
                  \${{ else }}:
                  - script: npm test
                - script: kubectl apply -f k
`);
  assert.equal(rows.length, 2, String(rows));
});

test('I7: a GitLab child pipeline is listed as not read', () => {
  const found = readPipelines(repo({'.gitlab-ci.yml': 'd: {trigger: {include: ci/deploy.yml}}'}));
  assert.match(JSON.stringify(found.unread), /child pipeline/);
});

/** Each of these once hung, overflowed or ran out of memory; in a process of its own, so a hang fails. */
test('C10: hostile files are read quickly or listed', () => {
  const extend = Array.from({length: 40}, (_, i) => `.a${i}: {extends: [.a${i + 1}, .a${i + 1}]}`).join('\n');
  const chain = Array.from({length: 3000}, (_, i) => `.a${i}: {extends: .a${i + 1}}`).join('\n');
  const stages = n => `stages:\n${'  - stage: s\n'.repeat(n)}  - stage: z\n    jobs: [{job: j, steps: []}]\n`;
  const anchored = `jobs:\n  a0: {steps: &s [${'{run: a},'.repeat(3000)}]}\n${Array.from({length: 90}, (_, i) => `  a${i + 1}: {steps: *s}`).join('\n')}`;
  const cases = [
    {'.gitlab-ci.yml': `${extend}\nj: {extends: .a0, script: [x]}`},
    {'.gitlab-ci.yml': `${chain}\nj: {extends: .a0, script: [x]}`},
    {'azure-pipelines.yml': stages(5000)},
    {'azure-pipelines.yml': stages(80000)},
    {[WF]: anchored},
    {'.gitlab-ci.yml': Array.from({length: 80000}, (_, i) => `k${i}: 1`).join('\n')},
    {[WF]: `jobs:\n  t: {steps: [{run: "${'a&&'.repeat(300000)}a"}]}`},
    {[WF]: `jobs:\n  t: {uses: ${'a'.repeat(1000000)}}`},
    {[WF]: `jobs:\n  t: {if: "${' '.repeat(100000)}x", steps: []}`},
    {'azure-pipelines.yml': `steps:\n${'  - template: t.yml\n'.repeat(400)}`, 't.yml': `steps:\n${'  - script: a\n'.repeat(60000)}`},
  ];
  const dirs = cases.map(repo);
  const code = `import {readPipelines} from ${JSON.stringify(new URL('../src/pipelines/read.mjs', import.meta.url).href)};
import {judge} from ${JSON.stringify(new URL('../src/pipelines/judge.mjs', import.meta.url).href)};
const found = readPipelines(process.argv[1]);
judge(found.pipelines, [{pipeline: 'tests', level: 'error'}], found.unread);`;
  dirs.forEach((dir, i) => {
    const done = spawnSync(process.execPath, ['--max-old-space-size=600', '--input-type=module', '-e', code, dir],
      {encoding: 'utf8', timeout: 20000});
    assert.equal(done.status, 0, `case ${i}: ${done.signal} ${done.stderr?.slice(0, 400)}`);
  });
});

test('C9: a large staged pipeline is drawn and recorded', () => {
  const jobs = (stage, n) => Array.from({length: n}, (_, i) => `${stage}${i}: {stage: ${stage}, script: [x]}`).join('\n');
  const dir = repo({'.gitlab-ci.yml': `stages: [test, deploy]\n${jobs('test', 150)}\n${jobs('deploy', 150)}`});
  const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
  const done = spawnSync(process.execPath, ['--max-old-space-size=1500', bin, 'pipeline', '--repo', dir], {encoding: 'utf8', timeout: 40000});
  assert.equal(done.status, 0, `${done.signal} ${done.stderr?.slice(0, 400)}`);
  assert.ok(readFileSync(join(dir, 'pipeline-gitlab-ci.svg'), 'utf8').includes('<polyline'));
});
