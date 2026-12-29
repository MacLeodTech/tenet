import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {convert} from '../src/yaml-to-calm.mjs';

const bin = fileURLToPath(new URL('../bin/tenet.mjs', import.meta.url));
const tenet = (cwd, ...args) => spawnSync(process.execPath, [bin, ...args], {cwd, encoding: 'utf8'});
const design = `nodes:
  api: {type: service}
  db: {type: database, controls: [SEC-DATA-01], runtime: {terraform-address: azurerm_postgresql_flexible_server.db}}
connects:
  - api -> db: {protocol: JDBC, controls: [SEC-TLS-01]}
`;
const compose = `services:
  api: {image: "api:1.0"}
  db: {image: "postgres:17"}
`;
const plan = publicAccess => JSON.stringify({planned_values: {root_module: {resources: [
  {address: 'azurerm_postgresql_flexible_server.db', type: 'azurerm_postgresql_flexible_server', mode: 'managed',
    values: {public_network_access_enabled: publicAccess}}]}}});

function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  for (const [name, content] of Object.entries({'x.tenet.yaml': design, ...files})) writeFileSync(join(dir, name), content);
  return {dir, svg: () => readFileSync(join(dir, 'x.compare.svg'), 'utf8'),
    run: (...args) => tenet(dir, 'compare', 'x.tenet.yaml', '--format', 'json', ...args)};
}
const findings = r => JSON.parse(r.stdout);

test('runtime becomes CALM metadata', () => {
  const library = {controls: new Map(), urlMap: {}};
  const {arch} = convert('nodes: {a: {type: service, runtime: {compose-service: web}}, ' +
    'b: {type: service, metadata: {owner: x}, runtime: {external: true}}}', library);
  assert.deepEqual(arch.nodes[0].metadata, [{runtime: {'compose-service': 'web'}}]);
  assert.deepEqual(arch.nodes[1].metadata, {owner: 'x', runtime: {external: true}});
  assert.equal(arch.nodes[0].runtime, undefined);
  assert.throws(() => convert('nodes: {a: {type: service, runtime: web}}', library), /runtime/);
});

test('public database in plan', () => {
  const p = project({'plan.json': plan(true)});
  const r = p.run('--tfshow', 'plan.json');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.severity === 'error' && f.control === 'SEC-DATA-01' && f.element === 'db'));
  assert.match(p.svg(), /class="tenet-fail" data-for="db"/);
  assert.equal(existsSync(join(p.dir, 'x.svg')), false);
});

test('a deployment that matches passes and says so', () => {
  const p = project({'plan.json': plan(false)});
  const r = p.run('--tfshow', 'plan.json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(p.svg(), /No errors against the deployment/);
  assert.match(p.svg(), /class="tenet-subtitle"[^>]*>Compared with what is deployed</);
  assert.doesNotMatch(p.svg(), /All design checks pass/);
});

test('unverified control', () => {
  const p = project({'compose.yaml': compose});
  const r = p.run('--compose', 'compose.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const notes = findings(r).filter(f => f.severity === 'info' && /not verified/.test(f.message));
  assert.deepEqual(notes.map(f => f.control).sort(), ['SEC-TLS-01']);
});

test('a database that Compose publishes fails', () => {
  const p = project({'compose.yaml': compose.replace('"postgres:17"', '"postgres:17", ports: ["5432:5432"]')});
  const r = p.run('--compose', 'compose.yaml');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.severity === 'error' && f.control === 'SEC-DATA-01' && f.element === 'db'));
});

test('service missing from design', () => {
  const p = project({'compose.yaml': `${compose}  cache: {image: "redis:8"}\n`});
  const r = p.run('--compose', 'compose.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.severity === 'warning' && /cache/.test(f.message)));
});

test('compose checks of a control are run', () => {
  const p = project({'x.tenet.yaml': 'nodes: {api: {type: service, controls: [SEC-PIN-01]}}',
    'compose.yaml': 'services: {api: {image: "api:latest"}}'});
  const r = p.run('--compose', 'compose.yaml');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.control === 'SEC-PIN-01' && f.severity === 'error'));
});

