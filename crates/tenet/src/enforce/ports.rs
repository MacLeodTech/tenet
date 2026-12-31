//! `tools/network.py`: which firewall rules of a plan let the whole internet reach a database or
//! admin port.
//!
//! Each resource type has a reader that turns it into rules of (sources, ports, note); `verdict`
//! alone decides. `None` means not known until apply. The port list lives here, so a design
//! cannot shorten it.

use crate::py::{self, ip, truthy};
use crate::terraform::{Plan, items, map, modules, without_index};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const PORTS: [i128; 25] = [
    22, 23, 445, 1433, 1521, 2375, 2376, 2379, 3306, 3389, 5432, 5439, 5900, 5984, 5985, 5986,
    6379, 6380, 8182, 9042, 9200, 9300, 10250, 11211, 27017,
];
/// ICMP and the like have no ports.
const JUDGED: [&str; 7] = ["tcp", "6", "udp", "17", "-1", "all", "*"];
const UNCHECKED: [&str; 11] = [
    "aws_lightsail_instance_public_ports",
    "google_compute_firewall_policy_rule",
    "google_compute_network_firewall_policy_rule",
    "google_compute_region_network_firewall_policy_rule",
    "google_compute_firewall_policy_with_rules",
    "google_compute_network_firewall_policy_with_rules",
    "azurerm_firewall_network_rule_collection",
    "azurerm_network_manager_admin_rule",
    "google_compute_region_network_firewall_policy_with_rules",
    "google_alloydb_instance",
    "azurerm_cosmosdb_account",
];
/// Service tags that stand for the internet, or for every Azure customer.
const EVERYONE: [&str; 2] = ["internet", "azurecloud"];
const DATABASE_RULES: [&str; 11] = [
    "postgresql_flexible_server",
    "mysql_flexible_server",
    "postgresql",
    "mysql",
    "mariadb",
    "mssql",
    "sql",
    "cosmosdb_postgresql",
    "mongo_cluster",
    "horizondb",
    "synapse",
];
const NAT: [&str; 2] = [
    "azurerm_firewall_nat_rule_collection",
    "azurerm_firewall_policy_rule_collection_group",
];
const WIDE: u128 = 1 << 24;

const NOTHING: &Value = &Value::Null;

enum Ports {
    /// Not known until apply.
    Unknown,
    /// A port written in a way this check does not understand.
    Unreadable,
    /// The rule opens a database's own port; its sources are already judged.
    Database,
    Ranges(Vec<(i128, i128)>),
}

fn every_port() -> Ports {
    Ports::Ranges(vec![(0, 65535)])
}

struct Rule {
    /// `None` when not known until apply.
    sources: Option<Vec<Value>>,
    ports: Ports,
    note: Option<&'static str>,
}

fn rule(sources: Option<Vec<Value>>, ports: Ports) -> Rule {
    Rule {
        sources,
        ports,
        note: None,
    }
}

/// An address as a number.
fn number(text: &str) -> Option<u128> {
    if let Ok(v4) = text.parse::<std::net::Ipv4Addr>() {
        return Some(u128::from(u32::from(v4)));
    }
    let (address, zone) = match text.split_once('%') {
        Some((address, zone)) => (address, Some(zone)),
        None => (text, None),
    };
    if zone.is_some_and(|z| z.is_empty() || z.contains('%')) {
        return None;
    }
    address.parse::<std::net::Ipv6Addr>().ok().map(u128::from)
}

/// Whether a source stands for the whole internet.
fn anywhere(source: &Value) -> bool {
    let text = py::strip(&py::string(source)).to_lowercase();
    if text == "*"
        || text == "any"
        || EVERYONE.contains(&text.split('.').next().unwrap_or_default())
    {
        return true;
    }
    match text.split_once('-') {
        // A range is as wide as a block shorter than /8 when it holds more addresses than one /8.
        Some((low, high)) => match (number(py::strip(low)), number(py::strip(high))) {
            (Some(low), Some(high)) => high.checked_sub(low).is_some_and(|width| width >= WIDE),
            _ => false,
        },
        None => ip::prefix(&text).is_some_and(|width| width < 8),
    }
}

/// Whether an `after_unknown` mark hides a value or any item of a list.
fn hidden(mark: &Value) -> bool {
    match mark {
        Value::Array(items) => items.contains(&Value::Bool(true)),
        other => *other == Value::Bool(true),
    }
}

