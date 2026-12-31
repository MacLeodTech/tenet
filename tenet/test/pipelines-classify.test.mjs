import {test} from 'node:test';
import assert from 'node:assert/strict';
import {KINDS, kindsOf} from '../src/pipelines/classify.mjs';

const step = over => ({uses: null, task: null, inputs: {}, run: null, condition: false, mayFail: false,
  pipefail: false, lastOnly: false, ...over});
const found = (over, also) => kindsOf(step(over), also).map(k => k.kind + (k.mayFail ? '?' : '') + (k.condition ? '~' : ''));
const run = (text, over = {}) => found({run: text, ...over});

test('the kinds are the eleven of the design', () => assert.deepEqual(KINDS, ['build', 'tests', 'code-scan',
  'dependency-scan', 'secret-scan', 'container-scan', 'infrastructure-scan', 'sbom', 'signing', 'approval', 'deploy']));

const ACTIONS = {
  build: ['docker/build-push-action'],
  'code-scan': ['github/codeql-action/analyze', 'SonarSource/sonarqube-scan-action', 'returntocorp/semgrep-action', 'gitlab:Security/SAST', 'gitlab:Jobs/SAST'],
  'dependency-scan': ['actions/dependency-review-action', 'snyk/actions/node', 'gitlab:Security/Dependency-Scanning'],
  'secret-scan': ['gitleaks/gitleaks-action', 'trufflesecurity/trufflehog', 'gitlab:Security/Secret-Detection'],
  'container-scan': ['anchore/scan-action', 'gitlab:Security/Container-Scanning'],
  'infrastructure-scan': ['bridgecrewio/checkov-action', 'gitlab:Security/SAST-IaC'],
  sbom: ['anchore/sbom-action'],
  signing: ['actions/attest-build-provenance'],
  approval: ['trstringer/manual-approval'],
  deploy: ['azure/webapps-deploy', 'Azure/k8s-deploy', 'aws-actions/amazon-ecs-deploy-task-definition', 'google-github-actions/deploy-cloudrun'],
};
test('actions and templates', () => {
  for (const [kind, names] of Object.entries(ACTIONS))
    for (const name of names) assert.deepEqual(found({uses: `${name}@v1`}), [/sonarqube-scan/.test(name) ? `${kind}?` : kind], name);
  assert.deepEqual(found({uses: 'actions/checkout@v4'}), []);
});

test('Azure tasks', () => {
  for (const [task, inputs, kinds] of [
    ['Docker@2', {command: 'build'}, ['build']], ['Docker@2', {}, ['build', 'deploy']], ['Docker@2', {command: 'login'}, []],
    ['VSTest@2', {}, ['tests']], ['DotNetCoreCLI@2', {command: 'test'}, ['tests']], ['DotNetCoreCLI@2', {command: 'publish'}, ['build']],
    ['DotNetCoreCLI@2', {command: 'restore'}, []],
    ['SonarQubeAnalyze@5', {}, ['code-scan?']], ['AdvancedSecurity-Codeql-Analyze@1', {}, ['code-scan']],
    ['SnykSecurityScan@1', {}, ['dependency-scan']], ['AdvancedSecurity-Dependency-Scanning@1', {}, ['dependency-scan']],
    ['ManualValidation@0', {}, ['approval']],
    ['AzureWebApp@1', {}, ['deploy']], ['AzureRmWebAppDeployment@4', {}, ['deploy']], ['KubernetesManifest@1', {}, ['deploy']],
    ['KubernetesManifest@1', {action: 'bake'}, []], ['HelmDeploy@0', {command: 'upgrade'}, ['deploy']], ['HelmDeploy@0', {command: 'lint'}, []],
  ]) assert.deepEqual(found({task, inputs}), kinds, `${task} ${JSON.stringify(inputs)}`);
});

