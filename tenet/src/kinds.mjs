/** What kind of part a node is: it decides the shape, the icon and the word of its box, and nothing else. */

const kind = (word, shape, edge, fill) => ({word, shape, edge, fill});
/** The values of `icon:`. The schema lists the same ones. */
export const KINDS = {
  person: kind('Person', 'pill', '#2A62A3', '#EAF2FB'),
  webapp: kind('Web app', 'window', '#086A8A', '#E6F5FA'),
  service: kind('Service', 'box', '#A64B0B', '#FDF1E7'),
  function: kind('Function', 'box', '#8A5A00', '#FDF6E3'),
  database: kind('Database', 'cylinder', '#7D3C98', '#F5ECF9'),
  cache: kind('Cache', 'cylinder', '#A32A5E', '#FCECF3'),
  storage: kind('File storage', 'folder', '#5B4BB0', '#EFEDFA'),
  queue: kind('Queue', 'pipe', '#80570A', '#FBF4E2'),
  gateway: kind('Gateway', 'hexagon', '#0A6B58', '#E5F6F2'),
  secrets: kind('Secrets', 'box', '#A02F3D', '#FBEBED'),
  logs: kind('Logs', 'page', '#46606C', '#EDF1F3'),
  cluster: kind('Cluster', 'hexagon', '#3557A8', '#EAEFFA'),
  directory: kind('Directory', 'box', '#2F6B3A', '#EAF5EC'),
  data: kind('Data', 'page', '#5F5A2E', '#F6F5E6'),
  network: kind('Network', 'hexagon', '#2D6470', '#E8F3F5'),
  router: kind('Router', 'hexagon', '#1F5F8B', '#E8F2F9'),
  switch: kind('Switch', 'hexagon', '#4A5A8C', '#EDF0F8'),
  firewall: kind('Firewall', 'hexagon', '#B03A1E', '#FDEEEA'),
  identity: kind('Identity', 'box', '#1E6E5E', '#E9F6F3'),
  registry: kind('Registry', 'folder', '#2C5C8A', '#EAF1F8'),
  dns: kind('DNS', 'hexagon', '#6B4C9A', '#F1ECF8'),
  vpn: kind('VPN', 'hexagon', '#3D6B35', '#ECF4EA'),
  job: kind('Job', 'box', '#7A4E2D', '#F7EFE9'),
  system: kind('System', 'box', '#4B5563', '#F3F4F6'),
};

const TYPES = new Map(Object.entries({actor: 'person', webclient: 'webapp', service: 'service', database: 'database',
  ldap: 'directory', 'data-asset': 'data', network: 'network', system: 'system', ecosystem: 'system'}));

