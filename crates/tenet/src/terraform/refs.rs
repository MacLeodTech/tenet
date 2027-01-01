//! The helpers of `tools/access.py` that read a plan's addresses and what its configuration
//! refers to.

use super::follow::{self, Modules, Target};
use super::{Plan, items, map, modules, text};
use crate::design::truthy;
use fancy_regex::Regex;
use indexmap::IndexMap;
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};
use std::path::Path;
use std::sync::LazyLock;

/// A count or `for_each` key in an address.
pub const INDEX: &str = r#"\[(?:\d+|"(?:\\.|[^"\\])*")\]"#;

pub fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a pattern of ours")
}

static ONE_INDEX: LazyLock<Regex> = LazyLock::new(|| regex(INDEX));
static LAST_INDEX: LazyLock<Regex> = LazyLock::new(|| regex(&format!("{INDEX}$")));
static IN_MODULE: LazyLock<Regex> =
    LazyLock::new(|| regex(&format!(r"^(?:module\.[^.\[]+(?:{INDEX})?\.)*")));
static STEP: LazyLock<Regex> = LazyLock::new(|| regex(&format!(r"module\.([^.\[]+)({INDEX})?\.")));
static INDEXED_MODULE: LazyLock<Regex> =
    LazyLock::new(|| regex(&format!(r"module\.([^.\[]+)({INDEX})")));
pub static GRANTS: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"iam_role_policy|iam_policy_attachment$|_iam_member$|_iam_binding$|role_assignment$")
});
pub static IDENTITIES: LazyLock<Regex> =
    LazyLock::new(|| regex(r"iam_role$|service_account$|assigned_identity$"));

pub fn found(pattern: &Regex, text: &str) -> bool {
    pattern.is_match(text).unwrap_or(false)
}

/// The key inside `[...]`: a number or a text.
fn key_in(index: &str) -> Value {
    let inside = &index[1..index.len() - 1];
    crate::py::json(inside).unwrap_or_else(|_| inside.into())
}

/// The resource block of an address: without its own key. A module's index stays.
pub fn block_of(address: &str) -> String {
    LAST_INDEX.replace(address, "").into_owned()
}

pub fn unindexed(address: &str) -> String {
    ONE_INDEX.replace_all(address, "").into_owned()
}

/// The module part of an address, its indexes included.
pub fn in_module(block: &str) -> &str {
    IN_MODULE
        .find(block)
        .ok()
        .flatten()
        .map_or("", |m| m.as_str())
}

/// Each module step of an address: its name and its index.
pub fn steps(address: &str) -> Vec<(&str, Option<&str>)> {
    STEP.captures_iter(address)
        .filter_map(Result::ok)
        .map(|c| {
            (
                c.get(1).map_or("", |m| m.as_str()),
                c.get(2).map(|m| m.as_str()),
            )
        })
        .collect()
}

/// Whether two addresses are in the same instance of every module they share.
pub fn agrees(a: &str, b: &str) -> bool {
    for (x, y) in steps(a).into_iter().zip(steps(b)) {
        if x.0 != y.0 {
            break; // the paths part here, so nothing further down is shared
        }
        if x.1 != y.1 {
            return false;
        }
    }
    true
}

/// The count or `for_each` key of an instance address.
pub fn key_of(address: &str) -> Option<Value> {
    LAST_INDEX
        .find(address)
        .ok()
        .flatten()
        .map(|m| key_in(m.as_str()))
}

/// Whether a reference, followed to another module, can mean these two instances.
pub fn fits(holder: &str, target: &str, reference: &str) -> bool {
    let Some(reference) = reference.strip_prefix('@') else {
        return true;
    };
    let mut own = reference.split('|');
    let address = own.next().unwrap_or_default();
    let named = |instance: &str, name: &str, index: &str| {
        INDEXED_MODULE
            .captures_iter(instance)
            .filter_map(Result::ok)
            .filter(|c| c.get(1).is_some_and(|m| m.as_str() == name))
            .all(|c| c.get(2).is_some_and(|m| m.as_str() == index))
    };
    let shared = INDEXED_MODULE
        .captures_iter(address)
        .filter_map(Result::ok)
        .all(|c| {
            let part = |i| c.get(i).map_or("", |m| m.as_str());
            named(target, part(1), part(2))
        });
    shared
        && own.all(|pair| {
            let (name, key) = pair.split_once('=').unwrap_or((pair, ""));
            named(holder, name, &format!("[{key}]"))
        })
}

