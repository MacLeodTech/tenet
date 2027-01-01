//! A plan of `tofu show -json` or `terraform show -json`, read as the Python tools read it: the
//! plain values it holds. It is not trusted.

pub mod access;
pub mod follow;
pub mod hcl;
pub mod refs;
mod skeleton;
pub mod tied;

use crate::compose::{self, InputError};
use crate::py::truthy;
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// Why JSON held as text in a plan (a policy) could not be taken as Python takes it.
pub enum Unparsed {
    /// Not JSON: Python reads nothing from it either.
    No,
    /// JSON only Python reads, or nested deeper than is read here.
    OnlyPython,
}

/// JSON held as text inside a plan.
pub fn held_json(text: &str) -> Result<Value, Unparsed> {
    if too_deep(text) {
        return Err(Unparsed::OnlyPython);
    }
    let mut reader = serde_json::Deserializer::from_str(text);
    reader.disable_recursion_limit();
    let read = Value::deserialize(&mut reader).and_then(|value| reader.end().map(|()| value));
    match read {
        // Read, and then refused for a number too big to hold: Python has it as infinity.
        Ok(value) => crate::py::plain(value).map_err(|_| Unparsed::OnlyPython),
        Err(_)
            if ["NaN", "Infinity", "\\ud", "\\uD"]
                .iter()
                .any(|o| text.contains(o)) =>
        {
            Err(Unparsed::OnlyPython)
        }
        Err(_) => Err(Unparsed::No),
    }
}

/// How deep a plan may go. Terraform's are a few dozen; past this the stack is at risk.
const DEPTH: usize = 500;

pub struct Plan {
    pub json: Value,
}

/// A resource the plan holds, or a block made up for a grant written inside one.
#[derive(Clone, Debug)]
pub struct Resource<'a> {
    pub kind: Cow<'a, str>,
    pub managed: bool,
    pub values: Cow<'a, Value>,
    pub sensitive: &'a Value,
}

/// By address, in the order of the plan.
pub type Resources<'a> = IndexMap<String, Resource<'a>>;

/// Why the resources of a plan could not be listed: it is not a plan, or part of it is of a
/// shape that cannot be read.
pub enum Unlisted {
    Refused(InputError),
    Shape(String),
}

/// The resources of every module, as `drift.py` lists them: the object being replaced is left
/// out, since the address names the other. `name` is the file's.
pub fn resources<'a>(plan: &'a Plan, name: &str) -> Result<Resources<'a>, Unlisted> {
    let refused = |why: &str| Unlisted::Refused(InputError(format!("{name}: {why}")));
    let root = plan
        .values()
        .get("root_module")
        .ok_or_else(|| refused("not the output of `terraform show -json` or `tofu show -json`"))?;
    let mut found = Resources::new();
    let mut pending = vec![root];
    static NOTHING: Value = Value::Null;
    while let Some(module) = pending.pop() {
        object(module, "a module").map_err(Unlisted::Shape)?;
        for r in items(&module["resources"], "\"resources\"").map_err(Unlisted::Shape)? {
            if truthy(&r["deposed_key"]) {
                continue;
            }
            let address =
                text(&r["address"], "a resource's \"address\"").map_err(Unlisted::Shape)?;
            let kind = text(&r["type"], "a resource's \"type\"").map_err(Unlisted::Shape)?;
            for held in ["values", "sensitive_values"] {
                map(&r[held], "a resource's values").map_err(Unlisted::Shape)?;
            }
            let resource = Resource {
                kind: kind.into(),
                managed: r.get("mode").is_none_or(|m| m == "managed"),
                values: Cow::Borrowed(if truthy(&r["values"]) {
                    &r["values"]
                } else {
                    &NOTHING
                }),
                sensitive: &r["sensitive_values"],
            };
            found.insert(address.to_string(), resource);
        }
        let children =
            items(&module["child_modules"], "\"child_modules\"").map_err(Unlisted::Shape)?;
        pending.extend(children.iter().rev());
    }
    if found.is_empty() {
        return Err(refused("has no resources"));
    }
    Ok(found)
}

