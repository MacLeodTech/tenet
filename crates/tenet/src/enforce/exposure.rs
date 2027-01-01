//! `tools/exposure.py`: what on Azure, Google Cloud and AWS can be reached from the internet, and
//! whether the design lets it be.
//!
//! A part that an actor connects to may be public. Every other app must be restricted. How a type
//! is judged lives here, not in the control, so a design cannot loosen it.

use super::compose::runtime;
use crate::py::{self, ip, truthy};
use crate::terraform::refs::{Configuration, arguments, traced, unindexed};
use crate::terraform::tied::referred;
use crate::terraform::{Plan, addresses, instances, items, map, modules, object, without_index};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const ENVIRONMENT: &str = "azurerm_container_app_environment";
const CONTAINER: &str = "azurerm_container_app";
const VAULT: &str = "azurerm_key_vault";
const BUS: &str = "azurerm_servicebus_namespace";
const BUS_RULES: &str = "azurerm_servicebus_namespace_network_rule_set";
/// Types that can serve the internet and are not judged yet; each one in a plan is said.
const UNCHECKED: [&str; 31] = [
    "azurerm_app_service",
    "azurerm_app_service_slot",
    "azurerm_function_app",
    "azurerm_function_app_slot",
    "azurerm_logic_app_standard",
    "azurerm_static_web_app",
    "azurerm_container_group",
    "google_app_engine_standard_app_version",
    "google_app_engine_flexible_app_version",
    "google_firebase_app_hosting_backend",
    "aws_cloudfront_distribution",
    "aws_globalaccelerator_accelerator",
    "aws_eip",
    "aws_eks_cluster",
    "aws_ecs_task_set",
    "aws_launch_template",
    "aws_elastic_beanstalk_environment",
    "aws_amplify_app",
    "aws_appsync_graphql_api",
    "aws_lightsail_instance",
    "aws_lightsail_container_service",
    "aws_ecs_express_gateway_service",
    "aws_launch_configuration",
    "aws_spot_fleet_request",
    "aws_ec2_fleet",
    "aws_appsync_api",
    "aws_globalaccelerator_custom_routing_accelerator",
    "aws_lightsail_distribution",
    "azurerm_virtual_machine_scale_set",
    "azurerm_cdn_endpoint",
    "google_compute_instance_from_template",
];
/// Virtual machines with no public switch of their own: it is on the network interfaces they use.
const MACHINES: [&str; 3] = [
    "azurerm_linux_virtual_machine",
    "azurerm_windows_virtual_machine",
    "azurerm_virtual_machine",
];
const INTERFACE: &str = "azurerm_network_interface";
const NETWORK: [&str; 15] = [
    "azurerm_application_gateway",
    "azurerm_lb",
    "azurerm_api_management",
    "azurerm_cdn_frontdoor_endpoint",
    "azurerm_frontdoor",
    INTERFACE,
    "azurerm_linux_virtual_machine_scale_set",
    "azurerm_windows_virtual_machine_scale_set",
    "azurerm_orchestrated_virtual_machine_scale_set",
    "google_compute_forwarding_rule",
    "google_compute_global_forwarding_rule",
    "google_api_gateway_gateway",
    "google_compute_instance",
    "google_compute_instance_template",
    "google_compute_region_instance_template",
];
/// Service tags that stand for the internet, or for every Azure customer.
const EVERYONE: [&str; 2] = ["internet", "azurecloud"];
const UNSAID: &str = "who its allow rules let in is not verified";

const NOTHING: &Value = &Value::Null;

/// (faults, notes).
type Told = Result<(Vec<String>, Vec<String>), String>;

/// The one block of a list of blocks, or the block itself.
fn first(value: &Value) -> Result<&Value, String> {
    let found = match value {
        Value::Array(items) => match items.first() {
            Some(first) => {
                object(first, "a block")?;
                first
            }
            None => NOTHING,
        },
        one if truthy(one) => one,
        _ => NOTHING,
    };
    if truthy(found) && !found.is_object() {
        return Err("a block must be a map".into());
    }
    Ok(found)
}

fn unknown_in(mask: &Value) -> bool {
    match mask {
        Value::Object(map) => map.values().any(unknown_in),
        Value::Array(items) => items.iter().any(unknown_in),
        other => *other == Value::Bool(true),
    }
}

fn yes(value: &Value) -> bool {
    *value == Value::Bool(true)
}

fn no(value: &Value) -> bool {
    *value == Value::Bool(false)
}

/// The first of these that is set, as text.
fn text_of(values: [&Value; 2]) -> String {
    values
        .into_iter()
        .find(|v| truthy(v))
        .map_or_else(String::new, py::string)
}

fn closed() -> Told {
    Ok((Vec::new(), Vec::new()))
}