pub fn block_named(prefix: &str, reference: &str) -> String {
    if let Some(followed) = reference.strip_prefix('@') {
        return unindexed(followed.split('|').next().unwrap_or_default());
    }
    let plain = unindexed(reference);
    let pieces: Vec<&str> = plain.split('.').collect();
    let take = if pieces[0] == "data" { 3 } else { 2 };
    format!("{prefix}{}", pieces[..take.min(pieces.len())].join("."))
}

/// The count or `for_each` keys the references name an instance of this block by.
pub fn picked(written: &[String], block: &str) -> Vec<Value> {
    let block = unindexed(block);
    let inside = &block[in_module(&block).len()..];
    let mut keys = Vec::new();
    for reference in written {
        // No pattern is made of the name: it is the plan's, of any length.
        let rest = reference.strip_prefix(inside);
        if let Some(index) = rest.and_then(|r| ONE_INDEX.find(r).ok().flatten())
            && index.start() == 0
        {
            keys.push(key_in(index.as_str()));
        }
    }
    for reference in written {
        if let Some(followed) = reference.strip_prefix('@')
            && block_named("", reference) == block
            && let Some(key) = key_of(followed.split('|').next().unwrap_or_default())
        {
            keys.push(key);
        }
    }
    keys
}

/// Every reference an expression of the configuration writes, at any depth.
pub fn every_reference(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    collect(value, &[], &mut out);
    out
}

/// The same, leaving out what is held under these names.
fn collect(value: &Value, without: &[&str], out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            if !without.contains(&"references") {
                let listed = map.get("references").and_then(Value::as_array);
                out.extend(
                    listed
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_string),
                );
            }
            for (key, inner) in map {
                if key != "references" && !without.contains(&key.as_str()) {
                    collect(inner, without, out);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|i| collect(i, without, out)),
        _ => {}
    }
}

/// A resource block of the configuration: the references each of its arguments writes.
#[derive(Clone, Debug)]
pub struct Block {
    pub prefix: String,
    pub kind: String,
    pub named: IndexMap<String, Vec<String>>,
}

pub type Configuration = IndexMap<String, Block>;

/// Python stops at a reference that is no name. Left out here, what it should have named would go unjudged.
fn names_only(value: &Value) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                let wrong = match inner {
                    Value::Array(found) => !found.iter().all(Value::is_string),
                    Value::Number(_) | Value::Bool(_) => truthy(inner),
                    _ => false,
                };
                if key == "references" && wrong {
                    return Err("\"references\" of the plan are not a list of names".into());
                }
                names_only(inner)?;
            }
        }
        Value::Array(items) => items.iter().try_for_each(names_only)?,
        _ => {}
    }
    Ok(())
}

