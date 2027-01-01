//! Waivers (`waivers.mjs`, and `waivers.test.mjs`).

use serde_json::{Value, json};
use tenet::check::waivers::apply_waivers;

const TODAY: &str = "2026-12-24";

fn error() -> Value {
    json!({"severity": "error", "source": "standards", "element": "api", "control": "SEC-LOG-01",
        "message": "missing", "file": null, "line": null})
}

fn waiver() -> Value {
    json!({"control": "SEC-LOG-01", "element": "api", "reason": "batch only", "approved-by": "security",
        "expires": "2027-03-01"})
}

fn with(mut value: Value, key: &str, held: Value) -> Value {
    value[key] = held;
    value
}

fn without(mut value: Value, key: &str) -> Value {
    value.as_object_mut().unwrap().remove(key);
    value
}

fn apply(findings: &[Value], waivers: &[Value]) -> Vec<Value> {
    apply_waivers(findings.to_vec(), &json!(waivers), TODAY)
}

fn message(finding: &Value) -> &str {
    finding["message"].as_str().unwrap()
}

#[test]
fn a_valid_waiver_turns_the_error_into_a_warning() {
    let found = apply(&[error()], &[waiver()]);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["severity"], "warning");
    assert_eq!(
        message(&found[0]),
        "missing (waived by security until 2027-03-01: batch only)"
    );
    assert_eq!(
        apply(&[error()], &[with(waiver(), "expires", json!(TODAY))])[0]["severity"],
        "warning"
    );
}

#[test]
fn an_expired_waiver_leaves_the_error() {
    let found = apply(
        &[error()],
        &[with(waiver(), "expires", json!("2026-12-23"))],
    );
    assert_eq!(found[0]["severity"], "error");
    assert!(message(&found[0]).contains("expired on 2026-12-23"));
}

#[test]
fn a_waiver_only_covers_its_own_control_and_part() {
    for other in [
        with(waiver(), "element", json!("db")),
        with(waiver(), "control", json!("SEC-TLS-01")),
    ] {
        assert_eq!(apply(&[error()], &[other])[0]["severity"], "error");
    }
}

#[test]
fn a_wrong_waiver_is_itself_an_error_and_waives_nothing() {
    for (broken, expected) in [
        (without(waiver(), "approved-by"), "approved-by"),
        (with(waiver(), "reason", json!("")), "reason"),
        (with(waiver(), "expires", json!("never")), "expires"),
        (with(waiver(), "expires", json!("2027-02-30")), "expires"),
        (with(waiver(), "approver", json!("x")), "approver"),
        (json!("SEC-LOG-01"), "map"),
    ] {
        let found = apply(&[error()], std::slice::from_ref(&broken));
        assert_eq!(found[0]["severity"], "error", "{broken}");
        assert_eq!(found[1]["severity"], "error");
        assert!(
            message(&found[1]).contains(expected),
            "{}",
            message(&found[1])
        );
    }
}

#[test]
fn a_waiver_that_covers_nothing_still_shows() {
    let found = apply(&[], &[waiver()]);
    assert_eq!(found[0]["severity"], "info");
    assert!(message(&found[0]).contains("security"));
    let old = with(waiver(), "expires", json!("2020-01-01"));
    assert_eq!(apply(&[], &[old])[0]["severity"], "warning");
}

#[test]
fn a_design_wide_waiver_covers_the_whole_design_and_no_part() {
    let design_error = with(error(), "element", Value::Null);
    let design_waiver = with(without(waiver(), "element"), "scope", json!("design"));
    let found = apply(
        std::slice::from_ref(&design_error),
        std::slice::from_ref(&design_waiver),
    );
    assert_eq!((found.len(), &found[0]["severity"]), (1, &json!("warning")));
    assert_eq!(apply(&[error()], &[design_waiver])[0]["severity"], "error");
    assert_eq!(apply(&[design_error], &[waiver()])[0]["severity"], "error");
}

#[test]
fn a_waiver_names_a_part_or_the_design() {
    let design_error = with(error(), "element", Value::Null);
    let partless = without(waiver(), "element");
    for broken in [
        partless.clone(),
        with(waiver(), "scope", json!("design")),
        with(partless, "scope", json!("everything")),
    ] {
        let found = apply(
            std::slice::from_ref(&design_error),
            std::slice::from_ref(&broken),
        );
        assert_eq!(found[0]["severity"], "error", "{broken}");
        let said = message(&found[1]);
        assert!(said.contains("element") || said.contains("scope"), "{said}");
    }
}

/// What a check could not verify is covered too, and no longer says it was not verified.
#[test]
fn a_waiver_covers_what_could_not_be_verified() {
    let open = with(
        with(error(), "severity", json!("warning")),
        "unverified",
        json!(true),
    );
    let only = with(waiver(), "only", json!("not-verified"));
    let found = apply(&[open, error()], &[only]);
    assert!(found[0].get("unverified").is_none());
    assert_eq!(found[1]["severity"], "error");
    let keys: Vec<&String> = found[0].as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        [
            "severity", "source", "element", "control", "message", "file", "line"
        ]
    );
}