fn public(why: impl std::fmt::Display) -> Told {
    Ok((
        vec![format!("reachable from the internet: {why}")],
        Vec::new(),
    ))
}

fn unshown(what: &str) -> Told {
    Ok((
        vec![format!(
            "may be reachable from the internet: {what} is not known until apply"
        )],
        Vec::new(),
    ))
}

fn fault(text: impl Into<String>) -> Told {
    Ok((vec![text.into()], Vec::new()))
}

fn note(text: impl Into<String>) -> Told {
    Ok((Vec::new(), vec![text.into()]))
}

/// What makes an allow rule let anyone in.
fn open_to_all(rule: &Value) -> Option<String> {
    let tag = text_of([&rule["service_tag"], NOTHING]);
    let name = tag.to_lowercase();
    if EVERYONE.contains(&name.split('.').next().unwrap_or_default()) {
        return Some(format!("service_tag {tag}"));
    }
    let address = text_of([&rule["ip_address"], &rule["ip_address_range"]]);
    address
        .split(',')
        .map(py::strip)
        .find(|part| ip::prefix(part).is_some_and(|width| width < 8))
        .map(str::to_string)
}

fn action(rule: &Value, otherwise: &str) -> String {
    let action = &rule["action"];
    if truthy(action) {
        py::string(action).to_lowercase()
    } else {
        otherwise.to_string()
    }
}

/// (faults, notes) for the rules that let traffic in.
fn allow_rules(rules: &[Value]) -> Told {
    let mut faults = Vec::new();
    let mut allows = false;
    for rule in rules {
        object(rule, "a rule")?;
        if action(rule, "allow") != "allow" {
            continue;
        }
        allows = true;
        if let Some(what) = open_to_all(rule) {
            let name = &rule["name"];
            let name = if truthy(name) {
                py::string(name)
            } else {
                "?".into()
            };
            faults.push(format!("allow rule '{name}' lets everyone in ({what})"));
        }
    }
    if allows && faults.is_empty() {
        return note(UNSAID);
    }
    Ok((faults, Vec::new()))
}

fn web_app(values: &Value, unknown: &Value) -> Told {
    if no(&values["public_network_access_enabled"]) {
        return closed();
    }
    let site = first(&values["site_config"])?;
    let hidden = &unknown["site_config"];
    let default = &site["ip_restriction_default_action"];
    if *default != "Deny" {
        if yes(hidden) || yes(&first(hidden)?["ip_restriction_default_action"]) {
            return fault("ip_restriction_default_action is not known until apply");
        }
        let default = if truthy(default) {
            default.clone()
        } else {
            json!("Allow")
        };
        return public(format!(
            "public_network_access_enabled is not false and ip_restriction_default_action is {}",
            py::repr(&default)
        ));
    }
    if yes(&first(hidden)?["ip_restriction"]) {
        return note("its allow rules cannot be told from the plan");
    }
    allow_rules(items(&site["ip_restriction"], "\"ip_restriction\"")?)
}

/// A key vault or a Service Bus namespace: public unless switched off, or closed to all but what
/// it lists.
fn private_store(kind: &str, values: &Value, unknown: &Value, written: &Written) -> Told {
    if no(&values["public_network_access_enabled"]) {
        return closed();
    }
    let name = if kind == VAULT {
        "network_acls"
    } else {
        "network_rule_set"
    };
    // A block nobody wrote is computed, and Azure's own choice is to let everyone in.
    let rules = first(&values[name])?;
    let hidden = if written.has(name) {
        &unknown[name]
    } else {
        NOTHING
    };
    if no(&rules["public_network_access_enabled"]) {
        return closed();
    }
    if rules["default_action"] == "Deny" {
        let listed = items(&rules["ip_rules"], "\"ip_rules\"")?;
        for entry in listed {
            let address = match entry {
                Value::String(_) => entry,
                other => {
                    map(other, "an entry of \"ip_rules\"")?;
                    &other["ip_mask"]
                }
            };
            if open_to_all(&json!({ "ip_address": address })).is_some() {
                return public(format!("{name}.ip_rules lets everyone in"));
            }
        }
        if !listed.is_empty() || unknown_in(&first(hidden)?["ip_rules"]) {
            return note(UNSAID);
        }
        return closed();
    }
    if unknown_in(&unknown["public_network_access_enabled"])
        || yes(hidden)
        || unknown_in(&first(hidden)?["default_action"])
    {
        return unshown(&format!("{name} or public_network_access_enabled"));
    }
    public(format!(
        "public_network_access_enabled is not false and {name} does not deny by default"
    ))
}