/// The sources written under these keys; `None` when one is unknown and no known one is open.
fn sources_of(values: &Value, unknown: &Value, keys: &[&str]) -> Option<Vec<Value>> {
    let mut found = Vec::new();
    for key in keys {
        match &values[*key] {
            Value::Array(items) => found.extend(items.iter().filter(|s| truthy(s)).cloned()),
            one if truthy(one) => found.push(one.clone()),
            _ => {}
        }
    }
    if !found.iter().any(anywhere) && keys.iter().any(|key| hidden(&unknown[*key])) {
        return None;
    }
    Some(found)
}

/// Python's `int()` of a port.
fn whole(value: &Value) -> Result<i128, String> {
    let wrong = || "a port must be a number".to_string();
    match value {
        Value::Bool(b) => Ok(i128::from(*b)),
        Value::Number(n) => match n.as_i64() {
            Some(n) => Ok(n.into()),
            None => n.as_f64().map(|f| f as i128).ok_or_else(wrong),
        },
        Value::String(text) => py::strip(text).parse().map_err(|_| wrong()),
        _ => Err(wrong()),
    }
}

fn low_text(value: &Value) -> String {
    py::string(value).to_lowercase()
}

fn lowered(value: &Value, otherwise: &str) -> String {
    if truthy(value) {
        low_text(value)
    } else {
        otherwise.to_string()
    }
}

fn aws_rule(
    values: &Value,
    unknown: &Value,
    cidrs: &[&str],
    protocol: &str,
    prefixes: &str,
) -> Result<Rule, String> {
    map(values, "a rule")?;
    map(unknown, "\"after_unknown\"")?;
    let note = (truthy(&values[prefixes]) || hidden(&unknown[prefixes]))
        .then_some("its source is a prefix list, which is not checked");
    let sources = sources_of(values, unknown, cidrs);
    Ok(Rule {
        sources,
        ports: ports_of(values, unknown, protocol)?,
        note,
    })
}

fn ports_of(values: &Value, unknown: &Value, protocol: &str) -> Result<Ports, String> {
    let (low, high) = (&values["from_port"], &values["to_port"]);
    let zero = |v: &Value| py::equal(v, &json!(0));
    // 0 to 0 is how "all traffic" is written, so an unknown protocol may make this every port.
    if unknown[protocol] == Value::Bool(true) && zero(low) && zero(high) {
        return Ok(Ports::Unknown);
    }
    let protocol = &values[protocol];
    if !protocol.is_null() {
        let protocol = low_text(protocol);
        if !JUDGED.contains(&protocol.as_str()) {
            return Ok(Ports::Ranges(Vec::new()));
        }
        if protocol == "-1" || protocol == "all" {
            return Ok(every_port());
        }
    }
    if unknown["from_port"] == Value::Bool(true) || unknown["to_port"] == Value::Bool(true) {
        return Ok(Ports::Unknown);
    }
    if low.is_null() || high.is_null() {
        return Ok(every_port());
    }
    Ok(Ports::Ranges(vec![(whole(low)?, whole(high)?)]))
}

