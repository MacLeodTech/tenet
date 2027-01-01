//! The checks of a Terraform plan.

use super::findings::{Findings, Subject};
use super::{key, text};
use crate::py;
use crate::terraform::{Plan, holds_true, map};
use serde_json::Value;

/// `value in of`, as Python asks it.
fn is_one_of(value: &Value, of: &Value) -> Result<bool, String> {
    match (of, value) {
        (Value::Array(items), _) => Ok(items.iter().any(|i| py::equal(value, i))),
        (Value::String(whole), Value::String(part)) => Ok(whole.contains(part.as_str())),
        (Value::Object(map), Value::String(key)) => Ok(map.contains_key(key)),
        _ => Err("\"in\" must be a list".into()),
    }
}

/// Whether a value is what a rule asks: `equals`, or else one of `in`.
pub fn as_asked(value: &Value, rule: &Value) -> Result<bool, String> {
    match rule.get("equals") {
        Some(wanted) => Ok(py::equal(value, wanted)),
        None => is_one_of(value, key(rule, "in")?),
    }
}

/// `tf-attribute`: every resource of the type has the value.
pub fn attribute(
    out: &mut Findings,
    plan: &Plan,
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    let kind = text(check, "resource-type")?;
    let found: Vec<&Value> = plan
        .resources()?
        .into_iter()
        .filter(|r| r["type"] == kind)
        .collect();
    if found.is_empty() {
        out.add(about, &format!("no {kind} in plan"));
    }
    for r in found {
        let name = text(check, "attribute")?;
        let values = map(&r["values"], "\"values\"")?;
        let value = values.and_then(|v| v.get(name)).unwrap_or(&Value::Null);
        if !as_asked(value, check)? {
            let marks = &r["sensitive_values"];
            let shown = if *marks == Value::Bool(true) || holds_true(&marks[name]) {
                "(sensitive)".to_string()
            } else {
                py::repr(value)
            };
            let address = r["address"].as_str().unwrap_or_default();
            out.add(about, &format!("{address}: {name} = {shown}"));
        }
    }
    Ok(())
}