/// For each Google Cloud type: the ingress values that keep the internet out, and those behind a
/// load balancer.
fn ingress_of(kind: &str) -> Option<(&'static [&'static str], &'static str)> {
    const V2: &[&str] = &["INGRESS_TRAFFIC_INTERNAL_ONLY", "INGRESS_TRAFFIC_NONE"];
    Some(match kind {
        "google_cloud_run_v2_service" | "google_cloud_run_v2_instance" => {
            (V2, "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER")
        }
        "google_cloud_run_service" => (&["internal"], "internal-and-cloud-load-balancing"),
        "google_cloudfunctions2_function" | "google_cloudfunctions_function" => {
            (&["ALLOW_INTERNAL_ONLY"], "ALLOW_INTERNAL_AND_GCLB")
        }
        _ => return None,
    })
}

fn google_app(kind: &str, values: &Value, ingress: (&[&str], &str)) -> Told {
    let (mut block, mut key) = (None, "ingress_settings");
    if kind == "google_cloud_run_service" {
        block = Some("metadata");
        key = "run.googleapis.com/ingress";
    } else if kind == "google_cloudfunctions2_function" {
        block = Some("service_config");
    } else if kind.starts_with("google_cloud_run_v2_") {
        key = "ingress";
    }
    let value = if block == Some("metadata") {
        // Terraform lists only the annotations it wrote in `annotations`; the rest are in
        // `effective_annotations`.
        let meta = first(&values["metadata"])?;
        map(&meta["annotations"], "\"annotations\"")?;
        map(&meta["effective_annotations"], "\"effective_annotations\"")?;
        let written = &meta["annotations"][key];
        if truthy(written) {
            written
        } else {
            &meta["effective_annotations"][key]
        }
    } else {
        match block {
            Some(block) => &first(&values[block])?[key],
            None => &values[key],
        }
    };
    let (internal, balancer) = ingress;
    if value.as_str().is_some_and(|v| internal.contains(&v)) {
        return closed();
    }
    if value == balancer {
        return note(
            "ingress is through a load balancer; whether that one is public is not verified",
        );
    }
    if truthy(value) {
        return public(format!("its ingress is {}", py::repr(value)));
    }
    // A plan marks an unwritten ingress and one computed elsewhere the same way, so name both.
    fault(
        "may be reachable from the internet: its ingress is unwritten (which means all traffic) or not known until apply",
    )
}

/// One AWS public switch. Where the default is public, anything not shown to be closed fails.
fn aws_app(kind: &str, values: &Value, unknown: &Value) -> Told {
    let unshown = |what: &str| {
        fault(format!(
            "may be reachable from the internet: {what} is unwritten (which means public) or not known until apply"
        ))
    };
    if ["aws_lb", "aws_alb", "aws_elb"].contains(&kind) {
        // A Gateway Load Balancer has no public address and no `internal` setting.
        if yes(&values["internal"]) || values["load_balancer_type"] == "gateway" {
            return closed();
        }
        return if no(&values["internal"]) {
            public("it is internet-facing (internal = false)")
        } else {
            unshown("internal")
        };
    }
    if kind == "aws_ecs_service" {
        let hidden = &unknown["network_configuration"];
        if yes(hidden) || yes(&first(hidden)?["assign_public_ip"]) {
            return fault("network_configuration.assign_public_ip is not known until apply");
        }
        return if yes(&first(&values["network_configuration"])?["assign_public_ip"]) {
            public("network_configuration.assign_public_ip is true")
        } else {
            closed()
        };
    }
    if kind == "aws_instance" || kind == "aws_spot_instance_request" {
        let given = &values["associate_public_ip_address"];
        if yes(given) {
            return public("associate_public_ip_address is true");
        }
        if no(given) {
            return closed();
        }
        // Failing here would fail every instance that leaves it to the subnet: the plan marks
        // both the same way.
        return note(
            "its public IP is unwritten (then its subnet decides) or not known until apply; not verified",
        );
    }
    if kind == "aws_lambda_function_url" {
        let given = &values["authorization_type"];
        return if *given == "AWS_IAM" {
            note(
                "its URL lets in only signed AWS requests (IAM); who may sign them is not verified",
            )
        } else if *given == "NONE" {
            public("authorization_type is 'NONE'")
        } else {
            unshown("authorization_type")
        };
    }
    if kind == "aws_apprunner_service" {
        let network = first(&values["network_configuration"])?;
        let given = &first(&network["ingress_configuration"])?["is_publicly_accessible"];
        return if no(given) {
            closed()
        } else if yes(given) {
            public("is_publicly_accessible is true")
        } else {
            unshown("is_publicly_accessible")
        };
    }
    // The two API Gateway types: closing the default address leaves any custom domain.
    let given = &values["disable_execute_api_endpoint"];
    if yes(given) {
        return note(
            "its default address is off; whether a custom domain serves it is not verified",
        );
    }
    if kind == "aws_apigatewayv2_api" {
        return if no(given) {
            public("its default execute-api address is on")
        } else {
            unshown("disable_execute_api_endpoint")
        };
    }
    let types = &first(&values["endpoint_configuration"])?["types"];
    if *types == json!(["PRIVATE"]) {
        return closed();
    }
    if !truthy(types) {
        return unshown("endpoint_configuration.types");
    }
    let names = items(types, "\"types\"")?
        .iter()
        .map(|t| t.as_str().ok_or("\"types\" must be text"))
        .collect::<Result<Vec<_>, _>>()?;
    public(format!("its endpoint type is {}", names.join(", ")))
}

