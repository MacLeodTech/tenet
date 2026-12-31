//! Settings held in their own resource, and bucket policies, against a plan.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};

const SERVER: &str = "azurerm_postgresql_flexible_server";
const SETTING: &str = "azurerm_postgresql_flexible_server_configuration";

fn tied(mut arch: Value, address: &str) -> Value {
    arch["nodes"][0]["metadata"] = json!([{"runtime": {"terraform-address": address}}]);
    arch
}

fn tls() -> Value {
    design(vec![
        json!({"check": "tf-tls", "message": "m", "resources": [
        {"resource-type": SETTING, "attribute": "value", "equals": "on", "when": {"name": "require_secure_transport"}}]}),
    ])
}

#[test]
fn a_setting_is_judged_for_the_server_it_names() {
    let server = |n: &str| resource(&format!("{SERVER}.{n}"), json!({"id": format!("/{n}")}));
    let setting = |n: &str, server: &str, value: &str| {
        resource(
            &format!("{SETTING}.{n}"),
            json!({"server_id": server, "name": "require_secure_transport", "value": value}),
        )
    };
    let a = format!("{SERVER}.a");
    let fine = plan(vec![
        server("a"),
        server("b"),
        setting("a", "/a", "on"),
        setting("b", "/b", "off"),
    ]);
    assert!(judge(&tied(tls(), &a), &fine).violations.is_empty());
    let wrong = plan(vec![
        server("a"),
        server("b"),
        setting("a", "/a", "off"),
        setting("b", "/b", "on"),
    ]);
    assert_eq!(
        judge(&tied(tls(), &a), &wrong).violations,
        [format!("m [{SETTING}.a: require_secure_transport = 'off']")]
    );
    // Which server a setting is for cannot be told: it counts for every one.
    let unnamed = plan(vec![
        server("a"),
        server("b"),
        setting("b", "/elsewhere", "off"),
    ]);
    assert_eq!(
        judge(&tied(tls(), &a), &unnamed).violations,
        [format!("m [{SETTING}.b: require_secure_transport = 'off']")]
    );
}

#[test]
fn a_bucket_needs_a_policy_that_refuses_plain_requests() {
    let arch = design(vec![json!({"check": "tf-tls", "message": "m",
        "resources": [{"resource-type": "aws_s3_bucket", "tls-only-policy": true}]})]);
    let arch = tied(arch, "aws_s3_bucket.b");
    let bucket = resource("aws_s3_bucket.b", json!({"bucket": "files"}));
    let policy = |resources: &str, secure: &str| {
        let text = json!({"Statement": [{"Effect": "Deny", "Principal": "*", "Action": "s3:*", "Resource": resources,
            "Condition": {"Bool": {"aws:SecureTransport": secure}}}]});
        resource(
            "aws_s3_bucket_policy.p",
            json!({"bucket": "files", "policy": text.to_string()}),
        )
    };
    let with = |p: Value| judge(&arch, &plan(vec![bucket.clone(), p])).violations;
    assert!(with(policy("arn:aws:s3:::files/*", "false")).is_empty());
    let refused =
        ["m [aws_s3_bucket.b: its bucket policy does not refuse requests made without TLS]"];
    assert_eq!(with(policy("arn:aws:s3:::files/a", "false")), refused);
    assert_eq!(with(policy("arn:aws:s3:::other/*", "false")), refused);
    assert_eq!(with(policy("arn:aws:s3:::files/*", "true")), refused);
    assert_eq!(
        judge(&arch, &plan(vec![bucket.clone()])).violations,
        ["m [aws_s3_bucket.b: no bucket policy refuses requests made without TLS]"]
    );
    let hidden = judge(
        &arch,
        &plan(vec![
            bucket.clone(),
            resource("aws_s3_bucket_policy.p", json!({"bucket": "files"})),
        ]),
    );
    assert!(hidden.violations.is_empty());
    assert!(
        hidden
            .unverified
            .iter()
            .any(|m| m.contains("cannot be told from the plan")),
        "{:?}",
        hidden.unverified
    );
}
