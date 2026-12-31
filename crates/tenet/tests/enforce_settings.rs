//! `tf-settings`, `tf-encrypted` and `tf-tls` against a plan, with messages as tools/enforce.py
//! writes them.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};

fn settings(check: &str, resources: Value) -> Value {
    design(vec![
        json!({"check": check, "message": "m", "resources": resources}),
    ])
}

fn one(rule: Value) -> Value {
    let mut all = json!({"resource-type": "aws_db_instance", "attribute": "a"});
    for (key, value) in rule.as_object().unwrap() {
        all[key] = value.clone();
    }
    settings("tf-settings", json!([all]))
}

fn db(values: Value) -> Value {
    plan(vec![resource("aws_db_instance.db", values)])
}

fn unknown(mut plan: Value, marks: Value) -> Value {
    plan["resource_changes"] =
        json!([{"address": "aws_db_instance.db", "change": {"after_unknown": marks}}]);
    plan
}

/// A part that names its resource, so that "not tied" is not also said.
fn tied(mut arch: Value, address: Value) -> Value {
    arch["nodes"][0]["metadata"] = json!([{"runtime": {"terraform-address": address}}]);
    arch
}

fn faults(arch: &Value, plan: &Value) -> Vec<String> {
    judge(arch, plan).violations
}

#[test]
fn every_rule_must_hold() {
    let on = tied(one(json!({"equals": true})), json!("aws_db_instance.db"));
    assert!(faults(&on, &db(json!({"a": true}))).is_empty());
    assert_eq!(
        faults(&on, &db(json!({"a": false}))),
        ["m [aws_db_instance.db: a = False]"]
    );
    assert_eq!(
        faults(&on, &db(json!({}))),
        ["m [aws_db_instance.db: a is not set, or not known until apply]"]
    );
    // Not known until apply is never met.
    assert_eq!(
        faults(&on, &unknown(db(json!({})), json!({"a": true}))),
        ["m [aws_db_instance.db: a is not known until apply]"]
    );
    assert_eq!(
        faults(&on, &unknown(db(json!({"a": true})), json!({"a": true}))),
        ["m [aws_db_instance.db: a is not known until apply]"]
    );
    let ok = tied(
        one(json!({"equals": true, "absent-ok": true})),
        json!("aws_db_instance.db"),
    );
    assert!(faults(&ok, &db(json!({}))).is_empty());
    let present = tied(one(json!({"present": true})), json!("aws_db_instance.db"));
    assert!(faults(&present, &unknown(db(json!({})), json!({"a": true}))).is_empty());
    assert_eq!(
        faults(&present, &db(json!({}))),
        ["m [aws_db_instance.db: a is not set, or not known until apply]"]
    );
    let either = tied(
        settings(
            "tf-settings",
            json!([
        {"resource-type": "aws_db_instance", "attribute": "a", "equals": true, "one-of": true},
        {"resource-type": "aws_db_instance", "attribute": "b.c", "in": ["x"], "one-of": true}]),
        ),
        json!("aws_db_instance.db"),
    );
    assert!(faults(&either, &db(json!({"b": [{"c": "x"}]}))).is_empty());
    assert_eq!(
        faults(&either, &db(json!({"b": []}))),
        ["m [aws_db_instance.db: a or b.c is not set, or not known until apply]"]
    );
}

#[test]
fn a_part_is_judged_by_its_own_resources() {
    let two = plan(vec![
        resource("aws_db_instance.a[0]", json!({"a": true})),
        resource("aws_db_instance.a[1]", json!({"a": true})),
        resource("aws_db_instance.b", json!({"a": false})),
    ]);
    let rule = one(json!({"equals": true}));
    assert!(faults(&tied(rule.clone(), json!("aws_db_instance.a")), &two).is_empty());
    assert_eq!(
        faults(
            &tied(
                rule.clone(),
                json!(["aws_db_instance.b", "aws_db_instance.c"])
            ),
            &two
        ),
        [
            "m [aws_db_instance.c is not in the plan]",
            "m [aws_db_instance.b: a = False]"
        ]
    );
    let loose = judge(&rule, &two);
    assert_eq!(loose.violations, ["m [aws_db_instance.b: a = False]"]);
    assert!(
        loose
            .unverified
            .iter()
            .any(|m| m.contains("not tied to a resource")),
        "{:?}",
        loose.unverified
    );
    assert_eq!(
        faults(&rule, &plan(vec![])),
        ["m [could not be judged: no listed data store in plan]"]
    );
    let note = judge(
        &settings(
            "tf-encrypted",
            json!([{"resource-type": "aws_db_instance", "unverifiable": true}]),
        ),
        &db(json!({})),
    );
    assert!(note.violations.is_empty());
    assert!(
        note.unverified
            .iter()
            .any(|m| m
                .contains("aws_db_instance.db: encryption at rest cannot be told from the plan")),
        "{:?}",
        note.unverified
    );
}

#[test]
fn a_setting_held_by_name_is_judged_by_its_block() {
    let rule = tied(
        settings(
            "tf-tls",
            json!([{"resource-type": "aws_db_parameter_group", "attribute": "value",
        "equals": "1", "when": {"name": "rds.force_ssl"}, "each": "parameter"}]),
        ),
        json!("aws_db_parameter_group.p"),
    );
    let group = |parameters: Value| {
        plan(vec![resource(
            "aws_db_parameter_group.p",
            json!({"parameter": parameters}),
        )])
    };
    assert!(
        faults(
            &rule,
            &group(json!([{"name": "rds.force_ssl", "value": "1"}]))
        )
        .is_empty()
    );
    assert_eq!(
        faults(
            &rule,
            &group(json!([{"name": "x"}, {"name": "rds.force_ssl", "value": "0"}]))
        ),
        ["m [aws_db_parameter_group.p: rds.force_ssl = '0']"]
    );
}