/// (block, its unknown marks) for each block of this name, or `None` when the plan cannot show
/// them.
fn blocks<'v>(
    values: &'v Value,
    unknown: &'v Value,
    name: &str,
) -> Result<Option<Vec<(&'v Value, &'v Value)>>, String> {
    let marks = &unknown[name];
    if yes(marks) {
        return Ok(None);
    }
    let empty: &'static Value = {
        static EMPTY: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!({}));
        &EMPTY
    };
    items(&values[name], &format!("\"{name}\""))?
        .iter()
        .enumerate()
        .map(|(i, block)| {
            object(block, &format!("a \"{name}\" block"))?;
            let marks = marks.as_array().and_then(|m| m.get(i)).unwrap_or(empty);
            if !yes(marks) {
                object(marks, "\"after_unknown\"")?;
            }
            Ok((block, marks))
        })
        .collect::<Result<Vec<_>, String>>()
        .map(Some)
}

/// Whether a block sets the argument; `None` when it does and the value is not known yet.
fn given(block: &Value, marks: &Value, name: &str) -> Option<bool> {
    if yes(marks) || unknown_in(&marks[name]) {
        None
    } else {
        Some(truthy(&block[name]))
    }
}

fn azure_frontend(kind: &str, values: &Value, unknown: &Value) -> Told {
    let Some(found) = blocks(values, unknown, "frontend_ip_configuration")? else {
        return unshown("frontend_ip_configuration");
    };
    for (block, marks) in found {
        match given(block, marks, "public_ip_address_id") {
            Some(true) => return public("a front end has a public IP"),
            None => return unshown("a front end's public_ip_address_id"),
            Some(false) => {}
        }
        if kind != "azurerm_lb" {
            continue;
        }
        if truthy(&block["public_ip_prefix_id"]) {
            return public("a front end has a public IP prefix");
        }
        // The provider computes the prefix, so a private front end shows it unknown too. A front
        // end is in a subnet or has a public address.
        if given(block, marks, "subnet_id") == Some(false) {
            return public("a front end is in no subnet");
        }
    }
    closed()
}

/// An Azure or Google Cloud gateway, load balancer or virtual machine.
fn network_switch(kind: &str, values: &Value, unknown: &Value) -> Told {
    let hidden = |name: &str| unknown_in(&unknown[name]);
    if kind == "azurerm_application_gateway" || kind == "azurerm_lb" {
        return azure_frontend(kind, values, unknown);
    }
    if kind == "azurerm_cdn_frontdoor_endpoint" || kind == "azurerm_frontdoor" {
        let switch = if kind == "azurerm_cdn_frontdoor_endpoint" {
            "enabled"
        } else {
            "load_balancer_enabled"
        };
        return if no(&values[switch]) {
            closed()
        } else {
            public("Front Door serves the internet")
        };
    }
    if kind == "google_api_gateway_gateway" {
        return public("an API Gateway has a public address");
    }
    if kind == "azurerm_api_management" {
        if no(&values["public_network_access_enabled"])
            || values["virtual_network_type"] == "Internal"
        {
            return closed();
        }
        if hidden("virtual_network_type") {
            return unshown("virtual_network_type");
        }
        return public(
            "virtual_network_type is not 'Internal' and public_network_access_enabled is not false",
        );
    }
    if kind.ends_with("forwarding_rule") {
        if hidden("load_balancing_scheme") {
            return unshown("load_balancing_scheme");
        }
        // Empty is a Private Service Connect endpoint; unwritten means EXTERNAL (global rules:
        // EXTERNAL_MANAGED).
        let scheme = &values["load_balancing_scheme"];
        if scheme.is_null() {
            return public("load_balancing_scheme is unwritten, which means external");
        }
        let text = scheme
            .as_str()
            .ok_or("\"load_balancing_scheme\" must be text")?;
        return if text.starts_with("EXTERNAL") {
            public(format!("load_balancing_scheme is {}", py::repr(scheme)))
        } else {
            closed()
        };
    }
    let outer = if kind == INTERFACE {
        "ip_configuration"
    } else {
        "network_interface"
    };
    let Some(outer) = blocks(values, unknown, outer)? else {
        return unshown("which network interfaces it has");
    };
    for (block, marks) in outer {
        if kind == INTERFACE {
            match given(block, marks, "public_ip_address_id") {
                Some(true) => return public("it has a public IP"),
                None => return unshown("public_ip_address_id"),
                Some(false) => {}
            }
        } else if kind.starts_with("google_") {
            for name in ["access_config", "ipv6_access_config"] {
                if truthy(&block[name]) {
                    return public(format!("a network interface has an {name}"));
                }
                if yes(marks) || yes(&marks[name]) {
                    return unshown(name);
                }
            }
        } else {
            let Some(inner) = blocks(block, marks, "ip_configuration")? else {
                return unshown("ip_configuration");
            };
            for (address, at) in inner {
                if truthy(&address["public_ip_address"]) {
                    return public("each machine gets a public IP");
                }
                if yes(at) || yes(&at["public_ip_address"]) {
                    return unshown("public_ip_address");
                }
            }
        }
    }
    closed()
}