/// Whether brackets outside text ever nest further than a plan is read.
fn too_deep(text: &str) -> bool {
    let (mut depth, mut in_text, mut escaped) = (0usize, false, false);
    for b in text.bytes() {
        if in_text {
            in_text = escaped || b != b'"';
            escaped = !escaped && b == b'\\';
            continue;
        }
        match b {
            b'"' => in_text = true,
            b'[' | b'{' => depth += 1,
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
        if depth > DEPTH {
            return true;
        }
    }
    false
}

fn parse(text: &str) -> Option<Value> {
    if too_deep(text) {
        return None;
    }
    let mut reader = serde_json::Deserializer::from_str(text);
    reader.disable_recursion_limit();
    let value = Value::deserialize(&mut reader).ok()?;
    reader.end().ok()?;
    crate::py::plain(value).ok()
}

/// A map, where nothing stands for an empty one.
pub fn map<'a>(value: &'a Value, what: &str) -> Result<Option<&'a Map<String, Value>>, String> {
    match value {
        value if !truthy(value) => Ok(None),
        Value::Object(map) => Ok(Some(map)),
        _ => Err(format!("{what} of the plan is not a map")),
    }
}

/// A list, where nothing stands for an empty one.
pub fn items<'a>(value: &'a Value, what: &str) -> Result<&'a [Value], String> {
    match value {
        value if !truthy(value) => Ok(&[]),
        Value::Array(items) => Ok(items),
        _ => Err(format!("{what} of the plan is not a list")),
    }
}

pub fn text<'a>(value: &'a Value, what: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .ok_or_else(|| format!("{what} of the plan is not text"))
}

/// Every module of a plan's configuration, with the address prefix of what it declares.
pub fn modules(root: &Value) -> Result<Vec<(String, &Value)>, String> {
    let mut found = Vec::new();
    let mut pending = vec![(String::new(), root)];
    while let Some((prefix, module)) = pending.pop() {
        found.push((prefix.clone(), module));
        let calls = map(&module["module_calls"], "\"module_calls\"")?;
        let inner: Vec<_> = calls
            .into_iter()
            .flatten()
            .map(|(name, call)| (format!("{prefix}module.{name}."), &call["module"]))
            .collect();
        pending.extend(inner.into_iter().rev());
    }
    Ok(found)
}

impl Plan {
    /// Read from a file, refused if it is not a map of JSON.
    pub fn load(path: &Path) -> Result<Plan, InputError> {
        let (name, text) = compose::read(path)?;
        match parse(&text) {
            Some(json @ Value::Object(_)) => Ok(Plan { json }),
            _ => Err(InputError(format!(
                "{name}: not the output of `terraform show -json` or `tofu show -json`"
            ))),
        }
    }

    /// Whether what holds the resources and the configuration is of the kinds Terraform writes. Whoever is about to
    /// check a plan asks: what is of another kind is found to hold nothing, and nothing found is no fault.
    pub fn shape(&self) -> Result<(), String> {
        skeleton::check(&self.json)
    }

    /// The values of a state ("values") or of a plan file ("planned_values").
    pub fn values(&self) -> &Value {
        let state = &self.json["values"];
        if truthy(state) {
            state
        } else {
            &self.json["planned_values"]
        }
    }

    pub fn configuration(&self) -> &Value {
        &self.json["configuration"]["root_module"]
    }

    /// The resources of every module, each with an address and a type.
    pub fn resources(&self) -> Result<Vec<&Value>, String> {
        let mut found = Vec::new();
        let mut pending = vec![&self.values()["root_module"]];
        while let Some(module) = pending.pop() {
            map(module, "a module")?;
            for r in items(&module["resources"], "\"resources\"")? {
                text(&r["address"], "a resource's \"address\"")?;
                text(&r["type"], "a resource's \"type\"")?;
                found.push(r);
            }
            pending.extend(
                items(&module["child_modules"], "\"child_modules\"")?
                    .iter()
                    .rev(),
            );
        }
        Ok(found)
    }

