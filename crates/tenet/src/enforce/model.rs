//! The checks that need only the design: the paths through it, and the borders it crosses.

use super::findings::{Element, Findings, Subject};
use super::{key, list, texts};
use crate::py::{self, listed, truthy};
use serde_json::{Value, json};

/// Every simple path from one node to another along the connections.
fn graph_paths(arch: &Value, from: &Value, to: &Value) -> Result<Vec<Vec<Value>>, String> {
    let mut edges = Vec::new();
    for relationship in list(arch, "relationships")? {
        let connects = &key(relationship, "relationship-type")?["connects"];
        if !connects.is_null() {
            let end = |side: &str| key(key(connects, side)?, "node");
            edges.push((end("source")?, end("destination")?));
        }
    }
    fn walk(
        edges: &[(&Value, &Value)],
        to: &Value,
        path: &mut Vec<Value>,
        out: &mut Vec<Vec<Value>>,
    ) -> Result<(), String> {
        let at = path.last().cloned().unwrap_or_default();
        if at == *to {
            out.push(path.clone());
            // Every path of a dense design is more than can be gone through.
            return if out.len() > 100_000 {
                Err("there are too many paths to go through".into())
            } else {
                Ok(())
            };
        }
        for (_, next) in edges.iter().filter(|(source, _)| **source == at) {
            if !path.contains(next) {
                path.push((*next).clone());
                walk(edges, to, path, out)?;
                path.pop();
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(&edges, to, &mut vec![from.clone()], &mut out)?;
    Ok(out)
}

pub fn paths_must_traverse(
    out: &mut Findings,
    arch: &Value,
    nodes: &[Value],
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    let (from, to) = (key(check, "from")?, key(check, "to")?);
    let types = texts(check, "must-pass-type")?;
    let ids = texts(check, "must-pass-id")?;
    let paths = graph_paths(arch, from, to)?;
    if paths.is_empty() {
        out.add(
            about,
            &format!(
                "no path {} -> {} in the model",
                py::string(from),
                py::string(to)
            ),
        );
    }
    for path in paths {
        let mut passed = Vec::new();
        for id in &path {
            if let Some(node) = nodes.iter().rev().find(|n| n["unique-id"] == *id) {
                passed.push(key(node, "node-type")?);
            }
        }
        let lacks_type = types
            .iter()
            .any(|t| !passed.iter().any(|p| p.as_str() == Some(t)));
        let lacks_id = ids
            .iter()
            .any(|i| !path.iter().any(|p| p.as_str() == Some(i)));
        if lacks_type || lacks_id {
            let names: Option<Vec<&str>> = path.iter().map(Value::as_str).collect();
            let names = names.ok_or("a node's unique-id must be text")?;
            out.add(
                about,
                &format!("path skips a required hop: {}", names.join(" -> ")),
            );
        }
    }
    Ok(())
}

/// A value tenet keeps in metadata, which CALM allows as one map or a list of them.
fn meta<'a>(element: &'a Value, name: &str) -> Option<&'a Value> {
    let held = &element["metadata"];
    match held {
        Value::Array(maps) => maps.iter().find_map(|m| m.get(name)),
        one => one.get(name),
    }
    .filter(|v| !v.is_null())
}

const ENCRYPTED: [&str; 10] = [
    "https", "tls", "mtls", "sftp", "ssh", "ldaps", "ftps", "amqps", "mqtts", "wss",
];
const CLEAR: [&str; 8] = [
    "http", "ftp", "ldap", "amqp", "mqtt", "ws", "telnet", "smtp",
];

/// Whether a connection's hop breaks the rule; none if that cannot be told.
fn broken(rule: &Value, hop: &Value, protocol: &Value) -> Result<Option<bool>, String> {
    let (start, end) = (key(hop, "from")?, key(hop, "to")?);
    let borders = truthy(key(hop, "borders")?);
    let is = |end: &Value, name: &str| key(end, name).map(truthy);
    Ok(match rule.as_str() {
        Some("non-production-to-production") => Some(
            is(start, "environment")?
                && !is(start, "production")?
                && !is(start, "shared")?
                && is(end, "production")?,
        ),
        Some("internet-to-dmz") => Some(*key(start, "zone")? == "internet" && !is(end, "dmz")?),
        Some("crossing-firewall") => Some(borders && !is(hop, "firewalls")?),
        _ if !borders => Some(false),
        _ => {
            let name = if truthy(protocol) {
                py::string(protocol).to_lowercase()
            } else {
                String::new()
            };
            if ENCRYPTED.contains(&name.as_str()) {
                Some(false)
            } else {
                CLEAR.contains(&name.as_str()).then_some(true)
            }
        }
    })
}

/// Judges one connection, or for a control of the whole design each of them.
pub fn zone_rule(
    out: &mut Findings,
    arch: &Value,
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    let message = key(check, "message")?;
    let about = Subject { message, ..about };
    if meta(arch, "tenet-zones").is_none() {
        out.skipped(about, "the design has no zones");
        return Ok(());
    }
    for relationship in list(arch, "relationships")? {
        let id = key(relationship, "unique-id")?;
        if !about.element.id.is_null() && about.element.id != *id {
            continue;
        }
        let protocol = &relationship["protocol"];
        for hop in listed(meta(relationship, "tenet-crossing")) {
            let verdict = broken(key(check, "rule")?, &hop, protocol)?;
            let connection = Element {
                kind: "relationship",
                id: id.clone(),
            };
            let about = Subject {
                element: &connection,
                ..about
            };
            let end = |side: &str| key(key(&hop, side)?, "id");
            let path = json!(format!(
                "{} -> {}",
                py::string(end("from")?),
                py::string(end("to")?)
            ));
            match verdict {
                Some(true) => out.add(about, &py::string(&path)),
                Some(false) => {}
                None => {
                    let protocol = if truthy(protocol) {
                        py::string(protocol)
                    } else {
                        "no protocol".into()
                    };
                    out.skipped(
                        about,
                        &format!("it cannot be told whether {protocol} is encrypted"),
                    );
                }
            }
        }
    }
    Ok(())
}