/// The arguments someone wrote for a resource's block; all there could be where the plan has no
/// configuration.
enum Written<'v> {
    Every,
    These(&'v Value),
    NetworkRuleSet,
}

impl Written<'_> {
    fn has(&self, name: &str) -> bool {
        match self {
            Written::Every => name == "network_acls" || name == "network_rule_set",
            Written::These(expressions) => expressions.get(name).is_some(),
            Written::NetworkRuleSet => name == "network_rule_set",
        }
    }
}

struct Checked<'a> {
    plan: &'a Plan,
    resources: &'a [&'a Value],
}

impl<'a> Checked<'a> {
    fn written(&self, address: &str) -> Result<Written<'a>, String> {
        let root = self.plan.configuration();
        if !truthy(root) {
            return Ok(Written::Every);
        }
        let block = without_index(address);
        for (prefix, module) in modules(root)? {
            for r in items(&module["resources"], "\"resources\"")? {
                if r["address"]
                    .as_str()
                    .is_some_and(|a| format!("{prefix}{a}") == block)
                {
                    let expressions = &r["expressions"];
                    map(expressions, "\"expressions\"")?;
                    return Ok(Written::These(expressions));
                }
            }
        }
        Ok(Written::Every)
    }

    /// The values of the network rule sets kept apart from a Service Bus namespace (azurerm 3).
    fn rule_sets_of(&self, app: &Value) -> Result<Vec<Value>, String> {
        let block = without_index(app["address"].as_str().unwrap_or_default());
        let mut mine = Vec::new();
        for rules in self.resources.iter().filter(|r| r["type"] == BUS_RULES) {
            let given = &rules["values"]["namespace_id"];
            let address = rules["address"].as_str().unwrap_or_default();
            let refs = match self.written(address)? {
                Written::These(expressions) => {
                    items(&expressions["namespace_id"]["references"], "\"references\"")?
                }
                _ => &[],
            };
            let named = refs
                .iter()
                .filter_map(Value::as_str)
                .any(|x| without_index(x) == block);
            if truthy(given) && py::equal(given, &app["values"]["id"]) || named {
                mine.push(rules["values"].clone());
            }
        }
        Ok(mine)
    }

    /// For each container app block: the environments it is written to be in, or `None` if that
    /// is not all of them.
    fn environment_references(&self) -> Result<HashMap<String, Option<HashSet<String>>>, String> {
        let mut found = HashMap::new();
        for (prefix, module) in modules(self.plan.configuration())? {
            for r in items(&module["resources"], "\"resources\"")? {
                let address = r["address"].as_str().unwrap_or_default();
                if address.split('.').next() != Some(CONTAINER) {
                    continue;
                }
                let refs = &r["expressions"]["container_app_environment_id"]["references"];
                let mut blocks = Some(HashSet::new());
                for reference in items(refs, "\"references\"")? {
                    let reference = reference.as_str().ok_or("a reference must be text")?;
                    let parts: Vec<&str> = reference
                        .split('[')
                        .next()
                        .unwrap_or_default()
                        .split('.')
                        .collect();
                    let data = parts[0] == "data";
                    let kind = parts
                        .get(usize::from(data))
                        .ok_or("a reference names no type")?;
                    if *kind == ENVIRONMENT {
                        let take = if data { 3 } else { 2 };
                        let named = parts[..take.min(parts.len())].join(".");
                        if let Some(blocks) = &mut blocks {
                            blocks.insert(format!("{prefix}{named}"));
                        }
                    } else if !["each", "count"].contains(&parts[0]) {
                        blocks = None; // a variable may name any other
                        break;
                    }
                }
                let blocks = blocks.filter(|b| !b.is_empty());
                found.insert(format!("{prefix}{address}"), blocks);
            }
        }
        Ok(found)
    }

    /// The environments of one container app: empty when they cannot be told.
    fn environments_of<'e>(
        &self,
        app: &Value,
        environments: &[&'e Value],
        references: &HashMap<String, Option<HashSet<String>>>,
    ) -> Vec<&'e Value> {
        let known = &app["values"]["container_app_environment_id"];
        if truthy(known) {
            return environments
                .iter()
                .copied()
                .filter(|e| py::equal(&e["values"]["id"], known))
                .collect();
        }
        // Instances share their block.
        let block = without_index(app["address"].as_str().unwrap_or_default());
        let mut mine = Vec::new();
        for reference in references
            .get(&block)
            .and_then(Option::as_ref)
            .into_iter()
            .flatten()
        {
            let matched: Vec<&Value> = environments
                .iter()
                .copied()
                .filter(|e| {
                    e["address"]
                        .as_str()
                        .is_some_and(|a| without_index(a) == *reference)
                })
                .collect();
            if matched.is_empty() {
                return Vec::new();
            }
            mine.extend(matched);
        }
        mine
    }

    fn container_app(&self, app: &Value, unknown: &Value, environments: &[&Value]) -> Told {
        let hidden = &unknown["ingress"];
        if yes(hidden) {
            return fault("its ingress is not known until apply");
        }
        if yes(&first(hidden)?["external_enabled"]) {
            return fault("ingress.external_enabled is not known until apply");
        }
        let ingress = first(&app["values"]["ingress"])?;
        if !yes(&ingress["external_enabled"]) {
            return closed();
        }
        if yes(&first(hidden)?["ip_security_restriction"]) {
            return fault(
                "ingress.external_enabled is true and its IP restrictions are not known until apply",
            );
        }
        let rules = items(
            &ingress["ip_security_restriction"],
            "\"ip_security_restriction\"",
        )?;
        for rule in rules {
            object(rule, "a rule")?;
        }
        if rules
            .iter()
            .any(|r| py::string(&r["action"]).to_lowercase() == "allow")
        {
            return allow_rules(rules);
        }
        let references = self.environment_references()?;
        let mine = self.environments_of(app, environments, &references);
        let internal = |e: &&Value| {
            yes(&e["values"]["internal_load_balancer_enabled"])
                || e["values"]["public_network_access"] == "Disabled"
        };
        if !mine.is_empty() && mine.iter().all(internal) {
            return closed();
        }
        let why = if mine.is_empty() {
            "which environment it is in cannot be told"
        } else {
            "its environment is not internal"
        };
        public(format!(
            "ingress.external_enabled is true, nothing limits who connects and {why}"
        ))
    }

    /// {virtual machine: (the network interfaces it is known to use, whether there may be
    /// others)}.
    fn interfaces_of(&self) -> Result<HashMap<&'a str, (Vec<&'a str>, bool)>, String> {
        let address = |r: &'a Value| r["address"].as_str().unwrap_or_default();
        let machines: Vec<&'a Value> = self
            .resources
            .iter()
            .copied()
            .filter(|r| r["type"].as_str().is_some_and(|t| MACHINES.contains(&t)))
            .collect();
        let cards: IndexMap<&'a str, &'a Value> = self
            .resources
            .iter()
            .filter(|r| r["type"] == INTERFACE)
            .map(|r| (address(r), *r))
            .collect();
        let mut found = HashMap::new();
        if machines.is_empty() || cards.is_empty() {
            return Ok(found);
        }
        let configuration = if truthy(self.plan.configuration()) {
            traced(self.plan, &arguments(self.plan, &[], &[])?, None)?.0
        } else {
            Configuration::new()
        };
        let all: Vec<&'a str> = cards.keys().copied().collect();
        for machine in machines {
            let ids = items(
                &machine["values"]["network_interface_ids"],
                "\"network_interface_ids\"",
            )?;
            let known: Vec<&'a str> = cards
                .iter()
                .filter(|(_, card)| ids.iter().any(|id| py::equal(id, &card["values"]["id"])))
                .map(|(a, _)| *a)
                .collect();
            let this = address(machine);
            if !known.is_empty() {
                found.insert(this, (known, false));
                continue;
            }
            let mine = referred(
                &configuration,
                &all,
                this,
                "network_interface_ids",
                &[INTERFACE],
            )
            .unwrap_or_default();
            let written = configuration
                .get(&unindexed(this))
                .and_then(|e| e.named.get("network_interface_ids"))
                .map_or(&[][..], Vec::as_slice);
            // A local may stand for another interface; so may a variable or module output that
            // led nowhere.
            let more = written.iter().any(|x| x.starts_with("local."))
                || written
                    .iter()
                    .any(|x| x.starts_with("var.") || x.starts_with("module."))
                    && !written.iter().any(|x| x.starts_with('@'));
            let none = mine.is_empty();
            found.insert(this, (mine, more || none));
        }
        Ok(found)
    }

    /// What the plan read from the cloud, which is not among the planned resources.
    fn data_resources(&self) -> Result<Vec<&'a Value>, String> {
        let mut found = Vec::new();
        let mut pending = vec![&self.plan.json["prior_state"]["values"]["root_module"]];
        while let Some(module) = pending.pop() {
            map(module, "a module")?;
            let resources = items(&module["resources"], "\"resources\"")?;
            found.extend(resources.iter().filter(|r| r["mode"] == "data"));
            pending.extend(items(&module["child_modules"], "\"child_modules\"")?);
        }
        Ok(found)
    }
}

