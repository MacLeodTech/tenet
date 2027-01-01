//! `tools/netrules.py`: the Azure and Google Cloud network rules that name both ends, so the
//! direction needs no guessing from address ranges. This is what both halves read a plan with.

use super::{Allowed, Holders, azure, expressions_of, google};
use crate::py::{self, truthy};
use crate::terraform::refs::{self, in_module, picked, unindexed};
use crate::terraform::{self, Plan, Resources};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap, HashSet};

pub(super) const NETWORK: &str = "google_compute_network";
/// How far one resource is followed to the next before the plan is not read.
const DEEPEST: usize = 32;

pub(super) static NOTHING: Value = Value::Null;

/// What Python goes through when it loops over a value: a list's items, a text's characters or
/// a map's keys. It stops at a number or `true`.
pub(super) fn iterated(value: &Value) -> Result<Vec<Value>, String> {
    Ok(match value {
        value if !truthy(value) => Vec::new(),
        Value::Array(items) => items.clone(),
        Value::String(text) => text.chars().map(|c| c.to_string().into()).collect(),
        Value::Object(map) => map.keys().map(|k| k.as_str().into()).collect(),
        _ => return Err("a list of the plan is not a list".into()),
    })
}

/// A value Python keeps in a set or looks up by: it stops at a map or a list.
pub(super) fn single(value: &Value) -> Result<&Value, String> {
    if truthy(value) && (value.is_array() || value.is_object()) {
        return Err("a name or an id of the plan is a list or a map".into());
    }
    Ok(value)
}

/// The expressions of a block.
#[derive(Clone, Copy)]
pub(super) enum Written<'v> {
    /// The resource is not in the configuration.
    Absent,
    Said(&'v Value),
    /// A block the configuration does not list, because a `dynamic` block made it.
    Unseen,
}

impl<'v> Written<'v> {
    pub fn said(self) -> &'v Value {
        match self {
            Written::Said(said) => said,
            _ => &NOTHING,
        }
    }

    /// The references an argument writes. Python stops where blocks are written in its place.
    pub fn references(self, name: &str) -> Result<Vec<String>, String> {
        let said = &self.said()[name];
        if truthy(said) && !said.is_object() {
            return Err("an argument of the plan is not written as one".into());
        }
        let found = iterated(&said["references"])?;
        Ok(found
            .iter()
            .filter_map(Value::as_str)
            .map(String::from)
            .collect())
    }
}

/// A resource's values or expressions, or a block inside them.
pub(super) type Pair<'v> = (&'v Value, Written<'v>);

/// (values, expressions) of each nested block of this name. A `dynamic` block is left out of
/// the configuration, so when there are more blocks than expressions none can be paired with its
/// own, and all are given as unseen.
pub(super) fn blocks<'v>((values, written): Pair<'v>, name: &str) -> Result<Vec<Pair<'v>>, String> {
    let mine = terraform::items(&values[name], "a nested block")?;
    let said: &[Value] = match &written.said()[name] {
        Value::Array(items) => items,
        one @ Value::Object(map) if !map.contains_key("references") => std::slice::from_ref(one),
        _ => &[],
    };
    let unseen = match written {
        Written::Unseen => true,
        Written::Said(_) => mine.len() > said.len(),
        Written::Absent => false,
    };
    (0..mine.len().max(said.len()))
        .map(|i| {
            let values = mine.get(i).filter(|v| truthy(v)).unwrap_or(&NOTHING);
            if truthy(values) {
                terraform::object(values, "a nested block")?;
            }
            let written = match said.get(i) {
                _ if unseen => Written::Unseen,
                // Written as nothing, which is not the same as a block with no argument.
                Some(Value::Null) => Written::Absent,
                said => Written::Said(said.unwrap_or(&NOTHING)),
            };
            Ok((values, written))
        })
        .collect()
}

/// The last part of a Google name, path or URL.
pub(super) fn short(value: &Value) -> String {
    let text = py::string(value);
    let text = text.split('?').next().unwrap_or_default();
    let text = text.trim_end_matches('/');
    text.rsplit('/').next().unwrap_or_default().to_string()
}

