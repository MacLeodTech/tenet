//! Journeys, as `flows.mjs` turns them into CALM "flows".

use super::source::{Part, key};
use super::{DesignError, arrow, js, listed, object, zones};
use regress::Regex;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::LazyLock;

pub const STYLES: [&str; 3] = ["context", "steps", "zones"];
const KEYS: [&str; 4] = ["name", "description", "controls", "steps"];

static FILE_NAME: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::with_flags(r"^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}._-]*$", "u").ok());

fn is_text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}

/// Refuse a "flow-style" nothing could be drawn for.
pub(crate) fn check_style(arch: &Value) -> Result<(), &'static str> {
    let Some(asked) = arch.get("flow-style") else {
        return Ok(());
    };
    let list = match asked {
        Value::Array(items) => items.iter().collect(),
        other => vec![other],
    };
    let known = |v: &&Value| v.as_str().is_some_and(|s| STYLES.contains(&s));
    if list.is_empty() || !list.iter().all(known) {
        return Err("\"flow-style\" is context, steps or zones, or a list of them");
    }
    if list.iter().any(|v| **v == "zones") && zones::zones_of(arch).is_none() {
        return Err("the flow style \"zones\" needs environments and zones");
    }
    Ok(())
}

/// The ends of a connection, one pair for each part it reaches.
pub(crate) fn ends(relationship: &Value) -> Vec<(&Value, &Value)> {
    let kind = &relationship["relationship-type"];
    if let Some(connects) = kind.get("connects").filter(|v| !v.is_null()) {
        return vec![(
            &connects["source"]["node"],
            &connects["destination"]["node"],
        )];
    }
    let Some(interacts) = kind.get("interacts").filter(|v| !v.is_null()) else {
        return Vec::new();
    };
    listed(interacts.get("nodes"))
        .into_iter()
        .map(|node| (&interacts["actor"], node))
        .collect()
}

struct Used<'a> {
    relationship: &'a Value,
    forward: bool,
    targets: usize,
}

/// The connection a step uses, and which way along it the step goes.
fn connection_of<'a>(
    relationships: &'a [Value],
    a: &str,
    b: &str,
    protocol: Option<&str>,
) -> Result<Used<'a>, String> {
    let joining = relationships.iter().flat_map(|relationship| {
        let pairs = ends(relationship);
        let targets = pairs.len();
        pairs.into_iter().filter_map(move |(from, to)| {
            let forward = if *from == a && *to == b {
                true
            } else if *from == b && *to == a {
                false
            } else {
                return None;
            };
            Some(Used {
                relationship,
                forward,
                targets,
            })
        })
    });
    let spoken = |u: &Used| u.relationship.get("protocol").map(js::text);
    let usable: Vec<Used> = joining
        .filter(|u| {
            protocol.is_none_or(|p| {
                spoken(u)
                    .unwrap_or_else(|| "undefined".into())
                    .to_lowercase()
                    == p.to_lowercase()
            })
        })
        .collect();
    if usable.is_empty() {
        let with = protocol.map_or_else(String::new, |p| format!(" with protocol '{p}'"));
        return Err(format!(
            "there is no connection between '{a}' and '{b}'{with}"
        ));
    }
    let different: std::collections::HashSet<String> = usable
        .iter()
        .map(|u| {
            let protocol = u.relationship.get("protocol").filter(|v| !v.is_null());
            protocol.map(js::text).unwrap_or_default().to_lowercase()
        })
        .collect();
    if protocol.is_none() && different.len() > 1 {
        return Err(format!(
            "there are two connections between '{a}' and '{b}'; say which with \"protocol\""
        ));
    }
    // Alike both ways: the one the way the step goes is the request.
    let along = usable.iter().any(|u| u.forward);
    let mut found: Vec<Used> = usable.into_iter().filter(|u| !along || u.forward).collect();
    if found.len() > 1 {
        return Err(format!(
            "there are two connections between '{a}' and '{b}' with the same protocol, so a step cannot tell them apart; merge them"
        ));
    }
    let used = found.remove(0);
    if used.targets > 1 {
        return Err(format!(
            "'{}' goes to several parts, so a step cannot say which; write it under \"connects\"",
            js::text(&used.relationship["unique-id"])
        ));
    }
    Ok(used)
}

pub(crate) type Expand<'a> = dyn Fn(&Value, &[Part]) -> Result<Value, DesignError> + 'a;

