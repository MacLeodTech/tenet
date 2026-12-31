//! Controls as a design writes them, and the review of what it did to the library's checks.

use super::library::{Library, RULE_EXTRA, RULE_WIDTH};
use super::source::{Part, Source, at};
use super::{DesignError, Finding, js, listed, object, truthy};
use serde_json::{Map, Value, json};

fn not_on_a_part() -> String {
    format!(
        "{RULE_WIDTH} is not put on a part: it limits every firewall rule, and security sets it in the standards"
    )
}

fn extra_not_on_a_part() -> String {
    format!(
        "{RULE_EXTRA} is not put on a part: \"tenet rules --against\" judges the real firewall rules by it"
    )
}

/// Why a CALM controls block cannot be read, or nothing. What the settings mean is left to CALM.
pub(crate) fn bad_controls(controls: &Value) -> Option<String> {
    let Some(domains) = controls.as_object() else {
        return Some("\"controls\" must be a map".into());
    };
    for (name, domain) in domains {
        let requirements = domain.as_object().and_then(|d| d.get("requirements"));
        let Some(requirements) = requirements.and_then(Value::as_array) else {
            return Some(format!(
                "controls '{name}' needs a list called \"requirements\""
            ));
        };
        for requirement in requirements {
            let config = requirement.as_object().map(|r| r.get("config"));
            if !matches!(config, Some(None | Some(Value::Object(_)))) {
                return Some(format!(
                    "each requirement of controls '{name}' is a map, and so is its \"config\""
                ));
            }
            let checks = requirement["config"].get("enforcement");
            let named = |c: &Value| c.get("check").is_some_and(Value::is_string);
            if checks.is_some_and(|c| !c.as_array().is_some_and(|c| c.iter().all(named))) {
                return Some(format!(
                    "the enforcement of controls '{name}' is a list of maps, each naming its \"check\""
                ));
            }
        }
    }
    None
}

/// A list entry such as `- ID` or `- ID: value`. Extra keys mean the indentation is wrong.
pub(crate) fn single(
    entry: &Value,
    line: Option<usize>,
    what: &str,
) -> Result<(String, Value), DesignError> {
    if let Value::String(name) = entry {
        return Ok((name.clone(), Value::Null));
    }
    match entry.as_object() {
        Some(map) if map.len() == 1 => Ok(map
            .iter()
            .next()
            .map(|(k, v)| (k.clone(), v.clone()))
            .unwrap_or_default()),
        _ => Err(DesignError::new(
            format!(
                "each {what} has one name and its settings indented under it; check the indentation"
            ),
            line,
        )),
    }
}

/// A list of control names, or CALM's own map form, which passes through.
pub(crate) fn expand(
    list: &Value,
    path: &[Part],
    source: &Source,
    library: &Library,
) -> Result<Value, DesignError> {
    let fail = |message: String| Err(DesignError::new(message, source.line(path)));
    if list.is_object() {
        return match bad_controls(list) {
            Some(bad) => fail(bad),
            None => Ok(list.clone()),
        };
    }
    let Some(entries) = list.as_array() else {
        return fail("\"controls\" must be a list".into());
    };
    let mut out = Map::new();
    for (i, entry) in entries.iter().enumerate() {
        let mut here = path.to_vec();
        here.push(at(i));
        let line = source.line(&here);
        let (id, overrides) = single(entry, line, "control")?;
        let fail = |message: String| Err(DesignError::new(message, line));
        if !overrides.is_null() && !overrides.is_object() {
            return fail(format!("the settings of '{id}' must be a map"));
        }
        if id == RULE_WIDTH {
            return fail(not_on_a_part());
        }
        if id == RULE_EXTRA {
            return fail(extra_not_on_a_part());
        }
        let Some(control) = library.control(&id) else {
            return fail(format!(
                "unknown control '{id}'; the library has {}",
                library.ids().join(", ")
            ));
        };
        let mut config = control.config.as_object().cloned().unwrap_or_default();
        config.extend(overrides.as_object().cloned().unwrap_or_default());
        let domain = out.entry(control.domain.clone()).or_insert_with(|| {
            let description = format!("{} controls", control.domain);
            json!({"description": description, "requirements": []})
        });
        if let Some(requirements) = domain["requirements"].as_array_mut() {
            requirements.push(Value::Object(object([
                ("requirement-url", control.requirement_url.clone()),
                ("config", Value::Object(js::ordered(config))),
            ])));
        }
    }
    let out = Value::Object(js::ordered(out));
    match bad_controls(&out) {
        Some(bad) => fail(bad),
        None => Ok(out),
    }
}