/// The parts an actor connects to.
pub(crate) fn entry_points(arch: &Value) -> Result<Vec<&Value>, String> {
    let actors: Vec<&Value> = items(&arch["nodes"], "\"nodes\"")?
        .iter()
        .filter(|n| n["node-type"] == "actor")
        .map(|n| &n["unique-id"])
        .collect();
    let actor = |id: &Value| actors.iter().any(|a| py::equal(a, id));
    let mut found = Vec::new();
    for r in items(&arch["relationships"], "\"relationships\"")? {
        let kind = &r["relationship-type"];
        let (connects, interacts) = (&kind["connects"], &kind["interacts"]);
        if truthy(connects) && actor(&connects["source"]["node"]) {
            found.push(&connects["destination"]["node"]);
        }
        if truthy(interacts) && actor(&interacts["actor"]) {
            found.extend(items(&interacts["nodes"], "\"nodes\"")?);
        }
    }
    Ok(found)
}

fn among(all: &[&Value], id: &Value) -> bool {
    all.iter().any(|one| py::equal(one, id))
}

/// The parts a part contains, at any depth.
pub(crate) fn inside<'v>(arch: &'v Value, part: &'v Value) -> Result<Vec<&'v Value>, String> {
    let mut holds: HashMap<String, Vec<&Value>> = HashMap::new();
    for r in items(&arch["relationships"], "\"relationships\"")? {
        for key in ["composed-of", "deployed-in"] {
            let held = &r["relationship-type"][key];
            if truthy(held) {
                holds
                    .entry(py::hashed(&held["container"]))
                    .or_default()
                    .extend(items(&held["nodes"], "\"nodes\"")?);
            }
        }
    }
    let (mut found, mut pending) = (Vec::new(), vec![part]);
    let mut seen = HashSet::from([py::hashed(part)]);
    while let Some(container) = pending.pop() {
        for &member in holds.get(&py::hashed(container)).into_iter().flatten() {
            if seen.insert(py::hashed(member)) {
                found.push(member);
                pending.push(member);
            }
        }
    }
    Ok(found)
}

