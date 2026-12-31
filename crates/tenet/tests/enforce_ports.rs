//! Which firewall rules let the whole internet reach a database or admin port.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};

fn arch(kind: &str) -> Value {
    design(vec![
        json!({"check": "tf-ports", "message": "m", "resources": [{"resource-type": kind}]}),
    ])
}

/// The control sits on the design.
fn on_design(mut arch: Value) -> Value {
    let controls = arch["nodes"][0]
        .as_object_mut()
        .unwrap()
        .remove("controls")
        .unwrap();
    arch["controls"] = controls;
    arch
}

fn faults(kind: &str, values: Value) -> Vec<String> {
    judge(
        &on_design(arch(kind)),
        &plan(vec![resource(&format!("{kind}.a"), values)]),
    )
    .violations
}

#[test]
fn an_open_rule_to_a_listed_port_fails() {
    let kind = "aws_security_group_rule";
    let rule = |cidr: &str, from: i64, to: i64| json!({"type": "ingress", "protocol": "tcp", "cidr_blocks": [cidr], "from_port": from, "to_port": to});
    let said = |text: &str| vec![format!("m [{kind}.a: {text}]")];
    assert_eq!(
        faults(kind, rule("0.0.0.0/0", 22, 23)),
        said("lets the whole internet (0.0.0.0/0) reach ports 22, 23")
    );
    assert_eq!(
        faults(kind, rule("128.0.0.0/1", 5432, 5432)),
        said("lets the whole internet (128.0.0.0/1) reach port 5432")
    );
    assert!(faults(kind, rule("10.0.0.0/8", 22, 22)).is_empty());
    assert!(faults(kind, rule("0.0.0.0/0", 443, 443)).is_empty());
    let db = "azurerm_redis_firewall_rule";
    assert_eq!(
        faults(db, json!({"start_ip": "0.0.0.0", "end_ip": "0.0.0.0"})),
        [format!(
            "m [{db}.a: lets the whole internet (0.0.0.0 to 0.0.0.0) reach the database]"
        )]
    );
    let nsg = "azurerm_network_security_rule";
    assert_eq!(
        faults(
            nsg,
            json!({"access": "Allow", "source_address_prefix": "*", "destination_port_range": "x-y"})
        ),
        [format!(
            "m [{nsg}.a: open to * and its port range cannot be read]"
        )]
    );
}

#[test]
fn a_finding_is_named_to_the_part_that_is_that_resource() {
    let mut arch = on_design(arch("aws_security_group_rule"));
    arch["nodes"][0]["metadata"] =
        json!([{"runtime": {"terraform-address": "aws_security_group_rule.a"}}]);
    let open = json!({"type": "ingress", "protocol": "-1", "cidr_blocks": ["0.0.0.0/0"]});
    let found = judge(
        &arch,
        &plan(vec![resource("aws_security_group_rule.a", open)]),
    );
    assert_eq!(found.violations.len(), 1);
    assert!(
        found.violations[0].starts_with("m [aws_security_group_rule.a: lets the whole internet"),
        "{:?}",
        found.violations
    );
}