/// What a project did to the library's checks of one control. Added checks only tighten it.
fn changed_checks(own: &[&Value], used: &[&Value]) -> Vec<String> {
    let check_of = |v: &Value| v.get("check").map_or_else(String::new, js::text);
    own.iter()
        .filter(|check| !used.contains(check))
        .map(|check| {
            let name = check_of(check);
            let Some(other) = used.iter().find(|u| u.get("check") == check.get("check")) else {
                return format!("{name} check removed");
            };
            let keys = |v: &Value| {
                v.as_object()
                    .into_iter()
                    .flat_map(Map::keys)
                    .cloned()
                    .collect()
            };
            let mut fields: Vec<String> = keys(check);
            let more: Vec<String> = keys(other);
            fields.extend(more.into_iter().filter(|k| check.get(k).is_none()));
            fields.retain(|key| check.get(key) != other.get(key));
            format!("{name} check changed: {}", fields.join(", "))
        })
        .collect()
}

/// Something that can carry controls, the id it goes by, and the line of its controls.
pub(crate) struct Holder<'a> {
    pub value: &'a Value,
    /// Nothing for the design as a whole.
    pub element: Option<Value>,
    pub line: Option<usize>,
}

/// A control from the library is only checked if it points at the library's own requirement.
/// A project may adapt its checks to its own layout, which is reported so a reviewer sees it.
pub(crate) fn review(
    holders: &[Holder],
    library: &Library,
    line_of: &dyn Fn(&Value, &str) -> Option<usize>,
) -> Result<Vec<Finding>, DesignError> {
    let mut findings = Vec::new();
    for holder in holders {
        let Some(controls) = holder.value.get("controls") else {
            continue;
        };
        if let Some(bad) = bad_controls(controls) {
            return Err(DesignError::new(bad, holder.line));
        }
        let requirements = controls
            .as_object()
            .into_iter()
            .flat_map(Map::values)
            .flat_map(|domain| listed(domain.get("requirements")));
        for requirement in requirements {
            let Some(id) = requirement["config"]["control-id"].as_str() else {
                continue;
            };
            if id == RULE_WIDTH {
                return Err(DesignError::new(not_on_a_part(), holder.line));
            }
            if id == RULE_EXTRA {
                return Err(DesignError::new(extra_not_on_a_part(), holder.line));
            }
            let Some(own) = library.control(id) else {
                continue;
            };
            let element = holder.element.clone().unwrap_or(Value::Null);
            if requirement.get("requirement-url") != Some(&own.requirement_url) {
                let on = holder
                    .element
                    .as_ref()
                    .and_then(|_| holder.value.get("unique-id"))
                    .filter(|v| truthy(v) || v.is_string())
                    .map_or_else(|| "the design".to_string(), js::text);
                return Err(DesignError::new(
                    format!(
                        "{id} on '{on}' must use the library's requirement-url, {}",
                        js::text(&own.requirement_url)
                    ),
                    line_of(&element, id),
                ));
            }
            let used = listed(requirement["config"].get("enforcement"));
            for change in changed_checks(&listed(own.config.get("enforcement")), &used) {
                let message = format!("not checked as the library defines it: {change}");
                let mut finding = Finding::warning("standards", element.clone(), message);
                finding.control = Value::from(id);
                findings.push(finding);
            }
        }
    }
    Ok(findings)
}
