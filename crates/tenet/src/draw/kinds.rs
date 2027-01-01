//! What kind of part a node is (`kinds.mjs`): it decides the shape, the icon and the word of its box.

use std::sync::LazyLock;

use fancy_regex::Regex;
use serde_json::Value;

use crate::design::js;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Shape {
    Pill,
    Window,
    Box,
    Cylinder,
    Pipe,
    Folder,
    Hexagon,
    Page,
}

#[derive(Debug, Clone, Copy)]
pub struct Style {
    pub kind: &'static str,
    pub word: &'static str,
    pub shape: Shape,
    pub edge: &'static str,
    pub fill: &'static str,
}

const fn kind(
    kind: &'static str,
    word: &'static str,
    shape: Shape,
    edge: &'static str,
    fill: &'static str,
) -> Style {
    Style {
        kind,
        word,
        shape,
        edge,
        fill,
    }
}

/// The values of `icon:`. The schema lists the same ones.
pub const KINDS: &[Style] = &[
    kind("person", "Person", Shape::Pill, "#2A62A3", "#EAF2FB"),
    kind("webapp", "Web app", Shape::Window, "#086A8A", "#E6F5FA"),
    kind("service", "Service", Shape::Box, "#A64B0B", "#FDF1E7"),
    kind("function", "Function", Shape::Box, "#8A5A00", "#FDF6E3"),
    kind(
        "database",
        "Database",
        Shape::Cylinder,
        "#7D3C98",
        "#F5ECF9",
    ),
    kind("cache", "Cache", Shape::Cylinder, "#A32A5E", "#FCECF3"),
    kind(
        "storage",
        "File storage",
        Shape::Folder,
        "#5B4BB0",
        "#EFEDFA",
    ),
    kind("queue", "Queue", Shape::Pipe, "#80570A", "#FBF4E2"),
    kind("gateway", "Gateway", Shape::Hexagon, "#0A6B58", "#E5F6F2"),
    kind("secrets", "Secrets", Shape::Box, "#A02F3D", "#FBEBED"),
    kind("logs", "Logs", Shape::Page, "#46606C", "#EDF1F3"),
    kind("cluster", "Cluster", Shape::Hexagon, "#3557A8", "#EAEFFA"),
    kind("directory", "Directory", Shape::Box, "#2F6B3A", "#EAF5EC"),
    kind("data", "Data", Shape::Page, "#5F5A2E", "#F6F5E6"),
    kind("network", "Network", Shape::Hexagon, "#2D6470", "#E8F3F5"),
    kind("router", "Router", Shape::Hexagon, "#1F5F8B", "#E8F2F9"),
    kind("switch", "Switch", Shape::Hexagon, "#4A5A8C", "#EDF0F8"),
    kind("firewall", "Firewall", Shape::Hexagon, "#B03A1E", "#FDEEEA"),
    kind("identity", "Identity", Shape::Box, "#1E6E5E", "#E9F6F3"),
    kind("registry", "Registry", Shape::Folder, "#2C5C8A", "#EAF1F8"),
    kind("dns", "DNS", Shape::Hexagon, "#6B4C9A", "#F1ECF8"),
    kind("vpn", "VPN", Shape::Hexagon, "#3D6B35", "#ECF4EA"),
    kind("job", "Job", Shape::Box, "#7A4E2D", "#F7EFE9"),
    kind("system", "System", Shape::Box, "#4B5563", "#F3F4F6"),
];

pub fn style(kind: &str) -> Option<&'static Style> {
    KINDS.iter().find(|style| style.kind == kind)
}

fn of_type(node_type: &str) -> Option<&'static str> {
    Some(match node_type {
        "actor" => "person",
        "webclient" => "webapp",
        "service" => "service",
        "database" => "database",
        "ldap" => "directory",
        "data-asset" => "data",
        "network" => "network",
        "system" => "system",
        "ecosystem" => "system",
        _ => return None,
    })
}

