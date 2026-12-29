import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {KINDS, kindOf} from '../src/kinds.mjs';

const part = (type, more = {}) => ({'unique-id': 'x', 'node-type': type, name: 'x', ...more});
const at = (address, type = 'service') => kindOf(part(type, {metadata: [{runtime: {'terraform-address': address}}]})).kind;

test('a kind from the type', () => {
  for (const [type, kind, word] of [['actor', 'person', 'Person'], ['webclient', 'webapp', 'Web app'],
    ['service', 'service', 'Service'], ['database', 'database', 'Database'], ['ldap', 'directory', 'Directory'],
    ['data-asset', 'data', 'Data'], ['network', 'network', 'Network'], ['system', 'system', 'System'],
    ['ecosystem', 'system', 'System']])
    assert.deepEqual(kindOf(part(type)), {kind, word, external: false}, type);
  assert.deepEqual(kindOf(part('mainframe')), {kind: null, word: 'mainframe', external: false});
  assert.equal(kindOf(part('toString')).kind, null);
});

test('a kind from the Terraform resource', () => {
  for (const [type, kind] of Object.entries({
    azurerm_static_web_app: 'webapp', azurerm_linux_web_app: 'service', google_cloud_run_v2_service: 'service',
    aws_ecs_service: 'service', aws_instance: 'service', azurerm_linux_function_app: 'function',
    google_cloudfunctions2_function: 'function', aws_lambda_function: 'function', azurerm_mssql_server: 'database',
    google_bigquery_dataset: 'database', aws_dynamodb_table: 'database', azurerm_redis_cache: 'cache',
    google_memcache_instance: 'cache', aws_memorydb_cluster: 'cache', azurerm_storage_account: 'storage',
    google_storage_bucket: 'storage', aws_s3_bucket: 'storage', azurerm_servicebus_namespace: 'queue',
    google_pubsub_topic: 'queue', aws_sqs_queue: 'queue', aws_kinesis_stream: 'queue', azurerm_application_gateway: 'gateway',
    google_compute_forwarding_rule: 'gateway', aws_lb: 'gateway', azurerm_key_vault: 'secrets',
    google_secret_manager_secret: 'secrets', aws_kms_key: 'secrets', azurerm_log_analytics_workspace: 'logs',
    aws_cloudwatch_log_group: 'logs', azurerm_kubernetes_cluster: 'cluster', google_container_cluster: 'cluster',
    aws_eks_cluster: 'cluster', azurerm_virtual_network: 'network', google_compute_network: 'network', aws_vpc: 'network',
    azurerm_virtual_hub: 'router', google_compute_router: 'router', aws_ec2_transit_gateway: 'router',
    vsphere_distributed_virtual_switch: 'switch', azurerm_firewall: 'firewall', google_compute_security_policy: 'firewall',
    aws_wafv2_web_acl: 'firewall', aws_cognito_user_pool: 'identity', azuread_application: 'identity',
    azurerm_container_registry: 'registry', google_artifact_registry_repository: 'registry', aws_ecr_repository: 'registry',
    azurerm_private_dns_zone: 'dns', google_dns_managed_zone: 'dns', aws_route53_zone: 'dns',
    azurerm_virtual_network_gateway: 'vpn', google_compute_ha_vpn_gateway: 'vpn', aws_vpn_connection: 'vpn',
    azurerm_container_app_job: 'job', google_cloud_scheduler_job: 'job', aws_batch_job_definition: 'job'})) assert.equal(at(`${type}.main`), kind, type);
});

test('every resource type tenet compares or discovers has a kind', () => {
  const python = name => readFileSync(new URL(`../../tools/${name}`, import.meta.url), 'utf8');
  const types = (source, name) => [...new RegExp(`^${name} = \\(([\\s\\S]*?)\\)$`, 'm').exec(source)[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
  const discover = python('discover_deploy.py');
  const all = [...types(python('drift.py'), 'TF_TYPES'), ...types(discover, 'EXTRA_SERVICES'), ...types(discover, 'EXTRA_STORES')];
  assert.ok(all.length > 60, `${all.length}`);
  for (const type of all) assert.notEqual(at(`${type}.x`, 'mainframe'), null, type);
});

test('icon beats Terraform beats type', () => {
  const metadata = [{runtime: {'terraform-address': 'azurerm_redis_cache.c'}}];
  assert.equal(kindOf(part('database', {metadata})).kind, 'cache');
  assert.equal(kindOf(part('database', {metadata, icon: 'queue'})).kind, 'queue');
  assert.equal(kindOf(part('database', {icon: 'no-such'})).kind, 'database');
});

test('any form of address', () => {
  assert.equal(at(['azurerm_user_assigned_identity.x', 'azurerm_key_vault.v']), 'secrets');
  assert.equal(at('module.db.aws_db_instance.this[0]'), 'database');
  assert.equal(at('module.a["x.y"].aws_s3_bucket.b["p.q]"]'), 'storage');
  for (const address of [7, null, '', 'nothing', [null, {}], {a: 1}]) assert.equal(at(address), 'service', JSON.stringify(address));
  assert.equal(kindOf(part('service', {metadata: {runtime: {'terraform-address': 'aws_sqs_queue.q'}}})).kind, 'queue');
  assert.equal(kindOf(part('service', {metadata: [null, 'x', {owner: 'me'}]})).kind, 'service');
});

test('a system that is not ours', () => {
  const metadata = [{runtime: {external: true}}];
  assert.deepEqual(kindOf(part('system', {metadata})), {kind: 'system', word: 'Outside system', external: true});
  assert.equal(kindOf(part('database', {metadata})).word, 'Database, outside');
  assert.equal(kindOf(part('mainframe', {metadata})).word, 'mainframe, outside');
});

const luminance = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

test('every kind can be read on its own colour', () => {
  assert.equal(Object.keys(KINDS).length, 24);
  for (const [kind, {word, shape, edge, fill}] of Object.entries(KINDS)) {
    assert.ok(word, kind);
    assert.ok(['pill', 'window', 'box', 'cylinder', 'pipe', 'folder', 'hexagon', 'page'].includes(shape), kind);
    assert.ok(contrast(edge, fill) >= 4.5, `${kind} ${contrast(edge, fill)}`);
    assert.ok(contrast('#1C1C1C', fill) >= 4.5, kind);
  }
});
