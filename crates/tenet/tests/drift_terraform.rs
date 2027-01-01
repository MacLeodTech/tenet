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

#[test]
fn the_last_part_of_an_id_stands_for_it() {
    let lambda = resource(
        "aws_lambda_function.f",
        "aws_lambda_function",
        json!({}),
        json!({}),
    );
    let bucket = resource("aws_s3_bucket.b", "aws_s3_bucket", json!({}), json!({}));
    let ran = run(
        json!([
            part("f", json!({"terraform-address": "aws_lambda_function.f"})),
            part("f", json!({"terraform-address": "aws_s3_bucket.b"})),
        ]),
        &state(json!([lambda, bucket])),
        &[],
    );
    assert_eq!(ran.code, 1, "{}{}", ran.out, ran.err);
    assert!(
        ran.out.contains("UNMODELLED  aws_lambda_function.f"),
        "{}",
        ran.out
    );
}

/// Unlike Python, which prints it: a value Terraform marks sensitive is never printed.
#[test]
fn a_name_held_in_a_sensitive_value_is_not_printed() {
    let role = resource("aws_iam_role.r", "aws_iam_role", json!({}), json!({}));
    let lambda = resource(
        "aws_lambda_function.fn",
        "aws_lambda_function",
        json!({}),
        json!({}),
    );
    let text = |action: &str| {
        json!({"Statement": [{"Effect": "Allow", "Action": action, "Resource": "*"}]}).to_string()
    };
    let inline = resource(
        "aws_iam_role_policy.p",
        "aws_iam_role_policy",
        json!({"policy": text("hunter2secret:x")}),
        json!({"policy": true}),
    );
    let managed = resource(
        "aws_iam_role_policy_attachment.m",
        "aws_iam_role_policy_attachment",
        json!({"policy_arn": "arn:aws:iam::aws:policy/hunter2secret"}),
        json!({"policy_arn": true}),
    );
    let own = resource(
        "aws_iam_policy.own",
        "aws_iam_policy",
        json!({"policy": text("hunter2secret:y")}),
        json!({"policy": true}),
    );
    let attached = resource(
        "aws_iam_role_policy_attachment.o",
        "aws_iam_role_policy_attachment",
        json!({}),
        json!({}),
    );
    let azure = resource(
        "azurerm_role_assignment.a",
        "azurerm_role_assignment",
        json!({"role_definition_name": "hunter2secret",
               "scope": "/subscriptions/0"}),
        json!({"role_definition_name": true}),
    );
    let role_of = json!({"references": ["aws_iam_role.r.name", "aws_iam_role.r"]});
    let block = |address: &str, kind: &str, expressions: Value| json!({"address": address, "type": kind, "mode": "managed", "expressions": expressions});
    let config = json!([
        block(
            "aws_lambda_function.fn",
            "aws_lambda_function",
            json!({"role": {"references": ["aws_iam_role.r.arn", "aws_iam_role.r"]}})
        ),
        block("aws_iam_role.r", "aws_iam_role", json!({})),
        block(
            "aws_iam_role_policy.p",
            "aws_iam_role_policy",
            json!({"role": role_of})
        ),
        block(
            "aws_iam_role_policy_attachment.m",
            "aws_iam_role_policy_attachment",
            json!({"role": role_of})
        ),
        block("aws_iam_policy.own", "aws_iam_policy", json!({})),
        block(
            "aws_iam_role_policy_attachment.o",
            "aws_iam_role_policy_attachment",
            json!({"role": role_of,
                     "policy_arn": {"references": ["aws_iam_policy.own.arn", "aws_iam_policy.own"]}})
        ),
        block(
            "azurerm_role_assignment.a",
            "azurerm_role_assignment",
            json!({"principal_id": {"references": ["aws_iam_role.r.id", "aws_iam_role.r"]},
                     "scope": {"constant_value": "/subscriptions/0"}})
        ),
    ]);
    let plan = json!({
        "planned_values": {"root_module": {"resources": [lambda, role, inline, managed, own, attached, azure]}},
        "configuration": {"root_module": {"resources": config}}});
    let parts = json!([part(
        "fn",
        json!({"terraform-address": "aws_lambda_function.fn"})
    )]);
    let ran = run(parts, &plan.to_string(), &[]);
    assert!(!ran.out.contains("hunter2secret"), "{}", ran.out);
    for grant in ["p", "m", "o"] {
        assert!(
            ran.out.lines().any(|l| l.contains("not known here")
                && l.contains("(sensitive) (aws_iam_role")
                && (l.contains(&format!("policy.{grant})"))
                    || l.contains(&format!("attachment.{grant})")))),
            "{grant}: {}",
            ran.out
        );
    }
    assert!(
        ran.out.contains("(sensitive) (azurerm_role_assignment.a)"),
        "{}",
        ran.out
    );
}