/// The key of an address, as Python's sets hold it.
fn key_of(address: &str) -> Option<String> {
    refs::key_of(address).map(|k| py::hashed(&k))
}

pub(super) type Found = Option<BTreeSet<String>>;

/// A plan's resources, and what an argument of one of them names.
pub(super) struct Reader<'a> {
    pub resources: &'a Resources<'a>,
    written: HashMap<String, &'a Value>,
    /// Managed resources by their block without keys.
    instances: HashMap<String, Vec<&'a str>>,
    /// Managed resources by type.
    by_type: HashMap<&'a str, Vec<&'a str>>,
    pub ids: HashMap<String, &'a str>,
    pub shorts: HashMap<(&'a str, String), BTreeSet<&'a str>>,
    /// Why the rules cannot be judged, found where nothing can be returned.
    stopped: RefCell<Option<String>>,
}

impl<'a> Reader<'a> {
    fn new(plan: &'a Plan, resources: &'a Resources<'a>) -> Result<Reader<'a>, String> {
        let mut reader = Reader {
            resources,
            written: expressions_of(plan)?,
            instances: HashMap::new(),
            by_type: HashMap::new(),
            ids: HashMap::new(),
            shorts: HashMap::new(),
            stopped: RefCell::new(None),
        };
        for (address, resource) in resources {
            if !resource.managed {
                continue;
            }
            let kind = &*resource.kind;
            reader
                .instances
                .entry(unindexed(address))
                .or_default()
                .push(address);
            reader.by_type.entry(kind).or_default().push(address);
            let names: &[&str] = if kind == NETWORK {
                &["id", "email", "name", "self_link"]
            } else {
                &["id", "email"]
            };
            for name in names {
                let value = single(&resource.values[*name])?;
                if truthy(value) {
                    reader.ids.insert(py::hashed(value), address);
                }
            }
            if kind.starts_with("google_") {
                for name in ["id", "email", "name", "self_link"] {
                    let value = &resource.values[name];
                    if truthy(value) {
                        let entry = reader.shorts.entry((kind, short(value))).or_default();
                        entry.insert(address);
                    }
                }
            }
        }
        Ok(reader)
    }

    /// The expressions of the block a resource is made by.
    pub fn written(&self, address: &str) -> Written<'a> {
        self.written
            .get(&unindexed(address))
            .map_or(Written::Absent, |w| Written::Said(w))
    }

