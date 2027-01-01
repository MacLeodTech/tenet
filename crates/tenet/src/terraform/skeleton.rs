//! The frame of a plan: what holds its resources and its configuration. The checks find nothing under a part of the
//! wrong kind, and nothing found is no fault, so such a plan is not checked. Python stops on these.
//! A part left out is an empty one.

use serde_json::Value;

use super::{map, object, text};
use crate::design::truthy;

/// A list of maps, where it is there at all.
fn entries<'a>(holder: &'a Value, name: &str) -> Result<&'a [Value], String> {
    let Some(found) = holder.get(name) else {
        return Ok(&[]);
    };
    let found = found
        .as_array()
        .ok_or_else(|| format!("\"{name}\" of the plan is not a list"))?;
    found
        .iter()
        .try_for_each(|one| object(one, "a resource or module"))?;
    Ok(found)
}

/// A map that may be left out, or written as nothing at all.
fn part<'a>(holder: &'a Value, name: &str) -> Result<&'a Value, String> {
    let found = &holder[name];
    if !found.is_null() {
        object(found, &format!("\"{name}\""))?;
    }
    Ok(found)
}

/// The modules of planned or deployed resources.
fn modules(values: &Value) -> Result<(), String> {
    let mut pending: Vec<&Value> = values.get("root_module").into_iter().collect();
    while let Some(module) = pending.pop() {
        object(module, "a module")?;
        for resource in entries(module, "resources")? {
            text(&resource["address"], "a resource's \"address\"")?;
            text(&resource["type"], "a resource's \"type\"")?;
            if truthy(&resource["values"]) {
                object(&resource["values"], "a resource's \"values\"")?;
            }
        }
        pending.extend(entries(module, "child_modules")?);
    }
    Ok(())
}

/// The modules of the configuration, and those they call.
fn written(configuration: &Value) -> Result<(), String> {
    let mut pending: Vec<&Value> = configuration.get("root_module").into_iter().collect();
    while let Some(module) = pending.pop() {
        object(module, "a module")?;
        for resource in entries(module, "resources")? {
            text(&resource["address"], "a resource's \"address\"")?;
            if let Some(expressions) = resource.get("expressions") {
                map(expressions, "\"expressions\"")?;
            }
        }
        let Some(calls) = module.get("module_calls") else {
            continue;
        };
        object(calls, "\"module_calls\"")?;
        for call in calls.as_object().into_iter().flat_map(|c| c.values()) {
            object(call, "a module call")?;
            pending.extend(call.get("module"));
        }
    }
    Ok(())
}

pub(super) fn check(plan: &Value) -> Result<(), String> {
    modules(part(plan, "values")?)?;
    modules(part(plan, "planned_values")?)?;
    modules(part(part(plan, "prior_state")?, "values")?)?;
    written(part(plan, "configuration")?)
}