const RESOURCES: &[(&str, &str)] = &[
    (
        "webapp",
        "azurerm_static_web_app azurerm_static_site aws_amplify_app",
    ),
    (
        "service",
        "azurerm_linux_web_app azurerm_windows_web_app azurerm_app_service azurerm_logic_app_standard azurerm_container_app azurerm_container_group azurerm_linux_virtual_machine azurerm_windows_virtual_machine google_compute_instance google_cloud_run_service google_cloud_run_v2_service google_app_engine_standard_app_version aws_instance aws_ecs_service aws_apprunner_service",
    ),
    (
        "function",
        "azurerm_linux_function_app azurerm_windows_function_app azurerm_function_app azurerm_function_app_flex_consumption google_cloudfunctions_function google_cloudfunctions2_function aws_lambda_function",
    ),
    (
        "database",
        "azurerm_postgresql_flexible_server azurerm_mysql_flexible_server azurerm_mssql_server azurerm_mssql_database azurerm_mssql_managed_instance azurerm_cosmosdb_account azurerm_cosmosdb_postgresql_cluster azurerm_mongo_cluster azurerm_search_service azurerm_kusto_cluster azurerm_synapse_workspace google_sql_database_instance google_alloydb_instance google_spanner_database google_bigquery_dataset google_bigtable_instance google_firestore_database aws_db_instance aws_rds_cluster aws_docdb_cluster aws_neptune_cluster aws_redshift_cluster aws_redshiftserverless_workgroup aws_lightsail_database aws_timestreaminfluxdb_db_instance aws_dynamodb_table aws_opensearch_domain",
    ),
    (
        "cache",
        "azurerm_redis_cache azurerm_managed_redis google_redis_instance google_redis_cluster google_memcache_instance google_memorystore_instance aws_elasticache_cluster aws_elasticache_replication_group aws_memorydb_cluster",
    ),
    (
        "storage",
        "azurerm_storage_account azurerm_storage_container google_storage_bucket aws_s3_bucket aws_efs_file_system",
    ),
    (
        "queue",
        "azurerm_servicebus_namespace azurerm_servicebus_queue azurerm_servicebus_topic azurerm_eventhub_namespace azurerm_eventhub google_pubsub_topic aws_sqs_queue aws_sns_topic aws_kinesis_stream aws_msk_cluster aws_mq_broker",
    ),
    (
        "gateway",
        "azurerm_lb azurerm_application_gateway azurerm_api_management azurerm_cdn_frontdoor_profile google_compute_forwarding_rule google_compute_global_forwarding_rule google_api_gateway_gateway aws_lb aws_alb aws_api_gateway_rest_api aws_apigatewayv2_api aws_cloudfront_distribution",
    ),
    (
        "secrets",
        "azurerm_key_vault google_secret_manager_secret google_kms_key_ring google_kms_crypto_key aws_secretsmanager_secret aws_kms_key",
    ),
    (
        "logs",
        "azurerm_log_analytics_workspace azurerm_application_insights google_logging_project_bucket_config aws_cloudwatch_log_group",
    ),
    (
        "cluster",
        "azurerm_kubernetes_cluster google_container_cluster aws_eks_cluster aws_ecs_cluster",
    ),
    (
        "network",
        "azurerm_virtual_network azurerm_subnet google_compute_network google_compute_subnetwork aws_vpc aws_subnet",
    ),
    (
        "router",
        "azurerm_virtual_hub google_compute_router aws_ec2_transit_gateway",
    ),
    (
        "switch",
        "vsphere_distributed_virtual_switch vsphere_host_virtual_switch",
    ),
    (
        "firewall",
        "azurerm_firewall azurerm_web_application_firewall_policy google_compute_firewall google_compute_security_policy aws_networkfirewall_firewall aws_wafv2_web_acl",
    ),
    (
        "identity",
        "aws_cognito_user_pool azuread_application google_identity_platform_config",
    ),
    (
        "registry",
        "azurerm_container_registry google_artifact_registry_repository aws_ecr_repository",
    ),
    (
        "dns",
        "azurerm_dns_zone azurerm_private_dns_zone google_dns_managed_zone aws_route53_zone",
    ),
    (
        "vpn",
        "azurerm_virtual_network_gateway azurerm_vpn_gateway azurerm_express_route_circuit google_compute_vpn_gateway google_compute_ha_vpn_gateway aws_vpn_gateway aws_vpn_connection aws_dx_connection",
    ),
    (
        "job",
        "azurerm_container_app_job google_cloud_run_v2_job google_cloud_scheduler_job aws_batch_job_definition aws_scheduler_schedule",
    ),
];

fn of_resource(resource: &str) -> Option<&'static str> {
    RESOURCES
        .iter()
        .find(|(_, types)| types.split(' ').any(|t| t == resource))
        .map(|(kind, _)| *kind)
}

/// The resource type in an address such as `module.db["a.b"].aws_db_instance.this[0]`.
fn resource_type(address: &str) -> Option<String> {
    static INDEX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\[("(\\.|[^"\\])*"|[^\]]*)\]"#).expect("a fixed pattern"));
    let bare = INDEX.replace_all(address, "");
    bare.rsplit('.').nth(1).map(String::from)
}

#[derive(Debug, PartialEq)]
pub struct Picked {
    /// `None` for a type that is not one of ours; the word is then that type.
    pub kind: Option<&'static str>,
    pub word: String,
    pub external: bool,
}

/// `[value].flat()`.
fn flat(value: Option<&Value>) -> Vec<&Value> {
    match value {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(other) => vec![other],
        None => Vec::new(),
    }
}

pub fn kind_of(node: &Value) -> Picked {
    let runtime = flat(node.get("metadata"))
        .into_iter()
        .filter_map(|m| m.get("runtime"))
        .find(|r| r.is_object() || r.is_array());
    let icon = node.get("icon").filter(|v| !v.is_null()).map(js::text);
    let found = icon
        .and_then(|name| style(&name))
        .map(|style| style.kind)
        .or_else(|| {
            flat(runtime.and_then(|r| r.get("terraform-address")))
                .into_iter()
                .find_map(|a| of_resource(&resource_type(a.as_str()?)?))
        })
        .or_else(|| of_type(node.get("node-type")?.as_str()?));
    let external = runtime.and_then(|r| r.get("external")) == Some(&Value::Bool(true));
    let word = match found.and_then(style) {
        Some(style) => style.word.to_string(),
        None => node
            .get("node-type")
            .map_or_else(|| "undefined".into(), js::text),
    };
    let word = match (external, found) {
        (false, _) => word,
        (true, Some("system")) => "Outside system".into(),
        (true, _) => format!("{word}, outside"),
    };
    Picked {
        kind: found,
        word,
        external,
    }
}
