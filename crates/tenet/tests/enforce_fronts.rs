//! What faces clients: no plain HTTP, and nothing below TLS 1.2.
mod common;
mod plans;

use plans::{design, judge, plan, resource};
use serde_json::{Value, json};

fn front(kind: &str, address: &str) -> Value {
    let mut arch = design(vec![json!({"check": "tf-tls", "message": "m",
        "resources": [{"resource-type": kind, "front-door": true}]})]);
    arch["nodes"][0]["metadata"] = json!([{"runtime": {"terraform-address": address}}]);
    arch
}

fn faults(kind: &str, values: Value) -> Vec<String> {
    let address = format!("{kind}.a");
    judge(
        &front(kind, &address),
        &plan(vec![resource(&address, values)]),
    )
    .violations
}

#[test]
fn each_front_door_is_judged_by_what_it_does() {
    let said = |kind: &str, text: &str| vec![format!("m [{kind}.a: {text}]")];
    let lb = "aws_lb_listener";
    assert!(
        faults(
            lb,
            json!({"protocol": "HTTPS", "ssl_policy": "ELBSecurityPolicy-TLS13-1-2-2021-06"})
        )
        .is_empty()
    );
    assert_eq!(
        faults(
            lb,
            json!({"protocol": "HTTPS", "ssl_policy": "ELBSecurityPolicy-2016-08"})
        ),
        said(
            lb,
            "its TLS policy 'ELBSecurityPolicy-2016-08' accepts versions below 1.2"
        )
    );
    assert_eq!(
        faults(
            lb,
            json!({"protocol": "HTTP", "default_action": [{"type": "forward"}]})
        ),
        said(lb, "it serves plain HTTP")
    );
    assert!(faults(lb, json!({"protocol": "HTTP", "default_action": [{"type": "redirect", "redirect": [{"protocol": "HTTPS"}]}]})).is_empty());
    let cdn = "aws_cloudfront_distribution";
    assert_eq!(
        faults(
            cdn,
            json!({"viewer_certificate": [{"minimum_protocol_version": "TLSv1"}],
        "default_cache_behavior": [{"viewer_protocol_policy": "https-only"}]})
        ),
        said(cdn, "its lowest TLS version is 'TLSv1'")
    );
    let api = "aws_api_gateway_domain_name";
    assert!(faults(api, json!({})).is_empty());
    assert!(faults(api, json!({"security_policy": "TLS_1_2"})).is_empty());
    assert_eq!(
        faults(api, json!({"security_policy": "TLS_1_0"})),
        said(
            api,
            "its security policy 'TLS_1_0' accepts versions below 1.2"
        )
    );
    let gateway = "azurerm_application_gateway";
    assert_eq!(
        faults(
            gateway,
            json!({"http_listener": [{"name": "l", "protocol": "Http"}],
        "request_routing_rule": [{"http_listener_name": "l"}]})
        ),
        said(gateway, "listener 'l' serves plain HTTP")
    );
    let proxy = "google_compute_target_https_proxy";
    assert_eq!(
        faults(proxy, json!({})),
        said(
            proxy,
            "it has no SSL policy, and the default accepts TLS 1.0"
        )
    );
}

#[test]
fn a_listener_is_part_of_its_load_balancer() {
    let arch = front("aws_lb_listener", "aws_lb.b");
    let listener = resource(
        "aws_lb_listener.l",
        json!({"protocol": "HTTP", "load_balancer_arn": "arn:b",
        "default_action": [{"type": "forward"}]}),
    );
    let found = judge(
        &arch,
        &plan(vec![
            resource("aws_lb.b", json!({"arn": "arn:b"})),
            listener,
        ]),
    );
    assert_eq!(
        found.violations,
        ["m [aws_lb_listener.l: it serves plain HTTP]"]
    );
}