/// The ranges of texts such as "22", "3000-4000", "*" or "22,3389".
fn port_ranges(texts: &[&Value]) -> Ports {
    let digits = |text: &str| {
        let text = py::strip(text);
        (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
            .then(|| text.parse().unwrap_or(i128::MAX))
    };
    let mut found = Vec::new();
    for text in texts.iter().filter(|t| truthy(t)) {
        for part in py::string(text).split(',') {
            let part = py::strip(part);
            let (low, high) = part.split_once('-').unwrap_or((part, ""));
            if part == "*" {
                found.push((0, 65535));
                continue;
            }
            match (digits(low), high.is_empty(), digits(high)) {
                (Some(low), true, _) => found.push((low, low)),
                (Some(low), false, Some(high)) => found.push((low, high)),
                _ => return Ports::Unreadable,
            }
        }
    }
    Ports::Ranges(found)
}

fn none_found(ports: &Ports) -> bool {
    matches!(ports, Ports::Ranges(r) if r.is_empty())
}

/// Azure also takes these two short forms for every address.
fn every_address(source: &Value) -> Value {
    if *source == "0.0.0.0" || *source == "/0" {
        json!("0.0.0.0/0")
    } else {
        source.clone()
    }
}

fn azure_rule(values: &Value, unknown: &Value) -> Result<Vec<Rule>, String> {
    map(values, "a security rule")?;
    map(unknown, "\"after_unknown\"")?;
    if low_text(&values["direction"]) == "outbound" || low_text(&values["access"]) == "deny" {
        return Ok(Vec::new());
    }
    let keys = ["destination_port_range", "destination_port_ranges"];
    let mut given = vec![&values[keys[0]]];
    given.extend(items(&values[keys[1]], "\"destination_port_ranges\"")?);
    let mut ports = port_ranges(&given);
    if none_found(&ports) && keys.iter().any(|k| hidden(&unknown[*k])) {
        ports = Ports::Unknown;
    }
    if !JUDGED.contains(&lowered(&values["protocol"], "*").as_str()) {
        ports = Ports::Ranges(Vec::new());
    }
    let keys = ["source_address_prefix", "source_address_prefixes"];
    let mut given = Map::new();
    for key in keys {
        let value = match &values[key] {
            Value::Array(items) => Value::Array(items.iter().map(every_address).collect()),
            one => every_address(one),
        };
        given.insert(key.into(), value);
    }
    Ok(vec![rule(
        sources_of(&Value::Object(given), unknown, &keys),
        ports,
    )])
}

/// An Azure Firewall rule that forwards to an inside address: what it forwards to is the port
/// that is reached.
fn nat_rule(values: &Value, unknown: &Value) -> Result<Rule, String> {
    map(values, "a NAT rule")?;
    let mut ports = port_ranges(&[&values["translated_port"]]);
    if none_found(&ports) && hidden(&unknown["translated_port"]) {
        ports = Ports::Unknown;
    }
    let protocols: Vec<String> = items(&values["protocols"], "\"protocols\"")?
        .iter()
        .map(low_text)
        .collect();
    let judged = protocols
        .iter()
        .any(|p| p == "any" || JUDGED.contains(&p.as_str()));
    if !protocols.is_empty() && !judged && !hidden(&unknown["protocols"]) {
        ports = Ports::Ranges(Vec::new());
    }
    let note = (truthy(&values["source_ip_groups"]) || hidden(&unknown["source_ip_groups"]))
        .then_some("its source is an IP group, which is not checked");
    let sources: Vec<Value> = items(&values["source_addresses"], "\"source_addresses\"")?
        .iter()
        .map(every_address)
        .collect();
    let given = json!({ "source_addresses": sources });
    Ok(Rule {
        sources: sources_of(&given, unknown, &["source_addresses"]),
        ports,
        note,
    })
}

/// (block, its marks) of a list of blocks; `None` when the list itself is not known.
fn blocks_of<'v>(
    values: &'v Value,
    unknown: &'v Value,
    name: &str,
) -> Result<Vec<Option<(&'v Value, &'v Value)>>, String> {
    let marks = &unknown[name];
    if *marks == Value::Bool(true) && !truthy(&values[name]) {
        return Ok(vec![None]);
    }
    Ok(items(&values[name], &format!("\"{name}\""))?
        .iter()
        .enumerate()
        .map(|(i, block)| Some((block, marks.get(i).unwrap_or(NOTHING))))
        .collect())
}

fn unreadable_block() -> Rule {
    rule(None, Ports::Unknown)
}

fn nat_rules(values: &Value, unknown: &Value, out: &mut Vec<Rule>) -> Result<(), String> {
    map(values, "a NAT rule collection")?;
    for found in blocks_of(values, unknown, "rule")? {
        out.push(match found {
            None => unreadable_block(),
            Some((block, marks)) => nat_rule(block, marks)?,
        });
    }
    Ok(())
}

fn address_rule(
    values: &Value,
    unknown: &Value,
    start: &str,
    end: &str,
) -> Result<Vec<Rule>, String> {
    let (low, high) = (&values[start], &values[end]);
    if unknown[start] == Value::Bool(true) || unknown[end] == Value::Bool(true) {
        return Ok(vec![rule(None, Ports::Database)]);
    }
    if !truthy(low) || !truthy(high) {
        return Ok(Vec::new());
    }
    let read = |v: &Value| {
        v.as_str()
            .and_then(number)
            .ok_or_else(|| "a firewall rule's address cannot be read".to_string())
    };
    // 0.0.0.0 to 0.0.0.0 is Azure's "every Azure service", which is every Azure customer.
    let wide = read(high)?
        .checked_sub(read(low)?)
        .is_some_and(|w| w >= WIDE);
    let azure = low == high && *low == "0.0.0.0";
    Ok(if wide || azure {
        let span = format!("{} to {}", py::string(low), py::string(high));
        vec![rule(Some(vec![json!(span)]), Ports::Database)]
    } else {
        Vec::new()
    })
}

