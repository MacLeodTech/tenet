//! CALM's rules for patterns, with its names, words and paths.

use super::Output;
use super::model::truthy;
use super::rules::Found;
use super::walk::{
    At, below, children, field, get, is_minus_one, is_placeholder, pointer, select, text,
};
use serde_json::Value;

const NODE: &str = "/properties/unique-id/const";
const OPTIONS: &str = "/properties/relationship-type/properties/options";
const KEYWORDS: [&str; 2] = ["oneOf", "anyOf"];

/// Every value held under `key` at any depth, the pattern itself included.
fn anywhere<'a>(pattern: &'a Value, key: &str) -> Vec<At<'a>> {
    let root: At = (Vec::new(), pattern);
    std::iter::once(root.clone())
        .chain(below(&root))
        .filter_map(|at| get(&at, key))
        .collect()
}

/// `keys` from each of `from`, `*` standing for every child.
fn then<'a>(from: Vec<At<'a>>, keys: &[&str]) -> Vec<At<'a>> {
    keys.iter().fold(from, |found, key| {
        found
            .iter()
            .flat_map(|at| match *key {
                "*" => children(at),
                key => get(at, key).into_iter().collect(),
            })
            .collect()
    })
}

/// The places a pattern declares things of one kind: each entry, and each choice.
fn declarations<'a>(pattern: &'a Value, kind: &str) -> Vec<At<'a>> {
    let entries = select(pattern, &["properties", kind, "prefixItems", "*"]);
    let items = select(pattern, &["properties", kind, "items"]);
    let mut found = entries.clone();
    for base in [entries, items] {
        for keyword in KEYWORDS {
            found.extend(then(base.clone(), &[keyword, "*"]));
        }
    }
    found
}

fn declared_ids<'a>(pattern: &'a Value, kind: &str) -> Vec<At<'a>> {
    then(
        declarations(pattern, kind),
        &["properties", "unique-id", "const"],
    )
}

fn interface_ids(pattern: &Value) -> Vec<At<'_>> {
    then(
        declarations(pattern, "nodes"),
        &[
            "properties",
            "interfaces",
            "prefixItems",
            "*",
            "properties",
            "unique-id",
            "const",
        ],
    )
}

fn values<'a>(found: &[At<'a>]) -> Vec<&'a Value> {
    found.iter().map(|(_, v)| *v).collect()
}

/// Reports a string that is not a declared node.
fn declared_node(found: &mut Found, code: &'static str, at: Option<At>, ids: &[&Value]) {
    let Some((path, value)) = at else { return };
    if value.as_str().is_some_and(|s| !s.is_empty()) && !ids.contains(&value) {
        let message = format!(
            "'{}' does not refer to the unique-id of an existing node.",
            text(value)
        );
        found.error(code, &path, message);
    }
}

fn interfaces_on_node(pattern: &Value, (path, end): &At, found: &mut Found) {
    let code = "referenced-interfaces-defined-on-correct-node-in-pattern";
    let wanted = &end["interfaces"];
    if !truthy(wanted) {
        return;
    }
    let id = &end["node"];
    if !truthy(id) {
        found.error(
            code,
            path,
            "Invalid connects relationship - no node defined.",
        );
        return;
    }
    let node = declarations(pattern, "nodes")
        .into_iter()
        .find(|(_, d)| d.pointer(NODE) == Some(id));
    let Some(node) = node else { return };
    let has: Vec<&Value> = values(&then(
        vec![node],
        &[
            "properties",
            "interfaces",
            "prefixItems",
            "*",
            "properties",
            "unique-id",
            "const",
        ],
    ));
    if has.is_empty() {
        let message = format!(
            "Node with unique-id {} has no interfaces defined, expected interfaces [{}]",
            text(id),
            text(wanted)
        );
        found.error(code, path, message);
        return;
    }
    let mut seen: Vec<&Value> = Vec::new();
    for missing in wanted.as_array().into_iter().flatten() {
        if !has.contains(&missing) && !seen.contains(&missing) {
            seen.push(missing);
            let message = format!(
                "Referenced interface with ID '{}' was not defined on the node with ID '{}'.",
                text(missing),
                text(id)
            );
            found.error(code, path, message);
        }
    }
}