const COMMANDS = {
  build: ['npm run build', 'yarn build', 'pnpm build:prod', 'mvn -B package', './mvnw clean install', './gradlew build', 'go build ./...',
    'cargo build --release', 'dotnet publish -c Release', 'docker build -t x .', 'docker buildx build .', 'make build'],
  tests: ['npm test', 'npm --prefix tenet test', 'pnpm run test:unit', 'pytest -q', 'python3 -m pytest', 'python -I -m unittest discover',
    'go test ./...', 'cargo test', './mvnw verify', 'gradle check', 'dotnet test', 'jest', 'npx vitest run', './node_modules/.bin/jest',
    'bundle exec rspec', 'phpunit', 'node --test tests/a.mjs', 'CI=1 sudo pytest', 'poetry run pytest', 'uv run pytest'],
  'code-scan': ['semgrep ci', 'bandit -r .', 'gosec ./...', 'sonar-scanner -Dsonar.qualitygate.wait=true'],
  'dependency-scan': ['npm audit', 'yarn audit', 'pnpm audit --prod', 'pip-audit', 'govulncheck ./...', 'cargo audit', 'osv-scanner -r .',
    'trivy fs --exit-code 1 .'],
  'secret-scan': ['gitleaks detect', 'trufflehog filesystem --fail .', 'detect-secrets-hook a.txt'],
  'container-scan': ['trivy image --exit-code 1 app:1', 'grype --fail-on high app:1'],
  'infrastructure-scan': ['checkov -d .', 'tfsec .', 'trivy config --exit-code 1 .', 'terrascan scan', 'kics scan -p .'],
  sbom: ['syft . -o json', 'cyclonedx-py requirements', 'npx @cyclonedx/cyclonedx-npm'],
  signing: ['cosign sign img@sha256:1'],
  deploy: ['kubectl apply -f k8s', 'kubectl -n prod apply -f x', 'helm upgrade --install a b', 'helm install a b', 'terraform apply -auto-approve',
    'tofu -chdir=infra apply', 'az webapp deploy', 'az functionapp deployment source config-zip', 'az containerapp update -n a',
    'aws --region x ecs update-service', 'aws lambda update-function-code', 'gcloud run deploy app', 'gcloud app deploy', 'serverless deploy'],
};
test('commands', () => {
  for (const [kind, commands] of Object.entries(COMMANDS))
    // Maven's package and Gradle's build run the tests as well.
    for (const command of commands)
      assert.deepEqual(run(command), /^(mvn -B package|\.\/mvnw clean install|\.\/gradlew build)$/.test(command) ? [kind, 'tests'] : [kind], command);
});

test('what only mentions a step is not one', () => {
  for (const text of ['# npm test', 'true # && npm test', 'echo "npm test && pytest"', "printf 'gitleaks detect'", 'cat pytest.ini',
    'pip install pytest', 'terraform plan', 'kubectl apply --dry-run=client -f x', 'helm upgrade --dry-run a b', 'gitleaks --version',
    'mvn package -DskipTests', 'ls test', 'cat <<EOF\nnpm test\nEOF', 'git commit -m "run pytest"'])
    assert.ok(!run(text).some(k => /tests|deploy|secret/.test(k)), `${text}: ${run(text)}`);
  assert.deepEqual(run('gradle build -x test'), ['build']);
});

test('lines, chains and continuations', () => {
  // If `npm ci` fails the script goes on, without the build.
  assert.deepEqual(run('npm ci && npm run build; npm test'), ['build~', 'tests']);
  assert.deepEqual(run('npm run build && npm ci\nnpm test'), ['build?', 'tests']);
  assert.deepEqual(run('trivy image \\\n  --exit-code 1 \\\n  app'), ['container-scan']);
  assert.deepEqual(run('npm ci\nnpm test'), ['tests']);
});

test('a failure that does not stop the script', () => {
  for (const text of ['npm test || true', 'npm test || echo failed', 'set +e\nnpm test', 'npm test | tee log', '! pytest', 'pytest &',
    'if pytest; then echo ok; fi', 'pytest && echo ok\necho done'])
    assert.deepEqual(run(text), ['tests?'], text);
  for (const text of ['npm test || exit 1', 'set -o pipefail\nnpm test | tee log', 'set -euo pipefail\nnpm test | tee log',
    'set +e\nls\nset -e\nnpm test', 'npm test 2>&1', 'npm ci && npm test'])
    assert.deepEqual(run(text), ['tests'], text);
  assert.deepEqual(run('npm test | tee log', {pipefail: true}), ['tests']);
  assert.deepEqual(run('npm test\necho done', {lastOnly: true}), ['tests?']);
  assert.deepEqual(run('set -e\nnpm test\necho done', {lastOnly: true}), ['tests']);
  assert.deepEqual(run('cd app\nnpm test && echo ok', {lastOnly: true}), ['tests']);
  assert.deepEqual(run('npm test', {mayFail: true}), ['tests?']);
});

