//! Smaller differences the review of `enforce --tfshow` left: huge numbers, rules written in
//! another order, and node ids that Python holds as one.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};

/// Through text, as the files are read: `json!` cannot hold these numbers.
fn read(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

#[test]
fn a_number_beyond_64_bits_keeps_its_digits() {
    let arch = |wanted: &str| {
        design(vec![read(&format!(
            r#"{{"check": "tf-attribute", "message": "m", "resource-type": "db_x",
                "attribute": "size", "equals": {wanted}}}"#
        ))])
    };
    let found = plan(vec![resource(
        "db_x.a",
        read(r#"{"size": 100000000000000000001}"#),
    )]);
    assert_eq!(
        judge(&arch("100000000000000000000"), &found).violations,
        ["m [db_x.a: size = 100000000000000000001]"]
    );
    assert!(
        judge(&arch("100000000000000000001"), &found)
            .violations
            .is_empty()
    );
    // A float is still a float, however it is written.
    let found = plan(vec![resource("db_x.a", read(r#"{"size": 1.50e1}"#))]);
    assert_eq!(
        judge(&arch("16"), &found).violations,
        ["m [db_x.a: size = 15.0]"]
    );
    assert!(judge(&arch("15"), &found).violations.is_empty());
}

#[test]
fn rules_written_in_another_order_are_the_same_rules() {
    const SERVER: &str = "azurerm_postgresql_flexible_server";
    const SETTING: &str = "azurerm_postgresql_flexible_server_configuration";
    let node = |id: &str, rule: &str| {
        json!({"unique-id": id, "node-type": "database", "controls": {"c": {"requirements": [
            {"config": {"control-id": "SEC-1", "enforcement": [
                {"check": "tf-tls", "message": "m", "resources": [read(rule)]}]}}]}}})
    };
    let mut named = node(
        "named",
        &format!(
            r#"{{"resource-type": "{SETTING}", "attribute": "value", "equals": "on",
                "when": {{"name": "require_secure_transport"}}}}"#
        ),
    );
    named["metadata"] = json!([{"runtime": {"terraform-address": format!("{SERVER}.a")}}]);
    let unnamed = node(
        "unnamed",
        &format!(
            r#"{{"when": {{"name": "require_secure_transport"}}, "equals": "on",
                "attribute": "value", "resource-type": "{SETTING}"}}"#
        ),
    );
    let found = plan(vec![
        resource(&format!("{SERVER}.a"), json!({"id": "/a"})),
        resource(
            &format!("{SETTING}.a"),
            json!({"server_id": "/a", "name": "require_secure_transport", "value": "off"}),
        ),
    ]);
    let arch = json!({"nodes": [unnamed, named]});
    assert_eq!(
        judge(&arch, &found).violations,
        [format!("m [{SETTING}.a: require_secure_transport = 'off']")]
    );
}

#[test]
fn a_container_named_true_holds_what_node_1_is_made_of() {
    for container in [json!(true), json!(1.0)] {
        let arch = json!({
            "nodes": [
                {"unique-id": 1, "node-type": "system", "controls": {"c": {"requirements": [
                    {"config": {"control-id": "SEC-1", "enforcement": [
                        {"check": "tf-exposure", "message": "m",
                         "resources": [{"resource-type": "azurerm_linux_web_app"}]}]}}]}}},
                {"unique-id": "w", "node-type": "service"},
            ],
            "relationships": [{"unique-id": "r", "relationship-type":
                {"composed-of": {"container": container, "nodes": ["w"]}}}],
        });
        let told = judge(&arch, &plan(vec![]));
        assert!(
            told.unverified
                .iter()
                .any(|m| m.contains("'w' has no runtime.terraform-address")),
            "{container}: {:?}",
            told.unverified
        );
    }
}

#[test]
fn numbers_at_the_edges_are_read_as_before() {
    assert!(tenet::py::json("1e400").is_err());
    let equal = |a: &str, b: &str| tenet::py::equal(&read(a), &read(b));
    assert!(!equal("10000000000000000000000000000000000000001", "1e40"));
    assert!(equal("-0", "0") && equal("-0.0", "0") && equal("2.50", "2.5"));
    assert_eq!(tenet::py::json("1.50e1").unwrap().to_string(), "15.0");
}