/// The entry, or the choice within it, that declares what a path points at.
struct Place {
    declaration: String,
    /// The entry whose alternatives this is one of, so that only one of them is ever built.
    group: String,
    alternative: bool,
    /// The order the things are built in.
    order: Vec<i64>,
}

fn place(path: &[String]) -> Place {
    let keyword = |i: usize| path.get(i).is_some_and(|k| KEYWORDS.contains(&k.as_str()));
    let (length, alternative) = match path.get(2).map(String::as_str) {
        Some("prefixItems") if keyword(4) => (6, true),
        Some("prefixItems") => (4, false),
        _ => (5, false),
    };
    let declaration = &path[..length.min(path.len())];
    let mut order = vec![i64::from(declaration.get(2).is_some_and(|k| k == "items"))];
    order.extend(declaration.iter().filter_map(|k| k.parse::<i64>().ok()));
    let group = if alternative {
        &declaration[..4]
    } else {
        declaration
    };
    Place {
        declaration: pointer(declaration),
        group: pointer(group),
        alternative,
        order,
    }
}

fn duplicates<'a>(matches: &[&At<'a>], seen: &mut Vec<&'a Value>, found: &mut Found) {
    for (path, id) in matches {
        if seen.contains(id) {
            let message = format!(
                "Duplicate unique-id detected. ID: {}, path: {}",
                text(id),
                pointer(path)
            );
            found.error("unique-ids-must-be-unique-in-pattern", path, message);
        } else {
            seen.push(id);
        }
    }
}