test('a waiver covers a deployment check', () => {
  const p = project({'plan.json': plan(true), 'x.tenet.yaml': `${design}waivers:
  - {control: SEC-DATA-01, element: db, reason: migration, approved-by: sec, expires: 2999-01-01}\n`});
  const r = p.run('--tfshow', 'plan.json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('compose path is relative to --repo', () => {
  const p = project({'compose.yaml': compose});
  const elsewhere = project();
  const r = tenet(elsewhere.dir, 'compare', join(p.dir, 'x.tenet.yaml'), '--repo', p.dir, '--compose', 'compose.yaml');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('empty or wrong input', () => {
  for (const [name, content] of [['compose.yaml', ''], ['compose.yaml', 'services: {}'], ['plan.json', '{}']]) {
    const p = project({[name]: content});
    const r = p.run(name === 'plan.json' ? '--tfshow' : '--compose', name);
    assert.equal(r.status, 2, `${content}: ${r.stdout}${r.stderr}`);
    assert.match(p.svg(), /tenet-banner/);
  }
  assert.equal(project().run('--compose', 'nowhere.yaml').status, 2);
});

test('secret stays out', () => {
  for (const broken of ['', '  db: {environment: [\n']) {
    const p = project({'compose.yaml': `services:
  api: {image: "api:1.0", environment: {TOKEN: s3cr3t}}
${broken}`});
    const r = p.run('--compose', 'compose.yaml');
    assert.doesNotMatch(r.stdout + r.stderr + p.svg(), /s3cr3t/);
  }
  const p = project({'compose.yaml': 'services:\n  api: {environment: {TOKEN: s3cr3t}\n',
    'x.tenet.yaml': 'nodes: {api: {type: service, controls: [SEC-PIN-01]}}'});
  const r = tenet(p.dir, 'check', 'x.tenet.yaml', '--repo', '.');
  assert.match(r.stdout, /not valid YAML/);
  assert.doesNotMatch(r.stdout + r.stderr, /s3cr3t/);
});

test('a sensitive plan value checked by a control is not printed', () => {
  const secret = JSON.parse(plan('s3cr3t'));
  secret.planned_values.root_module.resources[0].sensitive_values = {public_network_access_enabled: true};
  const p = project({'plan.json': JSON.stringify(secret)});
  const r = p.run('--tfshow', 'plan.json');
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout + p.svg(), /s3cr3t/);
});

test('neither or both inputs', () => {
  for (const args of [[], ['--compose', 'a', '--tfshow', 'b']]) {
    const r = project().run(...args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage/);
  }
});

test('the Terraform sample, planned by OpenTofu without a cloud account', () => {
  const sample = fileURLToPath(new URL('../../examples/terraform/', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  cpSync(sample, dir, {recursive: true});
  const r = tenet(dir, 'compare', 'design.tenet.yaml', '--tfshow', 'plan.json', '--format', 'json');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const bySeverity = severity => findings(r).filter(f => f.severity === severity).map(f => f.message);
  assert.deepEqual(bySeverity('error'), ["node 'db': publicly_accessible is True deployed, model says False"]);
  assert.deepEqual(bySeverity('warning'), [...[0, 1].map(i => `aws_s3_bucket.exports[${i}] is deployed but not in the architecture`),
    'TLS 1.2 or higher must be enforced [not verified: aws_db_instance.orders: encryption in transit cannot be told from the plan]']);
  assert.doesNotMatch(r.stdout + readFileSync(join(dir, 'design.compare.svg'), 'utf8'), /example-only-password/);
});

test('compare --tf-dir reaches the grant comparison and must be a folder', () => {
  const at = (address, type, expressions) => ({address, type, mode: 'managed', expressions});
  const deployed = JSON.stringify({planned_values: {root_module: {resources: [
    {address: 'aws_iam_role_policy.p', type: 'aws_iam_role_policy', mode: 'managed', values: {}}]}},
    configuration: {root_module: {resources: [at('aws_iam_role_policy.p', 'aws_iam_role_policy',
      {policy: {references: ['local.who']}})]}}});
  const p = project({'plan.json': deployed, 'main.tf': ''});
  const notes = (...args) => findings(p.run('--tfshow', 'plan.json', ...args)).map(f => f.message).join(' ');
  assert.match(notes(), /give --tf-dir/);
  assert.doesNotMatch(notes('--tf-dir', '.'), /give --tf-dir/);
  assert.equal(p.run('--tfshow', 'plan.json', '--tf-dir', 'nowhere').status, 2);
  assert.equal(p.run('--compose', 'main.tf', '--tf-dir', '.').status, 2);
});

test('compare reads Kubernetes manifests and marks an exposed part', () => {
  const manifests = `apiVersion: apps/v1
kind: Deployment
metadata: {name: api}
spec: {template: {metadata: {labels: {app: api}}, spec: {containers: [{name: c}]}}}
---
apiVersion: v1
kind: Service
metadata: {name: api}
spec: {type: LoadBalancer, selector: {app: api}}
`;
  const p = project({'k8s.yaml': manifests});
  const r = p.run('--kubernetes', 'k8s.yaml');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(findings(r).some(f => f.element === 'api' && /reachable from outside/.test(f.message)));
  assert.ok(findings(r).some(f => f.element === 'db' && /deployed by Terraform/.test(f.message)));
  assert.match(p.svg(), /class="tenet-fail" data-for="api"/);
  assert.equal(p.run('--kubernetes', 'k8s.yaml', '--compose', 'c.yaml').status, 2);
});
