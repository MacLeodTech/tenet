//! `enforce --tfshow`: reading a plan, and `tf-attribute`. Messages are those of tools/enforce.py.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};
use std::path::PathBuf;
use tenet::enforce;

fn private(rule: Value) -> Value {
    let mut check = json!({"check": "tf-attribute", "resource-type": "aws_db_instance",
        "attribute": "public", "message": "private"});
    for (key, value) in rule.as_object().unwrap() {
        check[key] = value.clone();
    }
    design(vec![check])
}

fn db(values: Value, marks: Value) -> Value {
    let mut r = resource("aws_db_instance.db", values);
    r["sensitive_values"] = marks;
    plan(vec![r])
}

#[test]
fn every_resource_of_the_type_must_have_the_value() {
    let off = private(json!({"equals": false}));
    assert!(
        judge(&off, &db(json!({"public": false}), json!({})))
            .violations
            .is_empty()
    );
    // As Python compares: a boolean is the number it stands for, and text is not.
    assert!(
        judge(&off, &db(json!({"public": 0}), json!({})))
            .violations
            .is_empty()
    );
    for (value, shown) in [
        (json!(true), "True"),
        (json!("false"), "'false'"),
        (json!(null), "None"),
        (json!(1.5), "1.5"),
    ] {
        let found = judge(&off, &db(json!({"public": value}), json!({})));
        assert_eq!(
            found.violations,
            [format!("private [aws_db_instance.db: public = {shown}]")]
        );
    }
    let found = judge(
        &off,
        &db(json!({"public": "s3cr3t"}), json!({"public": true})),
    );
    assert_eq!(
        found.violations,
        ["private [aws_db_instance.db: public = (sensitive)]"]
    );
    let of = private(json!({"in": [1, "a"]}));
    assert!(
        judge(&of, &db(json!({"public": true}), json!({})))
            .violations
            .is_empty()
    );
    assert_eq!(
        judge(&of, &db(json!({"public": "b"}), json!({})))
            .violations
            .len(),
        1
    );
    assert_eq!(
        judge(&off, &plan(vec![])).violations,
        ["private [no aws_db_instance in plan]"]
    );
    // A resource of a module inside a module is found too.
    let deep = json!({"planned_values": {"root_module": {"child_modules": [{"child_modules": [
        {"resources": [resource("aws_db_instance.db", json!({"public": true}))]}]}]}}});
    assert_eq!(judge(&off, &deep).violations.len(), 1);
}

fn run_file(text: &[u8], name: &str) -> Vec<String> {
    let dir = common::scratch();
    let file: PathBuf = dir.join(name);
    std::fs::write(&file, text).unwrap();
    let options = enforce::Options {
        repo: dir,
        tfshow: Some(file),
        ..Default::default()
    };
    let report = enforce::run(&private(json!({"equals": false})), &options).unwrap();
    report
        .violations
        .iter()
        .map(|f| f.json["message"].as_str().unwrap().into())
        .collect()
}

#[test]
fn a_plan_is_read_as_windows_writes_it_and_refused_otherwise() {
    let text = db(json!({"public": false}), json!({})).to_string();
    for bytes in [
        [b"\xef\xbb\xbf".as_slice(), text.as_bytes()].concat(),
        [0xff, 0xfe]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
            .collect(),
        [0xfe, 0xff]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_be_bytes))
            .collect(),
    ] {
        assert!(run_file(&bytes, "plan.json").is_empty());
    }
    let not = "not the output of `terraform show -json` or `tofu show -json`";
    for bad in [
        "",
        "[1]",
        "{\"a\": NaN}",
        "no",
        &("[".repeat(100_000) + &"]".repeat(100_000)),
    ] {
        assert_eq!(
            run_file(bad.as_bytes(), "plan.json"),
            [format!("private [plan.json: {not}]")]
        );
    }
    assert_eq!(
        run_file(text.as_bytes(), "x.env"),
        ["private [x.env: environment files are not read]"]
    );
}

#[test]
fn a_deep_plan_is_read_and_a_wrong_one_ends_the_run() {
    let mut module =
        json!({"resources": [resource("aws_db_instance.db", json!({"public": false}))]});
    for _ in 0..80 {
        module = json!({"child_modules": [module]});
    }
    let deep = json!({"planned_values": {"root_module": module}});
    assert!(
        judge(&private(json!({"equals": false})), &deep)
            .violations
            .is_empty()
    );
    let dir = common::scratch();
    let file = dir.join("plan.json");
    std::fs::write(
        &file,
        r#"{"values": {"root_module": {"resources": [{"address": "a"}]}}}"#,
    )
    .unwrap();
    let options = enforce::Options {
        repo: dir,
        tfshow: Some(file),
        ..Default::default()
    };
    let why = enforce::run(&private(json!({"equals": false})), &options)
        .err()
        .unwrap();
    assert!(why.starts_with("control SEC-1: "), "{why}");
}
