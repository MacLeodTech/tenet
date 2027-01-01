//! AWS security group rules (`access.py`, `Groups` and `allowed_in`): which groups a resource is
//! in, and which rules let one group into another.

use super::grants::ATTACHES;
use super::network::iterated;
use super::{Allowed, Holders, expressions_of};
use crate::py::{self, truthy};
use crate::terraform::refs::{self, block_named, every_reference, in_module, picked, unindexed};
use crate::terraform::{Plan, Resources};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// Arguments, at any depth, that list the security groups a resource is in.
const GROUP_ARGUMENTS: [&str; 3] = [
    "vpc_security_group_ids",
    "security_group_ids",
    "security_groups",
];
const GROUP: &str = "aws_security_group";
const INGRESS_RULE: &str = "aws_vpc_security_group_ingress_rule";
const OLD_RULE: &str = "aws_security_group_rule";
const INDIRECT: [&str; 5] = ["each.", "count.", "var.", "local.", "module."];

static NOTHING: Value = Value::Null;

fn indirect(reference: &str) -> bool {
    INDIRECT.iter().any(|p| reference.starts_with(p))
}

/// Each argument of one of these names, at any depth of a resource's values or expressions.
fn nested<'v>(value: &'v Value, names: &[&str], out: &mut Vec<&'v Value>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                if names.contains(&key.as_str()) {
                    out.push(inner);
                } else if key != "ingress" {
                    // A group's rules, not its membership.
                    nested(inner, names, out);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|i| nested(i, names, out)),
        _ => {}
    }
}

/// (Rule address, source groups, destination groups). An end that cannot be told is none.
type Rule = (String, Option<BTreeSet<String>>, Option<BTreeSet<String>>);

/// Which security groups a resource names: by id where the plan knows it, else by the
/// configuration.
struct Groups<'a> {
    resources: &'a Resources<'a>,
    written: HashMap<String, &'a Value>,
    /// Security groups by their block without keys.
    instances: HashMap<String, Vec<&'a str>>,
    /// Every resource by its block without keys.
    blocks: HashMap<String, Vec<&'a str>>,
    by_id: HashMap<&'a str, &'a str>,
}

impl<'a> Groups<'a> {
    fn new(plan: &'a Plan, resources: &'a Resources<'a>) -> Result<Groups<'a>, String> {
        let mut groups = Groups {
            resources,
            written: expressions_of(plan)?,
            instances: HashMap::new(),
            blocks: HashMap::new(),
            by_id: HashMap::new(),
        };
        for (address, resource) in resources {
            groups
                .blocks
                .entry(unindexed(address))
                .or_default()
                .push(address);
            if resource.kind != GROUP {
                continue;
            }
            groups
                .instances
                .entry(unindexed(address))
                .or_default()
                .push(address);
            let id = &resource.values["id"];
            if truthy(id) && (id.is_array() || id.is_object()) {
                return Err("a security group's id is a list or a map".into());
            }
            if let Some(id) = id.as_str()
                && !id.is_empty()
            {
                groups.by_id.insert(id, address);
            }
        }
        Ok(groups)
    }

    fn written(&self, address: &str) -> &'a Value {
        self.written
            .get(&unindexed(address))
            .copied()
            .unwrap_or(&NOTHING)
    }

    /// The groups an argument of the resource at `owner` names, or none when that cannot be told.
    fn named(&self, owner: &str, value: &Value, references: &[String]) -> Option<BTreeSet<String>> {
        let values = match value {
            Value::Array(items) => items.as_slice(),
            one => std::slice::from_ref(one),
        };
        if !values.is_empty() && values.iter().all(|v| v.is_string() && truthy(v)) {
            let all = values.iter().filter_map(Value::as_str);
            return Some(
                all.map(|v| self.by_id.get(v).copied().unwrap_or(v).to_string())
                    .collect(),
            );
        }
        let prefix = in_module(owner);
        let mut found = BTreeSet::new();
        for reference in references {
            if indirect(reference) {
                return None;
            }
            if !reference
                .strip_prefix(GROUP)
                .is_some_and(|r| r.starts_with('.'))
            {
                continue;
            }
            let block = block_named(prefix, reference);
            let all: Vec<&str> = self
                .instances
                .get(&unindexed(&block))
                .into_iter()
                .flatten()
                .copied()
                .filter(|a| in_module(a) == prefix)
                .collect();
            let keys: HashSet<String> = picked(references, &block).iter().map(py::hashed).collect();
            // A reference to the block as a whole, beside one to an instance, is how the plan
            // writes a key.
            if keys.is_empty() && all.len() > 1 {
                return None;
            }
            found.extend(
                all.into_iter()
                    .filter(|a| {
                        keys.is_empty()
                            || refs::key_of(a).is_some_and(|k| keys.contains(&py::hashed(&k)))
                    })
                    .map(str::to_string),
            );
        }
        Some(found)
    }