/// A nested block of a plan is a list of one.
fn block(value: &Value) -> &Value {
    match value {
        Value::Array(items) => items.first().unwrap_or(NOTHING),
        Value::Object(_) => value,
        _ => NOTHING,
    }
}

fn cloud_sql(values: &Value, unknown: &Value) -> Result<Vec<Rule>, String> {
    let (settings, marks) = (block(&values["settings"]), block(&unknown["settings"]));
    let network = block(&settings["ip_configuration"]);
    let hides = block(&marks["ip_configuration"]);
    if network["ipv4_enabled"] == Value::Bool(false) {
        return Ok(Vec::new());
    }
    // An unwritten block is unknown as a whole. Google's default is no authorised networks, so
    // it is said, not failed.
    if unknown["settings"] == Value::Bool(true) || marks["ip_configuration"] == Value::Bool(true) {
        return Ok(vec![Rule {
            sources: Some(Vec::new()),
            ports: Ports::Database,
            note: Some("its authorised networks are not known until apply, or it writes none"),
        }]);
    }
    let mut found = Vec::new();
    for n in items(&network["authorized_networks"], "\"authorized_networks\"")? {
        map(n, "an authorised network")?;
        if truthy(&n["value"]) && anywhere(&n["value"]) {
            found.push(n["value"].clone());
        }
    }
    let mark = &hides["authorized_networks"];
    let unsure = *mark == Value::Bool(true)
        || mark
            .as_array()
            .is_some_and(|m| m.iter().any(|m| m["value"] == Value::Bool(true)));
    Ok(if found.is_empty() && !unsure {
        Vec::new()
    } else {
        vec![rule((!found.is_empty()).then_some(found), Ports::Database)]
    })
}

fn google_firewall(values: &Value, unknown: &Value) -> Result<Vec<Rule>, String> {
    if values["disabled"] == Value::Bool(true) || values["direction"] == "EGRESS" {
        return Ok(Vec::new());
    }
    let mut sources = sources_of(values, unknown, &["source_ranges"]);
    let limited = ["source_tags", "source_service_accounts"]
        .iter()
        .any(|k| truthy(&values[*k]) || hidden(&unknown[*k]));
    // Google's default for an ingress rule.
    if sources.as_ref().is_some_and(Vec::is_empty) && !limited {
        sources = Some(vec![json!("0.0.0.0/0")]);
    }
    let mut out = Vec::new();
    let marks = &unknown["allow"];
    if *marks == Value::Bool(true) {
        out.push(rule(sources.clone(), Ports::Unknown));
    }
    for (i, allow) in items(&values["allow"], "\"allow\"")?.iter().enumerate() {
        map(allow, "an \"allow\" block")?;
        let mark = marks.get(i).unwrap_or(NOTHING);
        let protocol = lowered(&allow["protocol"], "all");
        let written: Vec<&Value> = items(&allow["ports"], "\"ports\"")?.iter().collect();
        let mut ports = port_ranges(&written);
        if hidden(&mark["ports"]) {
            ports = Ports::Unknown;
        } else if none_found(&ports) {
            ports = every_port();
        }
        if !JUDGED.contains(&protocol.as_str()) && mark["protocol"] != Value::Bool(true) {
            ports = Ports::Ranges(Vec::new());
        }
        out.push(rule(sources.clone(), ports));
    }
    Ok(out)
}

const CIDRS: [&str; 2] = ["cidr_blocks", "ipv6_cidr_blocks"];

/// One entry of a network ACL. A deny is skipped, but a deny above never rescues an open allow.
fn acl_entry(values: &Value, unknown: &Value, action: &str) -> Result<Vec<Rule>, String> {
    if low_text(&values[action]) == "deny" {
        return Ok(Vec::new());
    }
    let cidrs = ["cidr_block", "ipv6_cidr_block"];
    Ok(vec![aws_rule(
        values,
        unknown,
        &cidrs,
        "protocol",
        "prefix_list_id",
    )?])
}

