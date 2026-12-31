//! What can be reached from the internet, and whether the design lets it be.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};
use tenet::py::ip::prefix;

/// As Python's `ipaddress.ip_network(text, strict=False).prefixlen` reads each.
#[test]
fn addresses_are_read_as_python_reads_them() {
    for (text, expected) in [
        ("0.0.0.0/0", Some(0)),
        ("0.0.0.0", Some(32)),
        ("0.0.0.0/1", Some(1)),
        ("128.0.0.0/1", Some(1)),
        ("10.0.0.0/8", Some(8)),
        ("10.1.2.3/7", Some(7)),
        ("10.1.2.3/8", Some(8)),
        ("1.2.3.4", Some(32)),
        ("1.2.3.4/32", Some(32)),
        ("1.2.3.4/33", None),
        ("1.2.3.4/08", Some(8)),
        ("1.2.3.4/008", Some(8)),
        ("1.2.3.4/-1", None),
        ("1.2.3.4/+1", None),
        ("1.2.3.4/ 1", None),
        ("1.2.3.4/", None),
        ("/8", None),
        ("1.2.3.4/1/2", None),
        ("01.2.3.4/1", None),
        ("1.2.3.04", None),
        ("1.2.3", None),
        ("1.2.3.4.5", None),
        ("256.0.0.0/1", None),
        ("1.2.3.4/255.0.0.0", Some(8)),
        ("1.2.3.4/254.0.0.0", Some(7)),
        ("1.2.3.4/0.0.0.0", Some(0)),
        ("1.2.3.4/255.255.255.255", Some(32)),
        ("1.2.3.4/0.255.255.255", Some(8)),
        ("1.2.3.4/1.255.255.255", Some(7)),
        ("1.2.3.4/255.0.255.0", None),
        ("1.2.3.4/128.0.0.0", Some(1)),
        ("0.0.0.0-255.255.255.255", None),
        ("*", None),
        ("", None),
        ("::/0", Some(0)),
        ("::", Some(128)),
        ("::1", Some(128)),
        ("2001:db8::/7", Some(7)),
        ("2001:db8::/129", None),
        ("::ffff:1.2.3.4/4", Some(4)),
        ("::ffff:01.2.3.4/4", None),
        ("1:2:3:4:5:6:7::/3", Some(3)),
        ("::2:3:4:5:6:7:8/3", Some(3)),
        ("1::2::3/1", None),
        ("fe80::1%eth0/5", Some(5)),
        ("fe80::1%/5", None),
        ("fe80::1%a%b/5", None),
        ("::/ffff::", None),
        ("::/00", Some(0)),
        ("12345::/1", None),
        ("g::/1", None),
        ("1.2.3.4%x", None),
        ("١.2.3.4/1", None),
        ("1.2.3.4/١", None),
    ] {
        assert_eq!(prefix(text), expected, "{text}");
    }
}

fn arch(metadata: Option<&str>) -> Value {
    let mut arch = design(vec![
        json!({"check": "tf-exposure", "message": "m", "resources": [
        {"resource-type": "azurerm_linux_web_app"}, {"resource-type": "aws_lb"}]}),
    ]);
    if let Some(address) = metadata {
        arch["nodes"][0]["metadata"] = json!([{"runtime": {"terraform-address": address}}]);
    }
    arch
}

#[test]
fn a_part_no_actor_connects_to_is_not_public() {
    let app = |values: Value| plan(vec![resource("azurerm_linux_web_app.a", values)]);
    let tied = arch(Some("azurerm_linux_web_app.a"));
    assert!(
        judge(&tied, &app(json!({"public_network_access_enabled": false})))
            .violations
            .is_empty()
    );
    assert_eq!(
        judge(&tied, &app(json!({}))).violations,
        ["m [azurerm_linux_web_app.a: reachable from the internet: \
        public_network_access_enabled is not false and ip_restriction_default_action is 'Allow']"]
    );
    let rule = json!({"site_config": [{"ip_restriction_default_action": "Deny",
        "ip_restriction": [{"name": "r", "action": "Allow", "ip_address": "10.0.0.0/8, 128.0.0.0/1"}]}]});
    assert_eq!(
        judge(&tied, &app(rule)).violations,
        ["m [azurerm_linux_web_app.a: allow rule 'r' lets everyone in (128.0.0.0/1)]"]
    );
    let lb = plan(vec![resource("aws_lb.b", json!({"internal": false}))]);
    assert_eq!(
        judge(&arch(Some("aws_lb.b")), &lb).violations,
        ["m [aws_lb.b: reachable from the internet: it is internet-facing (internal = false)]"]
    );
    let mut with_actor = arch(Some("aws_lb.b"));
    with_actor["nodes"]
        .as_array_mut()
        .unwrap()
        .push(json!({"unique-id": "u", "node-type": "actor", "name": "u", "description": "u"}));
    with_actor["relationships"] = json!([{"unique-id": "c", "relationship-type": {"connects": {"source": {"node": "u"}, "destination": {"node": "db"}}}}]);
    assert!(judge(&with_actor, &lb).violations.is_empty());
}