fn in_order(mut list: Vec<At<'_>>) -> Vec<At<'_>> {
    list.sort_by_cached_key(|(path, _)| place(path).order);
    list
}

fn unique(pattern: &Value, found: &mut Found) {
    let nodes = in_order(declared_ids(pattern, "nodes"));
    let relationships = in_order(declared_ids(pattern, "relationships"));
    let interfaces = in_order(interface_ids(pattern));
    let mut seen = Vec::new();
    duplicates(&nodes.iter().collect::<Vec<_>>(), &mut seen, found);
    duplicates(&relationships.iter().collect::<Vec<_>>(), &mut seen, found);

    // Interfaces that are alternatives to each other may share an id.
    let places: Vec<Place> = interfaces.iter().map(|(path, _)| place(path)).collect();
    let mut groups: Vec<&str> = places.iter().map(|p| p.group.as_str()).collect();
    groups.dedup();
    for (n, group) in groups.iter().enumerate() {
        if groups[..n].contains(group) {
            continue;
        }
        let of = |alternative: bool| {
            (0..interfaces.len())
                .filter(|i| places[*i].group == *group && places[*i].alternative == alternative)
                .collect::<Vec<_>>()
        };
        let (choices, fixed) = (of(true), of(false));
        duplicates(
            &fixed.iter().map(|i| &interfaces[*i]).collect::<Vec<_>>(),
            &mut seen,
            found,
        );
        let mut done: Vec<&str> = Vec::new();
        for i in &choices {
            let declaration = places[*i].declaration.as_str();
            if !done.contains(&declaration) {
                done.push(declaration);
                let same: Vec<&At> = choices
                    .iter()
                    .filter(|j| places[**j].declaration == declaration)
                    .map(|j| &interfaces[*j])
                    .collect();
                duplicates(&same, &mut seen.clone(), found);
            }
        }
        seen.extend(choices.iter().map(|i| interfaces[*i].1));
    }
}

/// Things a decision offers must themselves be declared as choices.
fn offered(pattern: &Value, options: &[At], found: &mut Found) {
    let prefix = then(options.to_vec(), &["prefixItems", "*"]);
    let all: Vec<At> = prefix
        .iter()
        .flat_map(|at| std::iter::once(at.clone()).chain(below(at)))
        .collect();
    for (kind, code) in [
        (
            "nodes",
            "nodes-referenced-in-pattern-decision-must-be-in-oneof-or-anyof-block",
        ),
        (
            "relationships",
            "relationships-referenced-in-pattern-decision-must-be-in-oneof-or-anyof-block",
        ),
    ] {
        let entries = select(pattern, &["properties", kind, "prefixItems", "*"]);
        let fixed = values(&then(entries, &["properties", "unique-id", "const"]));
        let choices: Vec<&Value> = values(&declared_ids(pattern, kind))[fixed.len()..].to_vec();
        for (path, id) in then(all.clone(), &[kind, "const", "*"]) {
            if id.is_string() && fixed.contains(&id) && !choices.contains(&id) {
                let message = format!(
                    "'{}' is part of a pattern option and must be defined in a oneOf or anyOf block.",
                    text(id)
                );
                found.error(code, &path, message);
            }
        }
    }
}

/// A list whose `maxItems` its fixed entries already fill can never offer the choice in `items`.
fn fits(pattern: &Value, found: &mut Found) {
    for kind in ["nodes", "relationships"] {
        let list = &pattern["properties"][kind];
        let offers = KEYWORDS
            .iter()
            .any(|k| list["items"][k].as_array().is_some_and(|a| !a.is_empty()));
        let positions = list["prefixItems"].as_array().map_or(0, Vec::len);
        let Some(max) = list.get("maxItems") else {
            continue;
        };
        let fitting = max
            .as_f64()
            .or_else(|| max.as_str().and_then(|s| s.parse().ok()));
        if offers && !fitting.is_some_and(|m| m > positions as f64) {
            let message = format!(
                "maxItems is {} and {positions} prefixItems entries already fill it, so no items member can ever be built. Raise maxItems or remove items.",
                text(max)
            );
            found.error(
                "pattern-items-must-fit-within-max-items",
                &["properties".into(), kind.into()],
                message,
            );
        }
    }
}

pub fn rules(pattern: &Value, out: &mut Vec<Output>) {
    // The rule engine would follow `$ref`, so CALM renames it first.
    let renamed: Value =
        serde_json::from_str(&pattern.to_string().replace("$ref", "ref")).unwrap_or(Value::Null);
    let pattern = &renamed;
    let before = out.len();
    let found = &mut Found(out);

    if let Some(properties) = pattern.get("properties") {
        for key in ["nodes", "relationships"] {
            if !truthy(&properties[key]) {
                let mut path = vec!["properties".to_string()];
                path.extend(properties.get(key).map(|_| key.to_string()));
                let message = "Should have nodes and relationships as top level properties on the CALM document";
                found.error("pattern-has-nodes-relationships", &path, message);
            }
        }
    }
    for (path, value) in below(&(Vec::new(), pattern)) {
        if !truthy(value) {
            let message = "All properties must be set to a nonempty, nonzero value.";
            found.error("pattern-has-no-empty-properties", &path, message);
        }
        if is_minus_one(value) {
            let message = "Numerical placeholder (-1) detected in architecture.";
            found.warning(
                "pattern-has-no-placeholder-properties-numerical",
                &path,
                message,
            );
        }
        if is_placeholder(value, "") {
            let message = "String placeholder detected in architecture.";
            found.warning(
                "pattern-has-no-placeholder-properties-string",
                &path,
                message,
            );
        }
    }

    let ids = values(&declared_ids(pattern, "nodes"));
    for at in then(anywhere(pattern, "connects"), &["source", "node"]) {
        declared_node(
            found,
            "connects-relationship-references-existing-nodes-in-pattern",
            Some(at),
            &ids,
        );
    }
    let kinds = anywhere(pattern, "relationship-type");
    let deep: Vec<At> = kinds
        .iter()
        .flat_map(|at| std::iter::once(at.clone()).chain(below(at)))
        .collect();
    let grouped = then(deep.clone(), &["nodes", "*"]);
    for at in grouped {
        declared_node(
            found,
            "group-relationship-references-existing-nodes-in-pattern",
            Some(at),
            &ids,
        );
    }
    for at in then(deep, &["nodes", "const", "*"]) {
        let code = "group-relationship-with-const-nodes-references-existing-nodes-in-pattern";
        declared_node(found, code, Some(at), &ids);
    }
    for (path, value) in anywhere(pattern, "type") {
        if value.as_str().is_some_and(|s| s.contains("boolean")) {
            let message = "Boolean property detected. Booleans should ideally be avoided as they are closed for extension; have you considered using an enum instead?";
            found.warning("avoid-boolean-properties", &path, message);
        }
    }
    for at in then(kinds.clone(), &["*", "*"]) {
        for name in ["actor", "container"] {
            declared_node(
                found,
                "relationship-references-existing-nodes-in-pattern",
                field(&at, name),
                &ids,
            );
        }
    }
    let interfaces = values(&then(
        anywhere(pattern, "interfaces"),
        &["prefixItems", "*", "properties", "unique-id", "const"],
    ));
    let ends = then(kinds.clone(), &["const", "connects", "*"]);
    for (path, value) in then(ends.clone(), &["interfaces", "*"]) {
        if truthy(value) && !interfaces.contains(&value) {
            let message = format!(
                "'{}' does not refer to the unique-id of an existing interface.",
                text(value)
            );
            found.error("referenced-interfaces-defined-in-pattern", &path, message);
        }
    }
    for end in &ends {
        if truthy(end.1) {
            interfaces_on_node(pattern, end, found);
        }
    }

    let mentioned: Vec<&Value> = kinds
        .iter()
        .flat_map(below)
        .map(|(_, v)| v)
        .filter(|v| v.is_string())
        .collect();
    for (path, id) in declared_ids(pattern, "nodes") {
        if !mentioned.contains(&id) {
            let message = format!(
                "Node with ID '{}' is not referenced by any relationships.",
                text(id)
            );
            found.warning("pattern-nodes-must-be-referenced", &path, message);
        }
    }
    unique(pattern, found);

    let options = then(kinds, &["properties", "options"]);
    offered(pattern, &options, found);
    for (path, item) in then(options.clone(), &["prefixItems", "*"]) {
        let Some(map) = item.as_object() else {
            continue;
        };
        let message = match KEYWORDS.iter().filter(|k| map.contains_key(**k)).count() {
            0 => "At least one of \"oneOf\" or \"anyOf\" must be defined",
            1 => continue,
            _ => "Just one of \"oneOf\" and \"anyOf\" must be defined",
        };
        found.error(
            "pattern-option-relationship-must-only-have-oneof-or-anyof-items",
            &path,
            message,
        );
    }
    for kind in ["nodes", "relationships"] {
        let mut sites = select(pattern, &["properties", kind, "prefixItems", "*"]);
        sites.extend(select(pattern, &["properties", kind, "items"]));
        for (path, site) in sites {
            if KEYWORDS.iter().all(|k| truthy(&site[k])) {
                let message = "A choice declares both 'oneOf' and 'anyOf'. An element must satisfy both, so some alternatives can never be selected. Declare one keyword.";
                found.error("pattern-choice-must-declare-one-keyword", &path, message);
            }
        }
    }
    fits(pattern, found);
    for keyword in KEYWORDS {
        for (path, relationship) in select(
            pattern,
            &["properties", "relationships", "items", keyword, "*"],
        ) {
            if relationship.pointer(OPTIONS).is_some() {
                let id = relationship
                    .pointer(NODE)
                    .map_or_else(|| "unknown".to_string(), text);
                let message = format!(
                    "The decision '{id}' is declared in items. Declare a decision in relationships prefixItems, so that an answer can decline it."
                );
                found.error(
                    "pattern-decision-must-be-declared-in-prefix-items",
                    &path,
                    message,
                );
            }
        }
    }
    for at in &options {
        if let Some((path, value)) = field(at, "items")
            && truthy(value)
        {
            let message = "Declare decision options in options prefixItems. calm generate reads prefixItems only, so an options block declared in items is never built.";
            found.error(
                "pattern-decision-options-must-be-declared-in-prefix-items",
                &path,
                message,
            );
        }
    }
    for (path, list) in then(options, &["prefixItems"]) {
        let length = match list {
            Value::Array(list) => Some(list.len() as f64),
            Value::Object(map) => Some(map.len() as f64),
            Value::String(s) => Some(s.chars().count() as f64),
            other => other.as_f64(),
        };
        if length.is_some_and(|l| l > 1.0) {
            let message = "\"prefixItems\" property must be shorter than 1";
            found.error(
                "pattern-option-relationship-must-have-max-one-item",
                &path,
                message,
            );
        }
    }
    for output in &mut out[before..] {
        output.source = "pattern";
    }
}