fn inline_blocks<'v>(
    values: &'v Value,
    unknown: &'v Value,
    name: &str,
) -> Result<Vec<(&'v Value, &'v Value)>, String> {
    Ok(items(&values[name], &format!("\"{name}\""))?
        .iter()
        .enumerate()
        .map(|(i, block)| (block, unknown[name].get(i).unwrap_or(NOTHING)))
        .collect())
}

/// The rules of a resource, or `None` for a type that has no reader.
fn read(kind: &str, values: &Value, unknown: &Value) -> Result<Option<Vec<Rule>>, String> {
    let mut out = Vec::new();
    match kind {
        "aws_security_group" | "aws_default_security_group" => {
            for (block, marks) in inline_blocks(values, unknown, "ingress")? {
                out.push(aws_rule(
                    block,
                    marks,
                    &CIDRS,
                    "protocol",
                    "prefix_list_ids",
                )?);
            }
        }
        "aws_security_group_rule" => {
            if values["type"] != "egress" {
                out.push(aws_rule(
                    values,
                    unknown,
                    &CIDRS,
                    "protocol",
                    "prefix_list_ids",
                )?);
            }
        }
        "aws_vpc_security_group_ingress_rule" => {
            let cidrs = ["cidr_ipv4", "cidr_ipv6"];
            out.push(aws_rule(
                values,
                unknown,
                &cidrs,
                "ip_protocol",
                "prefix_list_id",
            )?);
        }
        "aws_network_acl" | "aws_default_network_acl" => {
            for (block, marks) in inline_blocks(values, unknown, "ingress")? {
                out.extend(acl_entry(block, marks, "action")?);
            }
        }
        "aws_network_acl_rule" => {
            if values["egress"] != Value::Bool(true) {
                out.extend(acl_entry(values, unknown, "rule_action")?);
            }
        }
        "azurerm_network_security_group" => {
            for (block, marks) in inline_blocks(values, unknown, "security_rule")? {
                out.extend(azure_rule(block, marks)?);
            }
        }
        "azurerm_network_security_rule" => out = azure_rule(values, unknown)?,
        "azurerm_redis_firewall_rule" => out = address_rule(values, unknown, "start_ip", "end_ip")?,
        "google_compute_firewall" => out = google_firewall(values, unknown)?,
        "google_sql_database_instance" => out = cloud_sql(values, unknown)?,
        "azurerm_firewall_nat_rule_collection" => {
            if lowered(&values["action"], "") != "snat" {
                nat_rules(values, unknown, &mut out)?;
            }
        }
        "azurerm_firewall_policy_rule_collection_group" => {
            for found in blocks_of(values, unknown, "nat_rule_collection")? {
                match found {
                    None => out.push(unreadable_block()),
                    Some((block, marks)) => nat_rules(block, marks, &mut out)?,
                }
            }
        }
        _ => {
            let database = kind
                .strip_prefix("azurerm_")
                .and_then(|k| k.strip_suffix("_firewall_rule"))
                .is_some_and(|name| DATABASE_RULES.contains(&name));
            if !database {
                return Ok(None);
            }
            out = address_rule(values, unknown, "start_ip_address", "end_ip_address")?;
        }
    }
    Ok(Some(out))
}

/// The name under which a type may hold its rules inline.
fn inline(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "aws_security_group"
        | "aws_default_security_group"
        | "aws_network_acl"
        | "aws_default_network_acl" => "ingress",
        "azurerm_network_security_group" => "security_rule",
        _ => return None,
    })
}