/// A part's apps and the addresses it names that are not in the plan.
struct Named<'a> {
    mine: Vec<&'a str>,
    missing: Vec<String>,
}

/// (violations, not-verified notes), as texts. `part` is `None` for the design as a whole.
pub fn check(
    arch: &Value,
    part: Option<&Value>,
    resources: &[&Value],
    unknown: &HashMap<&str, &Value>,
    types: &[&str],
    plan: &Plan,
) -> Told {
    let nodes = items(&arch["nodes"], "\"nodes\"")?;
    let node_of = |id: &Value| {
        nodes
            .iter()
            .rev()
            .find(|n| py::equal(&n["unique-id"], id))
            .unwrap_or(NOTHING)
    };
    let entries = entry_points(arch)?;
    let checked = Checked { plan, resources };
    let mut apps: IndexMap<&str, Vec<&Value>> = IndexMap::new();
    for &r in resources {
        if let Some(kind) = r["type"].as_str()
            && types.contains(&kind)
            && let Some(address) = r["address"].as_str()
        {
            apps.entry(address).or_default().push(r);
        }
    }
    let (mut faults, mut notes) = (Vec::new(), Vec::new());
    let cards = if types.contains(&INTERFACE) {
        checked.interfaces_of()?
    } else {
        HashMap::new()
    };
    let mut everything: Vec<&str> = Vec::new();
    let mut seen = HashSet::new();
    for r in resources {
        if let Some(address) = r["address"].as_str()
            && seen.insert(address)
        {
            everything.push(address);
        }
    }

    let named = |id: &Value, notes: &mut Vec<String>| {
        let given = runtime(node_of(id)).and_then(|r| r.get("terraform-address"));
        let mut found = Named {
            mine: Vec::new(),
            missing: Vec::new(),
        };
        for address in given.filter(|g| truthy(g)).map_or(&[][..], addresses) {
            let matched = instances(&everything, address);
            if matched.is_empty() {
                found.missing.push(py::string(address));
            }
            found
                .mine
                .extend(matched.iter().copied().filter(|a| apps.contains_key(a)));
            for machine in matched {
                let Some((used, more)) = cards.get(machine) else {
                    continue;
                };
                if *more {
                    notes.push(format!(
                        "{machine}: which network interface it uses cannot be told from the plan; name the interface in runtime.terraform-address too"
                    ));
                }
                found
                    .mine
                    .extend(used.iter().copied().filter(|a| apps.contains_key(a)));
            }
        }
        found
    };
    let has_address =
        |id: &Value| runtime(node_of(id)).is_some_and(|r| r.contains_key("terraform-address"));

    let mut judged: Vec<&str> = Vec::new();
    match part {
        None => {
            let mut exempt = HashSet::new();
            for id in &entries {
                exempt.extend(named(id, &mut notes).mine);
            }
            judged.extend(apps.keys().copied().filter(|a| !exempt.contains(a)));
            if apps.is_empty() {
                notes.push("no listed app in the plan".into());
            }
        }
        Some(part) => {
            let members = inside(arch, part)?;
            let mut already = HashSet::new();
            for &id in std::iter::once(&part).chain(&members) {
                let node = node_of(id);
                let found = named(id, &mut notes);
                for address in found.missing {
                    faults.push(format!("{address} is not in the plan"));
                }
                if among(&entries, id) {
                    continue;
                }
                // As Python extends a list: what one part names twice stays twice.
                let new: Vec<&str> = found
                    .mine
                    .into_iter()
                    .filter(|a| !already.contains(a))
                    .collect();
                already.extend(new.iter().copied());
                judged.extend(new);
                let rt = runtime(node);
                if rt.is_some_and(|r| r.contains_key("terraform-address")) {
                    continue;
                }
                let here = py::equal(id, part);
                if rt.is_some_and(|r| r.contains_key("compose-service")) {
                    if here {
                        notes.push("the node runs in Compose (runtime.compose-service)".into());
                    }
                } else if here {
                    if members.is_empty() {
                        notes.push("set runtime.terraform-address to say which app this is".into());
                    }
                } else if node["node-type"] == "service" || node["node-type"] == "webclient" {
                    notes.push(format!(
                        "'{}' has no runtime.terraform-address, so no app of it was judged",
                        py::string(id)
                    ));
                }
            }
            if judged.is_empty()
                && faults.is_empty()
                && notes.is_empty()
                && !among(&entries, part)
                && has_address(part)
            {
                notes.push("no listed app among the node's resources".into());
            }
        }
    }

    let data = checked.data_resources()?;
    let environments: Vec<&Value> = resources
        .iter()
        .copied()
        .chain(data)
        .filter(|r| r["type"] == ENVIRONMENT)
        .collect();
    let hint = if part.is_none() {
        "; if outside actors use it, connect an actor to that part itself and name it in the part's runtime.terraform-address"
    } else {
        ""
    };
    let empty = json!({});
    for address in judged {
        for &r in apps.get(address).into_iter().flatten() {
            let marks = unknown.get(address).copied().unwrap_or(&empty);
            map(marks, "\"after_unknown\"")?;
            let kind = r["type"].as_str().unwrap_or_default();
            let values = r
                .get("values")
                .filter(|v| v.is_object())
                .ok_or("a resource's \"values\" must be a map")?;
            let (found, said) = if kind == CONTAINER {
                checked.container_app(r, marks, &environments)?
            } else if let Some(ingress) = ingress_of(kind) {
                google_app(kind, values, ingress)?
            } else if kind == VAULT || kind == BUS {
                let mut written = checked.written(address)?;
                let apart = if kind == BUS {
                    checked.rule_sets_of(r)?
                } else {
                    Vec::new()
                };
                if apart.is_empty() {
                    private_store(kind, values, marks, &written)?
                } else {
                    let mut values = values.clone();
                    values["network_rule_set"] = Value::Array(apart);
                    let mut marks = marks.clone();
                    if let Some(marks) = marks.as_object_mut() {
                        marks.remove("network_rule_set");
                    }
                    written = Written::NetworkRuleSet;
                    private_store(kind, &values, &marks, &written)?
                }
            } else if NETWORK.contains(&kind) {
                network_switch(kind, values, marks)?
            } else if kind.starts_with("aws_") {
                aws_app(kind, values, marks)?
            } else {
                web_app(values, marks)?
            };
            faults.extend(found.iter().map(|t| format!("{address}: {t}{hint}")));
            notes.extend(said.iter().map(|t| format!("{address}: {t}")));
        }
    }
    for r in resources {
        if r["type"].as_str().is_some_and(|t| UNCHECKED.contains(&t)) {
            notes.push(format!(
                "{}: this type is not checked by this control",
                py::string(&r["address"])
            ));
        }
    }
    let mut seen = HashSet::new();
    notes.retain(|n| seen.insert(n.clone()));
    Ok((faults, notes))
}