/// For each resource block, the references of each argument. Data sources are left out, but for
/// the types named.
pub fn arguments(plan: &Plan, data: &[&str], drop: &[&str]) -> Result<Configuration, String> {
    names_only(plan.configuration())?;
    let mut found = Configuration::new();
    for (prefix, module) in modules(plan.configuration())? {
        for r in items(&module["resources"], "\"resources\"")? {
            let address = text(&r["address"], "a resource's \"address\"")?;
            let kind = match r["type"].as_str() {
                Some(kind) if !kind.is_empty() => kind,
                _ => address.split('.').next().unwrap_or_default(),
            };
            let is_data = r["mode"] == "data";
            if is_data && !data.contains(&kind) {
                continue;
            }
            // A policy document's condition names what limits a statement, not what it is
            // granted on.
            let mut left_out = drop.to_vec();
            if is_data {
                left_out.push("condition");
            }
            let left_out = left_out.as_slice();
            let mut named = IndexMap::new();
            for (argument, expression) in map(&r["expressions"], "\"expressions\"")?
                .into_iter()
                .flatten()
            {
                if !left_out.contains(&argument.as_str()) {
                    let mut references = Vec::new();
                    collect(expression, left_out, &mut references);
                    named.insert(argument.clone(), references);
                }
            }
            for key in ["for_each_expression", "count_expression"] {
                named.insert(format!("({key})"), every_reference(&r[key]));
            }
            let block = Block {
                prefix: prefix.clone(),
                kind: kind.to_string(),
                named,
            };
            found.insert(format!("{prefix}{address}"), block);
        }
    }
    Ok(found)
}

fn address(target: &Target) -> String {
    let mut block = target.block.clone();
    for (name, value) in &target.keys {
        if !name.starts_with('<') {
            let module = format!("module.{name}.");
            let keyed = format!("module.{name}[{}].", crate::py::dumps(value, None));
            block = block.replace(&module, &keyed);
        }
    }
    if let Some(key) = &target.key {
        block += &format!("[{}]", crate::py::dumps(key, None));
    }
    let own: String = target
        .keys
        .iter()
        .filter_map(|(name, value)| {
            let name = name.strip_prefix('<')?;
            Some(format!("|{name}={}", crate::py::dumps(value, None)))
        })
        .collect();
    format!("@{block}{own}")
}

const BY_INSTANCE: [&str; 2] = ["each.", "count."];

pub fn by_instance(reference: &str) -> bool {
    BY_INSTANCE.iter().any(|p| reference.starts_with(p))
}

/// The `each.` and `count.` a module call, or one above it, writes into a variable.
fn passed_by(
    modules: &Modules,
    prefix: &str,
    name: &str,
    seen: &mut HashSet<(String, String)>,
    out: &mut Vec<String>,
) {
    let Some((parent, call)) = modules.calls.get(prefix) else {
        return;
    };
    // One variable says the same however it is reached, and there are many ways up.
    if !seen.insert((prefix.to_string(), name.to_string())) || !modules.step() {
        return;
    }
    for inner in every_reference(&call["expressions"][name]) {
        if by_instance(&inner) {
            out.push(format!("@{inner}"));
        } else if inner.starts_with("var.")
            && modules.calls.contains_key(parent)
            && let Some(outer) = follow::tokens(&inner).get(1)
        {
            passed_by(modules, parent, &outer.text(), seen, out);
        }
    }
}

/// Whether a reference picks an entry of what it names, but not one the configuration tells apart.
fn unclear(reference: &str, found: &[Target], instanced: bool) -> bool {
    let path = follow::tokens(reference);
    let Some(head) = path.first().map(|t| t.text()) else {
        return false;
    };
    if !["var", "module", "local"].contains(&head.as_str()) {
        return false; // a resource or a data source is named itself
    }
    let start = match head.as_str() {
        "module" if path.len() > 2 && path[2].index => 4,
        "module" => 3,
        _ => 2,
    };
    let rest = path.get(start..).unwrap_or_default();
    let several = found.iter().any(|t| Some(t) != found.first());
    if several && (instanced || rest.iter().any(|t| t.index && t.value.is_null())) {
        return true;
    }
    if head == "local" {
        return false; // a local's own keys are followed exactly
    }
    !rest.is_empty()
        && (several || rest.iter().any(|t| t.index) && found.iter().any(|t| t.key.is_none()))
}