/// Why a rule fails, or nothing.
fn verdict(sources: Option<&[Value]>, ports: &Ports) -> Option<String> {
    if let Ports::Database = ports {
        return match sources {
            None => Some("its source is not known until apply".into()),
            Some(sources) => sources.first().map(|source| {
                format!(
                    "lets the whole internet ({}) reach the database",
                    py::string(source)
                )
            }),
        };
    }
    let open: Option<Vec<String>> =
        sources.map(|s| s.iter().filter(|s| anywhere(s)).map(py::string).collect());
    if open.as_ref().is_some_and(Vec::is_empty) {
        return None;
    }
    let listed: Option<Vec<i128>> = match ports {
        Ports::Unreadable => {
            let to = open
                .as_ref()
                .and_then(|o| o.first())
                .map_or("an unknown source", String::as_str);
            return Some(format!("open to {to} and its port range cannot be read"));
        }
        Ports::Ranges(ranges) => Some(
            PORTS
                .iter()
                .copied()
                .filter(|p| ranges.iter().any(|(low, high)| low <= p && p <= high))
                .collect(),
        ),
        Ports::Unknown | Ports::Database => None,
    };
    if listed.as_ref().is_some_and(Vec::is_empty) {
        return None;
    }
    let Some(open) = open else {
        let are = if listed.is_none() {
            " and ports are"
        } else {
            " is"
        };
        return Some(format!("its source{are} not known until apply"));
    };
    let first = open.first().map_or("", String::as_str);
    let Some(listed) = listed else {
        return Some(format!(
            "open to {first} and its ports are not known until apply"
        ));
    };
    let many = if listed.len() > 1 { "s" } else { "" };
    let ports: Vec<String> = listed.iter().map(i128::to_string).collect();
    Some(format!(
        "lets the whole internet ({first}) reach port{many} {}",
        ports.join(", ")
    ))
}

/// For each resource block of the configuration: the names it writes.
fn written(plan: &Plan) -> Result<HashMap<String, HashSet<&str>>, String> {
    let mut found = HashMap::new();
    for (prefix, module) in modules(plan.configuration())? {
        for r in items(&module["resources"], "\"resources\"")? {
            let names = map(&r["expressions"], "\"expressions\"")?
                .into_iter()
                .flat_map(|m| m.keys().map(String::as_str))
                .collect();
            let address = r["address"].as_str().unwrap_or_default();
            found.insert(format!("{prefix}{address}"), names);
        }
    }
    Ok(found)
}

/// A fault or note about one resource, or about several when it has no address.
pub type Said = (Option<String>, String);

/// (faults, notes).
pub fn check(
    resources: &[&Value],
    unknown: &HashMap<&str, &Value>,
    plan: &Plan,
    types: &[&str],
) -> Result<(Vec<Said>, Vec<Said>), String> {
    let (mut faults, mut notes, mut without) = (Vec::new(), Vec::new(), Vec::new());
    let names = written(plan)?;
    for r in resources {
        let kind = r["type"].as_str().unwrap_or_default();
        let address = r["address"].as_str().unwrap_or_default();
        let about = || Some(address.to_string());
        if UNCHECKED.contains(&kind) || NAT.contains(&kind) && !types.contains(&kind) {
            notes.push((
                about(),
                "this type is not checked by this control".to_string(),
            ));
        }
        if !types.contains(&kind) {
            continue;
        }
        let values = &r["values"];
        map(values, "\"values\"")?;
        let marks = unknown.get(address).copied().unwrap_or(NOTHING);
        map(marks, "\"after_unknown\"")?;
        if let Some(name) = inline(kind)
            && marks[name] == Value::Bool(true)
            && !truthy(&values[name])
        {
            // A group with no inline rules looks the same as this; only the configuration tells
            // them apart.
            let block = without_index(address);
            if names.get(&block).is_some_and(|n| n.contains(name)) {
                faults.push((
                    about(),
                    format!("its {name} rules are not known until apply"),
                ));
            } else {
                without.push(address);
            }
            continue;
        }
        let Some(rules) = read(kind, values, marks)? else {
            continue;
        };
        if NAT.contains(&kind)
            && (truthy(&values["network_rule_collection"])
                || marks["network_rule_collection"] == Value::Bool(true))
        {
            notes.push((
                about(),
                "its network rules are not checked, only the NAT rules that forward traffic in"
                    .to_string(),
            ));
        }
        for rule in rules {
            if let Some(why) = verdict(rule.sources.as_deref(), &rule.ports) {
                faults.push((about(), why));
            }
            if let Some(note) = rule.note
                && verdict(Some(&[json!("*")]), &rule.ports).is_some()
            {
                notes.push((about(), note.to_string()));
            }
        }
    }
    if !without.is_empty() {
        let text = format!(
            "these write no inline rules, or theirs are not known until apply: {}",
            without.join(", ")
        );
        notes.push((None, text));
    }
    Ok((faults, notes))
}
