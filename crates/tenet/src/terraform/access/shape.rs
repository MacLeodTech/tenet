//! The shape `terraform show -json` gives a plan. Python stops with a traceback on most others,
//! and reading past one could drop a grant without a word, so any other shape ends the run.

use super::super::{Plan, items, map, object, text};
use crate::py::truthy;
use serde_json::Value;

const NOT_NAMES: &str = "\"references\" of the plan are not a list of names";

pub fn check(plan: &Plan) -> Result<(), String> {
    planned(plan.values().get("root_module"))?;
    configuration(plan.configuration())?;
    let providers = &plan.json["configuration"]["provider_config"];
    for provider in map(providers, "\"provider_config\"")?.into_iter().flatten() {
        let written = &provider.1["expressions"];
        arguments(written)?;
        for setting in ["region", "project"] {
            if let Some(expression) = written.get(setting) {
                object(expression, "a provider's setting")?;
            }
        }
    }
    changes(&plan.json["resource_changes"])
}

/// A list that may be left out, but not written as anything else.
fn listed<'a>(holder: &'a Value, name: &str) -> Result<&'a [Value], String> {
    match holder.get(name) {
        None => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(format!("\"{name}\" of the plan is not a list")),
    }
}

fn planned(root: Option<&Value>) -> Result<(), String> {
    let mut pending: Vec<&Value> = root.into_iter().collect();
    while let Some(module) = pending.pop() {
        listed(module, "resources")?;
        pending.extend(listed(module, "child_modules")?);
    }
    Ok(())
}

fn configuration(root: &Value) -> Result<(), String> {
    let mut pending = vec![root];
    while let Some(module) = pending.pop() {
        if !truthy(module) {
            continue;
        }
        object(module, "a module")?;
        for resource in listed(module, "resources")? {
            object(resource, "a resource")?;
            text(&resource["address"], "a resource's \"address\"")?;
            for name in ["type", "provider_config_key"] {
                if let Some(value) = resource.get(name) {
                    text(value, "a resource's type or provider")?;
                }
            }
            arguments(&resource["expressions"])?;
            loops(resource)?;
        }
        for (_, call) in map(&module["module_calls"], "\"module_calls\"")?
            .into_iter()
            .flatten()
        {
            object(call, "a module call")?;
            arguments(&call["expressions"])?;
            loops(call)?;
            pending.push(&call["module"]);
        }
        for (_, output) in map(&module["outputs"], "\"outputs\"")?
            .into_iter()
            .flatten()
        {
            object(output, "an output")?;
            argument(&output["expression"])?;
        }
    }
    Ok(())
}

fn loops(holder: &Value) -> Result<(), String> {
    argument(&holder["for_each_expression"])?;
    argument(&holder["count_expression"])
}

fn arguments(written: &Value) -> Result<(), String> {
    for (_, expression) in map(written, "\"expressions\"")?.into_iter().flatten() {
        argument(expression)?;
    }
    Ok(())
}

/// What an argument writes: its value and references, or the blocks of that name.
fn argument(written: &Value) -> Result<(), String> {
    match written {
        Value::Null => {}
        Value::Object(map) => {
            for (name, inner) in map {
                match (name.as_str(), inner) {
                    ("constant_value", _) => constant(inner)?,
                    ("references", Value::Array(found)) if found.iter().all(Value::is_string) => {}
                    ("references", Value::Array(_) | Value::String(_)) => {
                        return Err(NOT_NAMES.into());
                    }
                    // An argument of that name.
                    _ => argument(inner)?,
                }
            }
        }
        Value::Array(blocks) => {
            for block in blocks {
                if !block.is_null() {
                    object(block, "a block")?;
                    argument(block)?;
                }
            }
        }
        _ => return Err("an argument of the plan's configuration is not a map or a list".into()),
    }
    Ok(())
}

/// A value written out, which Python searches for references like the rest.
fn constant(value: &Value) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            for (name, inner) in map {
                let names = match inner {
                    Value::Array(found) => found.iter().all(Value::is_string),
                    Value::Number(_) | Value::Bool(_) => false,
                    _ => true,
                };
                if name == "references" && !names {
                    return Err(NOT_NAMES.into());
                }
                constant(inner)?;
            }
        }
        Value::Array(items) => items.iter().try_for_each(constant)?,
        _ => {}
    }
    Ok(())
}

fn changes(changes: &Value) -> Result<(), String> {
    for change in items(changes, "\"resource_changes\"")? {
        object(change, "a change")?;
        if let Some(address) = change.get("address") {
            text(address, "a change's \"address\"")?;
        }
        if truthy(&change["change"]) {
            object(&change["change"], "a change")?;
            listed(&change["change"], "actions")?;
        }
    }
    Ok(())
}
