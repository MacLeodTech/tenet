//! CALM's rules for architectures, with its names, words and paths.

use super::model::truthy;
use super::walk::{
    self, At, below, children, get, is_minus_one, is_placeholder, pointer, select, text,
};
use super::{Output, Severity};
use serde_json::Value;

/// Collects what the rules find, one of each.
pub struct Found<'a>(pub &'a mut Vec<Output>);

impl Found<'_> {
    pub fn add(
        &mut self,
        severity: Severity,
        code: &'static str,
        path: &[String],
        message: impl Into<String>,
    ) {
        let mut output = Output::error(code, message, pointer(path));
        output.severity = severity;
        if !self
            .0
            .iter()
            .any(|o| o.code == code && o.path == output.path && o.message == output.message)
        {
            self.0.push(output);
        }
    }

    pub fn error(&mut self, code: &'static str, path: &[String], message: impl Into<String>) {
        self.add(Severity::Error, code, path, message);
    }

    pub fn warning(&mut self, code: &'static str, path: &[String], message: impl Into<String>) {
        self.add(Severity::Warning, code, path, message);
    }
}

/// The values of every `key` of a list of things, such as each node's `unique-id`.
fn all<'a>(root: &'a Value, keys: &[&str]) -> Vec<&'a Value> {
    select(root, keys).into_iter().map(|(_, v)| v).collect()
}

/// Reports a value that is not one of the `ids`; an empty or missing one is left to other rules.
fn known(found: &mut Found, code: &'static str, at: Option<At>, ids: &[&Value], what: &str) {
    let Some((path, value)) = at else { return };
    if truthy(value) && !ids.contains(&value) {
        let message = format!(
            "'{}' does not refer to the unique-id of an existing {what}.",
            text(value)
        );
        found.error(code, &path, message);
    }
}

fn placeholders(arch: &Value, found: &mut Found) {
    for (path, value) in below(&(Vec::new(), arch)) {
        if value.as_str() == Some("") {
            let message = "All properties must be set to a nonempty value.";
            found.error(
                "architecture-has-no-empty-string-properties",
                &path,
                message,
            );
        }
        if is_minus_one(value) {
            let message = "Numerical placeholder (-1) detected in architecture.";
            found.warning(
                "architecture-has-no-placeholder-properties-numerical",
                &path,
                message,
            );
        }
        if is_placeholder(value, "") {
            let message = "String placeholder detected in architecture.";
            found.warning(
                "architecture-has-no-placeholder-properties-string",
                &path,
                message,
            );
        }
        if is_placeholder(value, "BOOLEAN_") {
            let message = "Boolean placeholder detected in architecture.";
            found.warning(
                "architecture-has-no-placeholder-properties-boolean",
                &path,
                message,
            );
        }
    }
}