    /// What is not known until apply, by the address of each resource that stays.
    pub fn unknown(&self) -> Result<HashMap<&str, &Value>, String> {
        let mut found = HashMap::new();
        for change in items(&self.json["resource_changes"], "\"resource_changes\"")? {
            if truthy(&change["deposed"]) {
                continue;
            }
            // Read as nothing, a change that is none would say that all is known.
            object(&change["change"], "a resource change")?;
            let marks = &change["change"]["after_unknown"];
            if truthy(marks) {
                object(marks, "\"after_unknown\"")?;
            }
            found.insert(text(&change["address"], "a change's \"address\"")?, marks);
        }
        Ok(found)
    }

    /// For each resource block of the configuration, by address: the arguments someone wrote.
    pub fn written(&self) -> Result<HashMap<String, HashSet<String>>, String> {
        let mut found = HashMap::new();
        for (prefix, module) in modules(self.configuration())? {
            for r in items(&module["resources"], "\"resources\"")? {
                let address = text(&r["address"], "a resource's \"address\"")?;
                let arguments = map(&r["expressions"], "\"expressions\"")?;
                let names = arguments
                    .into_iter()
                    .flatten()
                    .map(|(k, _)| k.clone())
                    .collect();
                found.insert(format!("{prefix}{address}"), names);
            }
        }
        Ok(found)
    }
}

/// An address without the instance keys: the block it is made by.
pub fn without_index(address: &str) -> String {
    let mut out = String::new();
    let mut rest = address;
    while let Some(open) = rest.find('[') {
        let Some(close) = rest[open..].find(']') else {
            break;
        };
        out.push_str(&rest[..open]);
        rest = &rest[open + close + 1..];
    }
    out + rest
}

/// A block Python reads the settings of: it stops at one that is not a map, so nothing may pass
/// because of it.
pub fn object(value: &Value, what: &str) -> Result<(), String> {
    if value.is_object() {
        Ok(())
    } else {
        Err(format!("{what} of the plan is not a map"))
    }
}

/// The `after_unknown` marks of the `i`th block of a list; nothing where there are none.
pub fn mark(marks: &Value, i: usize) -> Result<&Value, String> {
    let found = marks.as_array().and_then(|m| m.get(i));
    if let Some(found) = found {
        object(found, "\"after_unknown\"")?;
    }
    Ok(found.unwrap_or(&Value::Null))
}

/// Whether anything at a dotted path is marked sensitive: at it, under it or above it.
pub fn sensitive(marks: &Value, path: &str) -> bool {
    let mut values = vec![marks];
    for name in path.split('.') {
        if values.iter().any(|v| **v == Value::Bool(true)) {
            return true;
        }
        values = values
            .into_iter()
            .flat_map(|v| match &v[name] {
                Value::Array(items) => items.iter().collect(),
                one => vec![one],
            })
            .collect();
    }
    values.into_iter().any(holds_true)
}

/// Terraform marks a sensitive value, or anything inside it, with true.
pub fn holds_true(marks: &Value) -> bool {
    match marks {
        Value::Object(map) => map.values().any(holds_true),
        Value::Array(items) => items.iter().any(holds_true),
        mark => *mark == Value::Bool(true),
    }
}

/// `runtime.terraform-address` is one address or a list of them.
pub fn addresses(named: &Value) -> &[Value] {
    match named {
        Value::Array(items) => items,
        one => std::slice::from_ref(one),
    }
}

/// The addresses an address names: itself, or each instance made with `count` or `for_each`.
pub fn instances<'a>(all: &[&'a str], address: &Value) -> Vec<&'a str> {
    let Some(address) = address.as_str() else {
        return Vec::new();
    };
    if let Some(one) = all.iter().find(|a| **a == address) {
        return vec![one];
    }
    let each = format!("{address}[");
    let mut found = Vec::new();
    for a in all {
        if a.starts_with(&each) && !found.contains(a) {
            found.push(a);
        }
    }
    found
}