    /// (The groups this resource is in, whether all of them could be told).
    fn held(&self, address: &'a str) -> (BTreeSet<String>, bool) {
        let mut found = BTreeSet::new();
        let mut complete = true;
        let mut pending = vec![address];
        let mut seen = HashSet::from([address]);
        while let Some(owner) = pending.pop() {
            let written = self.written(owner);
            let values = self.resources.get(owner).map_or(&NOTHING, |r| &*r.values);
            let mut known = Vec::new();
            nested(values, &GROUP_ARGUMENTS, &mut known);
            known.retain(|v| truthy(v));
            for value in &known {
                found.extend(self.named(owner, value, &[]).unwrap_or_default());
            }
            if known.is_empty() {
                let mut arguments = Vec::new();
                nested(written, &GROUP_ARGUMENTS, &mut arguments);
                for argument in arguments {
                    let references = every_reference(argument);
                    let got = self.named(owner, &Value::Array(Vec::new()), &references);
                    complete = complete && got.is_some();
                    found.extend(got.unwrap_or_default());
                }
            }
            for reference in every_reference(written) {
                let block = block_named(in_module(owner), &reference);
                let head = reference.split('.').next().unwrap_or_default();
                if reference.starts_with("aws_launch_") && refs::found(&ATTACHES, head) {
                    for other in self.blocks.get(&unindexed(&block)).into_iter().flatten() {
                        if seen.insert(other) {
                            pending.push(other);
                        }
                    }
                }
            }
        }
        (found, complete)
    }

    /// Each rule that lets a group in.
    fn rules(&self) -> Result<Vec<Rule>, String> {
        let mut out = Vec::new();
        for (address, resource) in self.resources {
            let values = &*resource.values;
            let written = self.written(address);
            if resource.kind == INGRESS_RULE
                || resource.kind == OLD_RULE && values["type"] == "ingress"
            {
                let source = if resource.kind == INGRESS_RULE {
                    "referenced_security_group_id"
                } else {
                    "source_security_group_id"
                };
                let to_itself = values["self"] == true;
                if !(to_itself || truthy(&values[source]) || written.get(source).is_some()) {
                    continue; // addresses, not a group
                }
                let from = if to_itself {
                    "security_group_id"
                } else {
                    source
                };
                let [a, b] = [from, "security_group_id"].map(|name| {
                    self.named(address, &values[name], &every_reference(&written[name]))
                });
                out.push((address.clone(), a, b));
            } else if resource.kind == GROUP {
                self.inline(address, values, written.get("ingress"), &mut out)?;
            }
        }
        Ok(out)
    }

    /// The rules a group writes itself. A plan lists them in its values only once everything in
    /// them is known, and the configuration holds either blocks or, as `ingress = [...]`, bare
    /// references.
    fn inline(
        &self,
        address: &str,
        values: &Value,
        written: Option<&Value>,
        out: &mut Vec<Rule>,
    ) -> Result<(), String> {
        let mut sources = BTreeSet::new();
        let mut unclear = false;
        let known = iterated(&values["ingress"])?;
        for rule in known.iter().filter(|r| r.is_object()) {
            if rule["self"] == true {
                sources.insert(address.to_string());
            }
            if truthy(&rule["security_groups"]) {
                let got = self.named(address, &rule["security_groups"], &[]);
                unclear = unclear || got.is_none();
                sources.extend(got.unwrap_or_default());
            }
        }
        let references = match written {
            Some(written @ Value::Object(_)) => every_reference(written),
            Some(written) => {
                let mut held = Vec::new();
                nested(written, &["security_groups"], &mut held);
                held.into_iter().flat_map(every_reference).collect()
            }
            None => Vec::new(),
        };
        let mut by_block: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for reference in &references {
            if reference
                .strip_prefix(GROUP)
                .is_some_and(|r| r.starts_with('.'))
            {
                let block = block_named(in_module(address), reference);
                by_block.entry(block).or_default().push(reference.clone());
            }
        }
        for some in by_block.values() {
            let got = self.named(address, &Value::Array(Vec::new()), some);
            unclear = unclear || got.is_none();
            sources.extend(got.unwrap_or_default());
        }
        if by_block.is_empty()
            && values.get("ingress").is_none()
            && references.iter().any(|r| indirect(r))
        {
            unclear = true;
        }
        let to = || Some(BTreeSet::from([address.to_string()]));
        for source in sources {
            out.push((address.to_string(), Some(BTreeSet::from([source])), to()));
        }
        if unclear {
            out.push((address.to_string(), None, to()));
        }
        Ok(())
    }
}

/// The paths security group rules allow, the rules not traced, and the parts whose groups are
/// unclear.
pub fn allowed_in<'a>(
    plan: &'a Plan,
    resources: &'a Resources<'a>,
    holders: &'a Holders,
) -> Result<Allowed, String> {
    let groups = Groups::new(plan, resources)?;
    let mut members: HashMap<String, Vec<&str>> = HashMap::new();
    let mut unclear = BTreeSet::new();
    for address in holders.keys() {
        let (mine, complete) = groups.held(address);
        for group in mine {
            members.entry(group).or_default().push(address);
        }
        if !complete {
            unclear.insert(address.clone());
        }
    }
    let mut allowed = Allowed {
        unclear,
        ..Allowed::of(holders)
    };
    for (rule, source, destination) in groups.rules()? {
        // One rule has one group at each end: none, or a choice of several, is not an answer.
        let one = |end: &Option<BTreeSet<String>>| {
            end.as_ref()
                .filter(|e| e.len() == 1)
                .and_then(|e| e.first().cloned())
        };
        let (Some(source), Some(destination)) = (one(&source), one(&destination)) else {
            allowed.untraced.insert(rule);
            continue;
        };
        let of = |group: &str| members.get(group).map_or(&[][..], Vec::as_slice);
        for a in of(&source) {
            for b in of(&destination) {
                if a != b {
                    allowed.add(a, b, &rule)?;
                }
            }
        }
    }
    Ok(allowed)
}
