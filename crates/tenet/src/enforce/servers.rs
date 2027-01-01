//! Which server a setting held in its own resource is for.

use super::settings::configures;
use crate::terraform::follow::Modules;
use crate::terraform::refs::{agrees, block_named, in_module, key_of, picked, unindexed};
use crate::terraform::{Plan, items, modules};
use serde_json::Value;

/// The one server a setting is for, by the `server_id` (or MySQL's `server_name`) it holds or
/// what it writes there. `None` where that cannot be told: a plan shows `db[1 - count.index]` as
/// it shows `db[count.index]`, so a loop is paired only where the `.tf` files say how it is
/// written.
pub fn configured_server<'a>(
    setting: &Value,
    resources: &[&'a Value],
    plan: &Plan,
    sources: &Modules,
) -> Result<Option<&'a str>, String> {
    let kind = setting["type"].as_str().unwrap_or_default();
    let address = setting["address"].as_str().unwrap_or_default();
    let types = configures(kind).unwrap_or_default();
    let servers: Vec<(&'a str, &'a Value)> = resources
        .iter()
        .copied()
        .filter(|r| r["type"].as_str().is_some_and(|t| types.contains(&t)))
        .filter_map(|r| Some((r["address"].as_str()?, r)))
        .collect();
    let (argument, held) = if kind.contains("mysql") {
        ("server_name", "name")
    } else {
        ("server_id", "id")
    };
    if let Some(given) = setting["values"][argument].as_str() {
        let same: Vec<&str> = servers
            .iter()
            .filter(|(_, r)| r["values"][held] == given)
            .map(|(a, _)| *a)
            .collect();
        if !same.is_empty() {
            return Ok((same.len() == 1).then(|| same[0]));
        }
    }
    let block = unindexed(address);
    let prefix = in_module(&block);
    let mut expressions = &Value::Null;
    'found: for (at, module) in modules(plan.configuration())? {
        if at != prefix {
            continue;
        }
        for r in items(&module["resources"], "\"resources\"")? {
            if r["address"]
                .as_str()
                .is_some_and(|a| format!("{prefix}{a}") == block)
            {
                expressions = &r["expressions"];
                break 'found;
            }
        }
    }
    let refs: Vec<String> = items(&expressions[argument]["references"], "\"references\"")?
        .iter()
        .filter_map(|r| r.as_str().map(str::to_string))
        .collect();
    let mut named: Vec<String> = refs
        .iter()
        .filter(|r| r.split('.').next() == types.first().copied())
        .map(|r| block_named(prefix, r))
        .collect();
    named.sort();
    named.dedup();
    let [target] = named.as_slice() else {
        return Ok(None);
    };
    let is_loop = |r: &&String| *r == "each.key" || *r == "count.index";
    let loops = refs.iter().filter(is_loop).count();
    // Anything else beside it (a variable, a condition) may pick another server.
    if refs
        .iter()
        .any(|r| block_named(prefix, r) != *target && !is_loop(&r))
    {
        return Ok(None);
    }
    let written = sources.plainly(prefix, &block[prefix.len()..], argument);
    sources.check_spent()?;
    if written == Some(false) {
        return Ok(None);
    }
    let mut some: Vec<&str> = servers
        .iter()
        .map(|(a, _)| *a)
        .filter(|a| unindexed(a) == *target && agrees(address, a))
        .collect();
    let keys = picked(&refs, &target[prefix.len()..]);
    if !keys.is_empty() {
        some.retain(|a| key_of(a).is_some_and(|k| keys.contains(&k)));
    } else if loops > 0 {
        if written != Some(true) || loops != 1 {
            return Ok(None);
        }
        some.retain(|a| key_of(a) == key_of(address));
    }
    Ok((some.len() == 1).then(|| some[0]))
}
