//! CALM reads an architecture into its own classes before checking controls, interfaces and
//! linked architectures. Where that reading fails, it makes none of those three checks.

use serde_json::Value;

/// JavaScript's idea of true.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// Every entry of a list that may be absent passes `ok`; anything else than a list does not.
fn each(list: &Value, ok: impl Fn(&Value) -> bool) -> bool {
    match list {
        Value::Null => true,
        Value::Array(items) => items.iter().all(|item| !item.is_null() && ok(item)),
        _ => false,
    }
}

fn control(control: &Value) -> bool {
    let requirements = &control["requirements"];
    !control.is_null()
        && (!truthy(requirements) || each(requirements, |r| r.is_object() || r.is_array()))
}

fn controls(holder: &Value) -> bool {
    match &holder["controls"] {
        Value::Object(map) => map.values().all(control),
        Value::Array(list) => list.iter().all(control),
        _ => true,
    }
}

fn node(node: &Value) -> bool {
    let interfaces = &node["interfaces"];
    controls(node) && (!truthy(interfaces) || each(interfaces, |_| true))
}

fn relationship(relationship: &Value) -> bool {
    let kind = &relationship["relationship-type"];
    let connects = &kind["connects"];
    !kind.is_null()
        && (truthy(&kind["interacts"])
            || !truthy(connects)
            || !connects["source"].is_null() && !connects["destination"].is_null())
        && controls(relationship)
}

fn flow(flow: &Value) -> bool {
    each(&flow["transitions"], |_| true) && controls(flow)
}

pub fn parses(arch: &Value) -> bool {
    controls(arch)
        && each(&arch["nodes"], node)
        && each(&arch["relationships"], relationship)
        && (!truthy(&arch["flows"]) || each(&arch["flows"], flow))
}