test('a command that may not run is conditional', () => {
  assert.deepEqual(run('if [ -f x ]; then\n  pytest\nfi\nnpm run build'), ['tests~', 'build']);
  assert.deepEqual(run('test -f x || npm test'), ['tests~']);
  assert.deepEqual(run('pytest || true\npytest'), ['tests']);
});

test('a scan told not to fail does not stop the pipeline', () => {
  for (const command of ['trivy image app', 'trivy fs --exit-code 0 .', 'checkov -d . --soft-fail', 'bandit -r . --exit-zero'])
    assert.match(run(command)[0], /\?$/, command);
  assert.deepEqual(found({uses: 'aquasecurity/trivy-action@v0'}), ['container-scan?']);
  assert.deepEqual(found({uses: 'aquasecurity/trivy-action@v0', inputs: {'exit-code': '1'}}), ['container-scan']);
  assert.deepEqual(found({uses: 'aquasecurity/trivy-action@v0', inputs: {'scan-type': 'fs', 'exit-code': 1}}), ['dependency-scan']);
  assert.deepEqual(found({uses: 'aquasecurity/trivy-action@v0', inputs: {'scan-type': 'config', 'exit-code': 1}}), ['infrastructure-scan']);
  assert.deepEqual(found({uses: 'anchore/scan-action@v4', inputs: {'fail-build': false}}), ['container-scan?']);
  assert.deepEqual(found({uses: 'bridgecrewio/checkov-action@v1', inputs: {soft_fail: 'true'}}), ['infrastructure-scan?']);
  assert.deepEqual(found({uses: 'actions/dependency-review-action@v4', inputs: {'warn-only': true}}), ['dependency-scan?']);
});

test('the team\'s own commands count where the rule says', () => {
  const also = {'code-scan': ['./scripts/sast.sh'], approval: ['acme/approve']};
  assert.deepEqual(found({run: './scripts/sast.sh --all'}, also), ['code-scan']);
  assert.deepEqual(found({uses: 'acme/approve@v1'}, also), ['approval']);
  assert.deepEqual(found({run: 'echo ./scripts/sast.sh\n# ./scripts/sast.sh'}, also), []);
  assert.deepEqual(found({run: './scripts/sast.sh || true'}, also), ['code-scan?']);
});

test('commands and actions that publish what is live are deploys', () => {
  for (const text of ['dnscontrol push', 'dnscontrol --diff2 push --creds creds.json', 'mkdocs gh-deploy --force'])
    assert.deepEqual(run(text), ['deploy'], text);
  for (const text of ['dnscontrol preview', 'mkdocs build', 'mkdocs serve']) assert.deepEqual(run(text), [], text);
  assert.deepEqual(found({uses: 'actions/deploy-pages@v5'}), ['deploy']);
  assert.deepEqual(found({uses: 'actions/upload-pages-artifact@v4'}), []);
});

test('a tool run through go or docker is read as the tool', () => {
  for (const [text, kinds] of [
    ['go run golang.org/x/vuln/cmd/govulncheck@v1.11.0 ./...', ['dependency-scan']],
    ['go run -mod=mod golang.org/x/vuln/cmd/govulncheck@latest ./...', ['dependency-scan']],
    ['docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.28.0 detect --source /repo', ['secret-scan']],
    ['docker run --rm -e A=b --workdir=/x aquasec/trivy@sha256:abc fs --exit-code 1 .', ['dependency-scan']],
    ['docker run --rm aquasec/trivy:0.60 image app', ['container-scan?']],   // reports and passes
    ['docker run --rm returntocorp/semgrep semgrep ci', ['code-scan']],
    ['docker run --rm ghcr.io/gitleaks/gitleaks:v8 version --help', []],
    ['docker run --name gitleaks alpine true', []],
    ['docker run --rm node:24 npm test', []],
    ['go run ./cmd/deploy', []],
    ['go run example.com/x/kubectl@v1 apply -f k', []],
  ]) assert.deepEqual(run(text), kinds, text);
});
