//! Waivers (`waivers.mjs`), and what is said about `accepted` entries, which only a repository check applies
//! (`unusable` and `acceptedProblems` of `accepted.mjs`).

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use crate::design::library::RULE_EXTRA;
use crate::design::{js, truthy};
use crate::draw::shapes::is_space;

const FIELDS: [&str; 8] = [
    "control",
    "element",
    "scope",
    "reason",
    "approved-by",
    "expires",
    "only",
    "rule",
];
const ACCEPTED: [&str; 6] = [
    "file",
    "control",
    "quote",
    "reason",
    "approved-by",
    "expires",
];

fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    let shaped = bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                *b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    shaped
        && chrono::NaiveDate::from_ymd_opt(
            text[..4].parse().unwrap_or(0),
            text[5..7].parse().unwrap_or(0),
            text[8..].parse().unwrap_or(0),
        )
        .is_some()
}

/// Text with something in it.
fn filled(map: &Map<String, Value>, key: &str) -> bool {
    map.get(key)
        .and_then(Value::as_str)
        .is_some_and(|text| !text.trim_matches(is_space).is_empty())
}

fn dated(map: &Map<String, Value>) -> Option<String> {
    let expires = map["expires"].as_str().unwrap_or_default();
    (!is_date(expires))
        .then(|| format!("\"expires\" must be a date written YYYY-MM-DD, not '{expires}'"))
}

/// Why a waiver cannot be used, or nothing.
pub fn problem(waiver: &Value) -> Option<String> {
    let Some(map) = waiver.as_object() else {
        return Some("a waiver is a map".into());
    };
    if let Some(extra) = map.keys().find(|key| !FIELDS.contains(&key.as_str())) {
        return Some(format!("a waiver has no key called '{extra}'"));
    }
    // A forgotten "element" must not quietly become a waiver of something else, so the design is named too.
    let design = map.contains_key("scope");
    if design && map.contains_key("element") {
        return Some("a waiver has \"element\" or \"scope\", not both".into());
    }
    if design && map["scope"] != "design" {
        return Some("\"scope\" can only be design; name one part with \"element\"".into());
    }
    let needed = [
        "control",
        if design { "scope" } else { "element" },
        "reason",
        "approved-by",
        "expires",
    ];
    if let Some(missing) = needed.iter().find(|key| !filled(map, key)) {
        return Some(format!("a waiver needs \"{missing}\""));
    }
    // Without the rule's name one waiver would cover every extra rule of a firewall.
    let extra = map["control"] == RULE_EXTRA;
    if extra && !filled(map, "rule") {
        return Some("a waiver needs \"rule\"".into());
    }
    if !extra && map.contains_key("rule") {
        return Some(format!("\"rule\" is only for {RULE_EXTRA}"));
    }
    if map.get("only").is_some_and(|only| only != "not-verified") {
        return Some("\"only\" can only be not-verified".into());
    }
    dated(map)
}

fn finding(severity: &str, source: &str, element: Value, control: Value, message: String) -> Value {
    json!({"severity": severity, "source": source, "element": element, "control": control, "message": message,
        "file": null, "line": null})
}

/// The part a waiver covers; null is the design as a whole, as in a finding.
fn covered(waiver: &Value) -> &Value {
    if waiver["scope"] == "design" {
        &Value::Null
    } else {
        &waiver["element"]
    }
}

fn said(value: &Value) -> String {
    js::text(value)
}

/// A waiver turns the errors of one control on one part, or on the design as a whole, into warnings, up to and
/// including its expiry date. It covers what that control could not verify too; with "only: not-verified" it covers
/// nothing else. Every waiver shows in the result, used or not.
pub fn apply_waivers(findings: Vec<Value>, waivers: &Value, today: &str) -> Vec<Value> {
    let mut rejected = Vec::new();
    let mut usable = Vec::new();
    for waiver in waivers.as_array().into_iter().flatten() {
        match problem(waiver) {
            Some(why) => {
                let held = |key| waiver.get(key).cloned().unwrap_or_default();
                let message = format!("waiver ignored: {why}");
                rejected.push(finding(
                    "error",
                    "standards",
                    held("element"),
                    held("control"),
                    message,
                ));
            }
            None => usable.push(waiver),
        }
    }
    let expires = |w: &Value| w["expires"].as_str().unwrap_or_default().to_string();
    let mut used = HashSet::new();
    let mut result: Vec<Value> = findings
        .into_iter()
        .map(|mut f| {
            let unverified = truthy(&f["unverified"]);
            let matching: Vec<usize> = (0..usable.len())
                .filter(|&i| {
                    let w = usable[i];
                    (unverified || f["severity"] == "error" && w["only"] != "not-verified")
                        && *covered(w) == f["element"]
                        && w["control"] == f["control"]
                        && f.get("rule").is_none_or(|rule| w["rule"] == *rule)
                })
                .collect();
            let Some(&first) = matching.first() else {
                return f;
            };
            used.extend(matching.iter().copied());
            let message = said(&f["message"]);
            let Some(current) = matching
                .iter()
                .map(|&i| usable[i])
                .find(|w| expires(w).as_str() >= today)
            else {
                f["message"] =
                    format!("{message} (waiver expired on {})", expires(usable[first])).into();
                return f;
            };
            if let Some(map) = f.as_object_mut() {
                map.shift_remove("unverified");
            }
            f["severity"] = "warning".into();
            f["message"] = format!(
                "{message} (waived by {} until {}: {})",
                said(&current["approved-by"]),
                expires(current),
                said(&current["reason"])
            )
            .into();
            f
        })
        .collect();
    result.extend(rejected);
    result.extend(
        usable
            .iter()
            .enumerate()
            .filter(|(i, _)| !used.contains(i))
            .map(|(_, w)| {
                let current = expires(w).as_str() >= today;
                let message = format!(
                    "waiver by {} until {} {}",
                    said(&w["approved-by"]),
                    expires(w),
                    if current {
                        "covers no error"
                    } else {
                        "has expired"
                    }
                );
                let severity = if current { "info" } else { "warning" };
                finding(
                    severity,
                    "standards",
                    covered(w).clone(),
                    w["control"].clone(),
                    message,
                )
            }),
    );
    result
}

/// Why an accepted entry cannot be used, or nothing.
fn unusable(entry: &Value) -> Option<String> {
    let Some(map) = entry.as_object() else {
        return Some("an accepted entry is a map".into());
    };
    if let Some(extra) = map.keys().find(|key| !ACCEPTED.contains(&key.as_str())) {
        return Some(format!("an accepted entry has no key called '{extra}'"));
    }
    if let Some(missing) = ACCEPTED.iter().find(|key| !filled(map, key)) {
        return Some(format!("an accepted entry needs \"{missing}\""));
    }
    dated(map)
}

/// What is said about a list that is not applied here, so a bad entry is seen before a scan.
pub fn accepted_problems(list: &Value) -> Vec<Value> {
    let entries = list.as_array().into_iter().flatten().enumerate();
    entries
        .filter_map(|(i, entry)| {
            let why = unusable(entry)?;
            let message = format!("acceptance ignored (entry {}): {why}", i + 1);
            Some(finding(
                "warning",
                "scan",
                Value::Null,
                Value::Null,
                message,
            ))
        })
        .collect()
}