const RESOURCES = new Map(Object.entries({
  webapp: 'azurerm_static_web_app azurerm_static_site aws_amplify_app',
  service: `azurerm_linux_web_app azurerm_windows_web_app azurerm_app_service azurerm_logic_app_standard azurerm_container_app
    azurerm_container_group azurerm_linux_virtual_machine azurerm_windows_virtual_machine google_compute_instance
    google_cloud_run_service google_cloud_run_v2_service google_app_engine_standard_app_version aws_instance aws_ecs_service
    aws_apprunner_service`,
  function: `azurerm_linux_function_app azurerm_windows_function_app azurerm_function_app azurerm_function_app_flex_consumption
    google_cloudfunctions_function google_cloudfunctions2_function aws_lambda_function`,
  database: `azurerm_postgresql_flexible_server azurerm_mysql_flexible_server azurerm_mssql_server azurerm_mssql_database
    azurerm_mssql_managed_instance azurerm_cosmosdb_account azurerm_cosmosdb_postgresql_cluster azurerm_mongo_cluster
    azurerm_search_service azurerm_kusto_cluster azurerm_synapse_workspace google_sql_database_instance google_alloydb_instance
    google_spanner_database google_bigquery_dataset google_bigtable_instance google_firestore_database aws_db_instance
    aws_rds_cluster aws_docdb_cluster aws_neptune_cluster aws_redshift_cluster aws_redshiftserverless_workgroup
    aws_lightsail_database aws_timestreaminfluxdb_db_instance aws_dynamodb_table aws_opensearch_domain`,
  cache: `azurerm_redis_cache azurerm_managed_redis google_redis_instance google_redis_cluster google_memcache_instance
    google_memorystore_instance aws_elasticache_cluster aws_elasticache_replication_group aws_memorydb_cluster`,
  storage: 'azurerm_storage_account azurerm_storage_container google_storage_bucket aws_s3_bucket aws_efs_file_system',
  queue: `azurerm_servicebus_namespace azurerm_servicebus_queue azurerm_servicebus_topic azurerm_eventhub_namespace azurerm_eventhub
    google_pubsub_topic aws_sqs_queue aws_sns_topic aws_kinesis_stream aws_msk_cluster aws_mq_broker`,
  gateway: `azurerm_lb azurerm_application_gateway azurerm_api_management azurerm_cdn_frontdoor_profile
    google_compute_forwarding_rule google_compute_global_forwarding_rule google_api_gateway_gateway aws_lb aws_alb
    aws_api_gateway_rest_api aws_apigatewayv2_api aws_cloudfront_distribution`,
  secrets: `azurerm_key_vault google_secret_manager_secret google_kms_key_ring google_kms_crypto_key
    aws_secretsmanager_secret aws_kms_key`,
  logs: 'azurerm_log_analytics_workspace azurerm_application_insights google_logging_project_bucket_config aws_cloudwatch_log_group',
  cluster: 'azurerm_kubernetes_cluster google_container_cluster aws_eks_cluster aws_ecs_cluster',
  network: 'azurerm_virtual_network azurerm_subnet google_compute_network google_compute_subnetwork aws_vpc aws_subnet',
  router: 'azurerm_virtual_hub google_compute_router aws_ec2_transit_gateway',
  switch: 'vsphere_distributed_virtual_switch vsphere_host_virtual_switch',
  firewall: `azurerm_firewall azurerm_web_application_firewall_policy google_compute_firewall google_compute_security_policy
    aws_networkfirewall_firewall aws_wafv2_web_acl`,
  identity: 'aws_cognito_user_pool azuread_application google_identity_platform_config',
  registry: 'azurerm_container_registry google_artifact_registry_repository aws_ecr_repository',
  dns: 'azurerm_dns_zone azurerm_private_dns_zone google_dns_managed_zone aws_route53_zone',
  vpn: `azurerm_virtual_network_gateway azurerm_vpn_gateway azurerm_express_route_circuit google_compute_vpn_gateway
    google_compute_ha_vpn_gateway aws_vpn_gateway aws_vpn_connection aws_dx_connection`,
  job: 'azurerm_container_app_job google_cloud_run_v2_job google_cloud_scheduler_job aws_batch_job_definition aws_scheduler_schedule',
}).flatMap(([name, types]) => types.split(/\s+/).map(type => [type, name])));

const runtimeOf = node => [node.metadata ?? []].flat().find(m => m?.runtime && typeof m.runtime === 'object')?.runtime ?? {};

/** The resource type in an address such as `module.db["a.b"].aws_db_instance.this[0]`. */
const resourceType = address => typeof address === 'string'
  ? address.replace(/\[("(\\.|[^"\\])*"|[^\]]*)\]/g, '').split('.').at(-2) : undefined;

/** `kind` is null for a type that is not one of ours; the word is then that type. */
export function kindOf(node) {
  const runtime = runtimeOf(node), type = node['node-type'];
  const found = Object.hasOwn(KINDS, node.icon ?? '') ? node.icon
    : [runtime['terraform-address']].flat().map(a => RESOURCES.get(resourceType(a))).find(Boolean) ?? TYPES.get(type) ?? null;
  const external = runtime.external === true;
  const word = found ? KINDS[found].word : String(type);
  return {kind: found, word: !external ? word : found === 'system' ? 'Outside system' : `${word}, outside`, external};
}