    pub fn pair(&self, address: &str) -> Pair<'a> {
        let resources: &'a Resources<'a> = self.resources;
        let values = resources.get(address).map_or(&NOTHING, |r| &*r.values);
        (values, self.written(address))
    }

    pub fn kind(&self, address: &str) -> &str {
        self.resources.get(address).map_or("", |r| &*r.kind)
    }

    /// The managed resources of these types, in the order of the plan for each.
    pub fn of_type(&self, kind: &str) -> &[&'a str] {
        self.by_type.get(kind).map_or(&[], Vec::as_slice)
    }

    /// The address of the resource a written id, name or URL belongs to, else the value itself.
    fn known(&self, value: &str, types: &[&str]) -> Option<String> {
        if let Some(address) = self.ids.get(&py::hashed(&value.into())) {
            return Some(address.to_string());
        }
        if !types[0].starts_with("google_") {
            return Some(value.to_string());
        }
        let last = short(&value.into());
        let hits: BTreeSet<&str> = types
            .iter()
            .filter_map(|t| self.shorts.get(&(*t, last.clone())))
            .flatten()
            .copied()
            .collect();
        match hits.len() {
            0 => Some(last),
            1 => hits.first().map(|h| h.to_string()),
            _ => None,
        }
    }

    /// The addresses of these types an argument of `owner` names, or the ids it writes when they
    /// are no resource of the plan. None when that cannot be told.
    pub fn named(
        &self,
        owner: &str,
        value: &Value,
        references: &[String],
        types: &[&str],
    ) -> Found {
        let values = match value {
            Value::Array(items) => items.as_slice(),
            one => std::slice::from_ref(one),
        };
        let given: Vec<&Value> = values.iter().filter(|v| truthy(v)).collect();
        if !given.is_empty() && given.iter().all(|v| v.is_string()) {
            let found: Found = given
                .iter()
                .filter_map(|v| v.as_str())
                .map(|v| self.known(v, types))
                .collect();
            // A name two resources share is settled by the references instead, when there are
            // any.
            if found.is_some() {
                return found;
            }
            if references.is_empty() {
                return None;
            }
        }
        let far = ["module.", "var.", "local.", "data."];
        if references
            .iter()
            .any(|r| far.iter().any(|p| r.starts_with(p)))
        {
            return None;
        }
        let prefix = in_module(owner);
        let mut found = BTreeSet::new();
        let by_instance = references
            .iter()
            .any(|r| r == "each.key" || r == "count.index");
        let wanted: BTreeSet<String> = references
            .iter()
            .filter(|r| types.contains(&r.split('.').next().unwrap_or_default()))
            .map(|r| {
                let two: Vec<&str> = r.split('.').take(2).collect();
                format!("{prefix}{}", unindexed(&two.join(".")))
            })
            .collect();
        let by_value = !by_instance
            && references
                .iter()
                .any(|r| r.split('.').take(2).eq(["each", "value"]));
        for block in &wanted {
            let all: Vec<&str> = self
                .instances
                .get(block)
                .into_iter()
                .flatten()
                .copied()
                .filter(|a| in_module(a) == prefix)
                .collect();
            let keys: HashSet<Option<String>> = if by_instance {
                HashSet::from([key_of(owner)])
            } else {
                picked(references, block)
                    .iter()
                    .map(|k| Some(py::hashed(k)))
                    .collect()
            };
            // `[asg["web"].id, asg[each.value].id]`: the named one is known, the other is not.
            if !keys.is_empty() && by_value {
                return None;
            }
            let unnamed = keys.is_empty();
            let chosen: Vec<&str> = all
                .into_iter()
                .filter(|a| unnamed || keys.contains(&key_of(a)))
                .collect();
            if chosen.is_empty() || unnamed && chosen.len() > 1 {
                return None;
            }
            found.extend(chosen.into_iter().map(str::to_string));
        }
        (!found.is_empty()).then_some(found)
    }

    /// `named` for one argument; an empty set when it is not written at all.
    pub fn argument(
        &self,
        owner: &str,
        (values, written): Pair,
        name: &str,
        types: &[&str],
    ) -> Found {
        let present = values.get(name);
        let value = present.unwrap_or(&NOTHING);
        // A plan writes null for what is known to be unset, and leaves out what it does not know
        // yet.
        if present.is_some() && (value.is_null() || value == "") {
            return Some(BTreeSet::new());
        }
        if matches!(written, Written::Unseen) {
            let some_unknown = value
                .as_array()
                .is_some_and(|items| !items.iter().all(truthy));
            if present.is_none() || some_unknown {
                return None;
            }
            if !truthy(value) {
                return Some(BTreeSet::new());
            }
            return self.named(owner, value, &[], types);
        }
        if !truthy(value) && !truthy(&written.said()[name]) {
            return Some(BTreeSet::new());
        }
        let references = written.references(name).unwrap_or_else(|why| {
            self.stopped.replace(Some(why));
            Vec::new()
        });
        self.named(owner, value, &references, types)
    }

    /// A limit on following one resource to another: a plan's ids can name the resource itself.
    pub fn deeper(&self, depth: usize) -> Result<usize, String> {
        if depth >= DEEPEST {
            return Err("the plan's resources name one another too deeply to follow".into());
        }
        Ok(depth + 1)
    }
}

/// The paths Azure and Google Cloud network rules allow, the rules not traced, the parts whose
/// membership is not known, and the parts that use a VPC Access connector.
pub fn allowed_in(
    plan: &Plan,
    resources: &Resources,
    holders: &Holders,
) -> Result<(Allowed, BTreeSet<String>), String> {
    let reader = Reader::new(plan, resources)?;
    let mut allowed = Allowed::of(holders);
    let connected = google::allowed_in(&reader, holders, &mut allowed)?;
    azure::allowed_in(&reader, holders, &mut allowed)?;
    azure::app_restrictions(&reader, holders, &mut allowed)?;
    if let Some(why) = reader.stopped.take() {
        return Err(why);
    }
    Ok((allowed, connected))
}