/// The short form of "flows" as CALM's list. `controls` turns a short list of controls into
/// CALM's map. The path of an error is into the design.
pub(crate) fn convert(
    written: &Map<String, Value>,
    nodes: &Map<String, Value>,
    relationships: &[Value],
    controls: &Expand,
    line: &dyn Fn(&[Part]) -> Option<usize>,
) -> Result<Vec<Value>, DesignError> {
    // Ids so far, without regard to case.
    let mut taken = HashMap::<String, &String>::new();
    let mut out = Vec::new();
    for (id, journey) in written {
        let what = format!("journey '{id}'");
        let fail = |message: String, rest: &[Part]| {
            let mut path = vec![key("flows"), key(id)];
            path.extend_from_slice(rest);
            Err(DesignError::new(message, line(&path)))
        };
        if FILE_NAME.as_ref().is_some_and(|r| r.find(id).is_none()) {
            return fail(
                format!("'{id}' cannot name a file; use letters, digits, \"-\", \"_\" and \".\""),
                &[],
            );
        }
        if let Some(other) = taken.insert(id.to_lowercase(), id) {
            return fail(
                format!(
                    "the journeys '{other}' and '{id}' differ only in case, so their files would be one"
                ),
                &[],
            );
        }
        // Findings are matched by id, so a shared one would put a part's failures on the journey.
        if nodes.contains_key(id) || relationships.iter().any(|r| r["unique-id"] == id.as_str()) {
            return fail(
                format!(
                    "'{id}' is already the id of a part or a connection; give the journey another"
                ),
                &[],
            );
        }
        let Some(journey) = journey.as_object() else {
            return fail(format!("{what} must be a map with \"steps\""), &[]);
        };
        if let Some(unknown) = journey.keys().find(|k| !KEYS.contains(&k.as_str())) {
            return fail(
                format!("{what} has no key called '{unknown}'"),
                &[key(unknown)],
            );
        }
        for name in ["name", "description"] {
            if journey.get(name).is_some_and(|v| !is_text(v)) {
                return fail(format!("\"{name}\" of {what} must be text"), &[key(name)]);
            }
        }
        let steps = journey.get("steps").and_then(Value::as_array);
        let Some(steps) = steps.filter(|s| !s.is_empty()) else {
            return fail(format!("{what} needs steps"), &[key("steps")]);
        };

        let mut transitions = Vec::new();
        for (i, step) in steps.iter().enumerate() {
            let stop = |message: String| fail(message, &[key("steps"), Part::Index(i)]);
            if step.is_string() {
                return stop("a step says what happens, as in \"a -> b: Sends the order\"".into());
            }
            let one = step.as_object().filter(|m| m.len() == 1);
            let Some((pair, detail)) = one.and_then(|m| m.iter().next()) else {
                return stop(
                    "each step is one \"a -> b\" with what happens; check the indentation".into(),
                );
            };
            let Some((a, b)) = arrow(pair) else {
                return stop("a step is written \"a -> b\"".into());
            };
            if let Some(end) = [a, b].into_iter().find(|end| !nodes.contains_key(*end)) {
                return stop(format!("no node called '{end}'"));
            }
            let settings = match detail.as_object() {
                Some(map) => map.clone(),
                None => object([("says", detail.clone())]),
            };
            if let Some(extra) = settings.keys().find(|k| *k != "says" && *k != "protocol") {
                return stop(format!("the step '{pair}' has no key called '{extra}'"));
            }
            let says = settings.get("says").cloned().unwrap_or_default();
            if !is_text(&says) {
                return stop(format!(
                    "the step '{pair}' says what happens, as in \"{pair}: Sends the order\""
                ));
            }
            let protocol = settings.get("protocol");
            if protocol.is_some_and(|p| !is_text(p)) {
                return stop(format!("\"protocol\" of the step '{pair}' must be text"));
            }
            let used = match connection_of(relationships, a, b, protocol.and_then(Value::as_str)) {
                Ok(used) => used,
                Err(message) => return stop(message),
            };
            let direction = if used.forward {
                "source-to-destination"
            } else {
                "destination-to-source"
            };
            transitions.push(
                json!({"relationship-unique-id": used.relationship["unique-id"],
                "sequence-number": i + 1, "description": says, "direction": direction}),
            );
        }
        let name = journey
            .get("name")
            .cloned()
            .unwrap_or_else(|| Value::from(id.clone()));
        let description = journey.get("description").cloned().unwrap_or(name.clone());
        let mut flow = object([
            ("unique-id", Value::from(id.clone())),
            ("name", name),
            ("description", description),
        ]);
        if let Some(list) = journey.get("controls") {
            let path = [key("flows"), key(id), key("controls")];
            flow.insert("controls".into(), controls(list, &path)?);
        }
        flow.insert("transitions".into(), Value::Array(transitions));
        out.push(Value::Object(flow));
    }
    Ok(out)
}