/// Which interfaces a connection names at one end must be on the node at that end.
pub fn interfaces_on_node(arch: &Value, end: &At, code: &'static str, found: &mut Found) {
    let (path, value) = end;
    let mut wanted: Vec<&Value> = Vec::new();
    for interface in value["interfaces"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(value.get("interface").filter(|v| v.is_string()))
    {
        if !wanted.contains(&interface) {
            wanted.push(interface);
        }
    }
    if wanted.is_empty() {
        return;
    }
    let node_id = &value["node"];
    if !truthy(node_id) {
        found.error(
            code,
            path,
            "Invalid connects relationship - no node defined.",
        );
        return;
    }
    let Some((_, node)) = select(arch, &["nodes", "*"])
        .into_iter()
        .find(|(_, n)| n.get("unique-id") == Some(node_id))
    else {
        return;
    };
    let has = all(node, &["interfaces", "*", "unique-id"]);
    if has.is_empty() {
        let names = wanted.iter().map(|w| text(w)).collect::<Vec<_>>().join(",");
        let message = format!(
            "Node with unique-id {} has no interfaces defined, expected interfaces [{names}].",
            text(node_id)
        );
        found.error(code, path, message);
        return;
    }
    for missing in wanted.into_iter().filter(|w| !has.contains(w)) {
        let message = format!(
            "Referenced interface with ID '{}' was not defined on the node with ID '{}'.",
            text(missing),
            text(node_id)
        );
        found.error(code, path, message);
    }
}

fn unique(arch: &Value, found: &mut Found) {
    let mut seen: Vec<&Value> = Vec::new();
    let lists: [&[&str]; 3] = [
        &["nodes", "*", "unique-id"],
        &["relationships", "*", "unique-id"],
        &["nodes", "*", "interfaces", "*", "unique-id"],
    ];
    for keys in lists {
        for (path, id) in select(arch, keys) {
            if seen.contains(&id) {
                let message = format!(
                    "Duplicate unique-id detected. ID: {}, path: {}",
                    text(id),
                    pointer(&path)
                );
                found.error("unique-ids-must-be-unique-in-architecture", &path, message);
            } else {
                seen.push(id);
            }
        }
    }
}

pub fn architecture(arch: &Value, out: &mut Vec<Output>) {
    let found = &mut Found(out);
    for key in ["nodes", "relationships"] {
        if !truthy(&arch[key]) {
            let path: Vec<String> = arch.get(key).map(|_| key.to_string()).into_iter().collect();
            let message =
                "Should have nodes and relationships as top level properties on the CALM document";
            found.error("architecture-has-nodes-relationships", &path, message);
        }
    }
    placeholders(arch, found);

    let nodes = all(arch, &["nodes", "*", "unique-id"]);
    let interfaces = all(arch, &["nodes", "*", "interfaces", "*", "unique-id"]);
    let relationships = all(arch, &["relationships", "*", "unique-id"]);
    for kind in select(arch, &["relationships", "*", "relationship-type", "*"]) {
        for name in ["actor", "container"] {
            known(
                found,
                "relationship-references-existing-nodes-in-architecture",
                walk::field(&kind, name),
                &nodes,
                "node",
            );
        }
        for node in get(&kind, "nodes").iter().flat_map(children) {
            known(
                found,
                "composition-relationships-reference-existing-nodes-in-architecture",
                Some(node),
                &nodes,
                "node",
            );
        }
    }
    for end in select(
        arch,
        &["relationships", "*", "relationship-type", "connects", "*"],
    ) {
        known(
            found,
            "connects-relationship-references-existing-nodes-in-architecture",
            walk::field(&end, "node"),
            &nodes,
            "node",
        );
        for interface in get(&end, "interfaces").iter().flat_map(children) {
            known(
                found,
                "referenced-interfaces-defined-in-architecture",
                Some(interface),
                &interfaces,
                "interface",
            );
        }
        if truthy(end.1) {
            interfaces_on_node(
                arch,
                &end,
                "referenced-interfaces-defined-on-correct-node-in-architecture",
                found,
            );
        }
    }
    for kind in ["composed-of", "deployed-in"] {
        for holder in select(arch, &["relationships", "*", "relationship-type", kind]) {
            let Some(at) = walk::field(&holder, "container") else {
                continue;
            };
            let actor = all(arch, &["nodes", "*"])
                .iter()
                .any(|n| n["node-type"] == "actor" && n.get("unique-id") == Some(at.1));
            if truthy(at.1) && actor {
                let message = format!(
                    "'{}' is an actor and cannot be the container of a composed-of or deployed-in relationship.",
                    text(at.1)
                );
                found.error(
                    "containers-must-not-be-actors-in-architecture",
                    &at.0,
                    message,
                );
            }
        }
    }
    let mentioned: Vec<&Value> = select(arch, &["relationships", "*", "relationship-type"])
        .iter()
        .flat_map(below)
        .map(|(_, v)| v)
        .filter(|v| v.is_string())
        .collect();
    for (path, id) in select(arch, &["nodes", "*", "unique-id"]) {
        if !mentioned.contains(&id) {
            let message = format!(
                "Node with ID '{}' is not referenced by any relationships.",
                text(id)
            );
            found.warning("architecture-nodes-must-be-referenced", &path, message);
        }
    }
    unique(arch, found);
    for transition in select(arch, &["flows", "*", "transitions", "*"]) {
        let code = "flow-transitions-references-existing-relationship-in-architecture";
        known(
            found,
            code,
            walk::field(&transition, "relationship-unique-id"),
            &relationships,
            "relationship",
        );
    }
}
