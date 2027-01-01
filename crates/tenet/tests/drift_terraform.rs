//! `tenet drift --terraform`: resources against parts, with the cases of tests/test_drift.py.
mod common;

use serde_json::{Value, json};
use std::path::PathBuf;

fn part(id: &str, runtime: Value) -> Value {
    json!({"unique-id": id, "node-type": "service", "metadata": [{"runtime": runtime}]})
}

fn written(name: &str, text: &str) -> PathBuf {
    let path = common::scratch().join(name);
    std::fs::write(&path, text).unwrap();
    path
}

fn state(resources: Value) -> String {
    json!({"values": {"root_module": {"resources": resources}}}).to_string()
}

fn resource(address: &str, kind: &str, values: Value, sensitive: Value) -> Value {
    json!({"address": address, "type": kind, "mode": "managed", "values": values,
           "sensitive_values": sensitive})
}

struct Ran {
    code: i32,
    out: String,
    err: String,
}

fn run(nodes: Value, plan: &str, more: &[&str]) -> Ran {
    let arch = written(
        "a.json",
        &json!({"nodes": nodes, "relationships": []}).to_string(),
    );
    let plan = written("show.json", plan);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["drift", "--arch"])
        .arg(&arch)
        .arg("--terraform")
        .arg(&plan)
        .args(more)
        .output()
        .unwrap();
    Ran {
        code: out.status.code().unwrap(),
        out: String::from_utf8_lossy(&out.stdout).into(),
        err: String::from_utf8_lossy(&out.stderr).into(),
    }
}

#[test]
fn what_the_python_tests_of_drift_give_is_printed() {
    common::replay("test_drift", |_| true);
}

#[test]
fn a_sensitive_value_is_not_printed() {
    let plan = state(json!([resource(
        "aws_db_instance.a",
        "aws_db_instance",
        json!({"username": "hunter2", "tags": {"k": "hunter3"}}),
        json!({"username": true, "tags": {"k": true}}),
    )]));
    let nodes = json!([part(
        "db",
        json!({"terraform-address": "aws_db_instance.a",
                                         "username": "x", "tags": {}})
    )]);
    let ran = run(nodes, &plan, &[]);
    assert_eq!(ran.code, 1);
    assert!(
        ran.out
            .contains("username is (sensitive) deployed, model says 'x'"),
        "{}",
        ran.out
    );
    assert!(!ran.out.contains("hunter"), "{}", ran.out);
}

#[test]
fn only_the_types_asked_for_are_reported_and_a_gone_address_is_missing() {
    let plan = state(json!([
        resource("aws_db_instance.a", "aws_db_instance", json!({}), json!({})),
        resource("aws_s3_bucket.b", "aws_s3_bucket", json!({}), json!({})),
    ]));
    let nodes = json!([part(
        "db",
        json!({"terraform-address":
        ["aws_db_instance.a", "aws_db_instance.gone"]})
    )]);
    let ran = run(nodes, &plan, &["--tf-types", "aws_sqs_queue"]);
    assert!(
        ran.out
            .contains("MISSING  node 'db' maps to 'aws_db_instance.gone', not deployed")
    );
    assert!(!ran.out.contains("UNMODELLED"), "{}", ran.out);
    assert_eq!(ran.code, 1);
}

#[test]
fn a_file_that_is_no_plan_exits_2_and_json_exits_1_only_for_errors() {
    let ran = run(json!([]), "[]", &[]);
    assert_eq!(ran.code, 2);
    assert!(
        ran.err
            .contains("show.json: not the output of `terraform show -json`"),
        "{}",
        ran.err
    );
    let ran = run(json!([]), &state(json!([])), &[]);
    assert!(ran.err.contains("has no resources"), "{}", ran.err);
    // A warning alone.
    let plan = state(json!([resource(
        "aws_s3_bucket.b",
        "aws_s3_bucket",
        json!({}),
        json!({})
    )]));
    assert_eq!(run(json!([]), &plan, &["--json"]).code, 0);
    assert_eq!(run(json!([]), &plan, &[]).code, 1);
}