/// The references a variable is filled with, up through the module calls: (module, one of them,
/// all of those beside it). Any other reference is its own.
fn behind(
    modules: &Modules,
    prefix: &str,
    reference: &str,
    beside: &[String],
    seen: &mut HashSet<(String, String)>,
    out: &mut Vec<(String, String, Vec<String>)>,
) {
    let path = follow::tokens(reference);
    let call = modules.calls.get(prefix);
    match call {
        Some((parent, call)) if path.len() >= 2 && path[0].text() == "var" => {
            if !seen.insert((prefix.to_string(), path[1].text())) || !modules.step() {
                return;
            }
            let written = every_reference(&call["expressions"][path[1].text().as_str()]);
            for inner in follow::most_specific(&written) {
                if !by_instance(&inner) {
                    behind(modules, parent, &inner, &written, seen, out);
                }
            }
        }
        _ => out.push((prefix.to_string(), reference.to_string(), beside.to_vec())),
    }
}

/// The configuration with `@address` beside each variable, module output or local that was
/// followed to a block, and what could not be followed for a grant.
pub fn traced(
    plan: &Plan,
    configuration: &Configuration,
    tf_dir: Option<&Path>,
) -> Result<(Configuration, Vec<String>), String> {
    let modules = Modules::new(plan, tf_dir)?;
    let mut lost = BTreeSet::new();
    let mut out = Configuration::new();
    for (block, entry) in configuration {
        let prefix = &entry.prefix;
        let mut unfollowed = BTreeSet::new();
        let mut named = IndexMap::new();
        for (argument, references) in &entry.named {
            let mut found = Vec::new();
            for reference in follow::most_specific(references) {
                let head = reference.split('.').next().unwrap_or_default();
                if !["var", "module", "local"].contains(&head) {
                    continue;
                }
                let leads_to = |at: &str, reference: &str, lost: &mut BTreeSet<String>| {
                    let mut targets = modules.follow(at, reference, lost);
                    targets.retain(|t| t.block != *block && configuration.contains_key(&t.block));
                    targets
                };
                let targets = leads_to(prefix, &reference, &mut unfollowed);
                let mut sources = Vec::new();
                let mut seen = HashSet::new();
                behind(
                    &modules,
                    prefix,
                    &reference,
                    references,
                    &mut seen,
                    &mut sources,
                );
                let hidden = sources.iter().any(|(at, inner, beside)| {
                    let found = leads_to(at, inner, &mut BTreeSet::new());
                    unclear(inner, &found, beside.iter().any(|r| by_instance(r)))
                });
                let path = follow::tokens(&reference);
                if hidden {
                    let names: Vec<String> =
                        path.iter().filter(|t| !t.index).map(|t| t.text()).collect();
                    let name = format!("{prefix}{}", names.join("."));
                    let identity = targets.iter().any(|t| {
                        configuration
                            .get(&t.block)
                            .is_some_and(|b| self::found(&IDENTITIES, &b.kind))
                    });
                    if identity {
                        lost.insert(name.clone());
                    }
                    unfollowed.insert(name);
                } else {
                    found.extend(targets.iter().map(address));
                }
                // A variable the module call fills per instance still picks by instance.
                if path.len() > 1 && path[0].text() == "var" && modules.calls.contains_key(prefix) {
                    let mut seen = HashSet::new();
                    passed_by(&modules, prefix, &path[1].text(), &mut seen, &mut found);
                }
            }
            let mut seen = HashSet::new();
            found.retain(|f| seen.insert(f.clone()));
            let mut all = references.clone();
            all.extend(found);
            named.insert(argument.clone(), all);
        }
        if self::found(&GRANTS, &entry.kind) {
            lost.extend(unfollowed);
        }
        out.insert(
            block.clone(),
            Block {
                prefix: prefix.clone(),
                kind: entry.kind.clone(),
                named,
            },
        );
    }
    modules.check_spent()?;
    let mut notes = modules.problems.clone();
    if !lost.is_empty() {
        let hint = if tf_dir.is_none() && lost.iter().any(|n| n.contains("local.")) {
            "; give --tf-dir to read locals"
        } else {
            ""
        };
        let lost: Vec<String> = lost.into_iter().collect();
        notes.push(format!("not followed in grants: {}{hint}", lost.join(", ")));
    }
    Ok((out, notes))
}
