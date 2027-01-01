//! `tf-ports` on Kubernetes manifests, with the cases of tests/test_kube_ports.py.
mod common;

use serde_json::{Value, json};
use tenet::enforce::{self, Input, Report};

fn db(container: Value) -> Value {
    let mut spec = json!({"name": "c", "image": "x:1"});
    for (key, value) in container.as_object().unwrap() {
        spec[key] = value.clone();
    }
    pod_spec(json!({"containers": [spec]}))
}

fn pod_spec(spec: Value) -> Value {
    json!({"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": "api"},
           "spec": {"template": {"metadata": {"labels": {"app": "api"}}, "spec": spec}}})
}

fn service(spec: Value) -> Value {
    let mut service = json!({"apiVersion": "v1", "kind": "Service", "metadata": {"name": "api-out"},
        "spec": {"type": "LoadBalancer", "selector": {"app": "api"}, "ports": [{"port": 5432}]}});
    for (key, value) in spec.as_object().unwrap() {
        match key.as_str() {
            "annotations" => service["metadata"]["annotations"] = value.clone(),
            _ => service["spec"][key] = value.clone(),
        }
    }
    service
}

fn inner(spec: Value) -> Value {
    let mut service = service(spec);
    service["spec"]["type"] = json!("ClusterIP");
    service
}

fn route(kind: &str, number: i64, parent: Value, backend: Value) -> Value {
    let mut to = json!({"name": "api-out", "port": number});
    for (key, value) in backend.as_object().unwrap() {
        to[key] = value.clone();
    }
    let mut route = json!({"apiVersion": "gateway.networking.k8s.io/v1", "kind": kind,
        "metadata": {"name": "r"}, "spec": {"rules": [{"backendRefs": [to]}]}});
    if !parent.is_null() {
        route["spec"]["parentRefs"] = json!([parent]);
    }
    route
}

fn attached(number: i64) -> Value {
    route("TCPRoute", number, json!({"name": "gw"}), json!({}))
}

fn gateway(number: i64, protocol: &str) -> Value {
    json!({"apiVersion": "gateway.networking.k8s.io/v1", "kind": "Gateway", "metadata": {"name": "gw"},
           "spec": {"listeners": [{"name": "l", "protocol": protocol, "port": number}]}})
}

fn controls() -> Value {
    json!({"ports": {"requirements": [{"config": {"control-id": "SEC-PORT-01", "enforcement": [
        {"check": "tf-ports", "message": "m", "resources": [{"resource-type": "aws_security_group"}]}]}}]}})
}

fn run(arch: &Value, objects: &[Value], only: Option<Input>) -> Report {
    let dir = common::scratch();
    let text: Vec<String> = objects.iter().map(Value::to_string).collect();
    std::fs::write(dir.join("k8s.yaml"), text.join("\n---\n")).unwrap();
    let options = enforce::Options {
        kubernetes: Some(dir.join("k8s.yaml")),
        repo: dir,
        only,
        ..Default::default()
    };
    enforce::run(arch, &options).unwrap()
}

fn said(findings: &[enforce::findings::Finding]) -> Vec<String> {
    findings
        .iter()
        .map(|f| f.json["message"].as_str().unwrap().to_string())
        .collect()
}

/// (violations, not verified) of the control on the design, for manifests alone.
fn port(objects: &[Value]) -> (Vec<String>, Vec<String>) {
    let arch =
        json!({"nodes": [{"unique-id": "api", "node-type": "service"}], "controls": controls()});
    let report = run(&arch, objects, Some(Input::Kubernetes));
    (said(&report.violations), said(&report.unverified))
}

fn one(objects: &[Value]) -> String {
    let (failed, unverified) = port(objects);
    assert_eq!(failed.len(), 1, "{failed:?} {unverified:?}");
    failed[0].clone()
}

fn clean(objects: &[Value]) {
    assert_eq!(port(objects), (vec![], vec![]), "{objects:?}");
}

fn open(text: &str) -> String {
    format!("m [Deployment api: {text}]")
}

#[test]
fn each_way_in_is_said() {
    let db = db(json!({}));
    for (out, how) in [
        (service(json!({})), "is a LoadBalancer"),
        (service(json!({"type": "NodePort"})), "is a NodePort"),
        (
            inner(json!({"externalIPs": ["203.0.113.7"]})),
            "has externalIPs",
        ),
    ] {
        assert_eq!(
            one(&[db.clone(), out]),
            open(&format!("port 5432 is open: Service api-out {how}"))
        );
    }
}

#[test]
fn a_host_port() {
    let with = |ports: Value| db(json!({ "ports": ports }));
    assert_eq!(
        one(&[with(json!([{"containerPort": 5432, "hostPort": 5432}]))]),
        open("port 5432 is open: a container has hostPort 5432")
    );
    assert_eq!(
        one(&[with(json!([{"containerPort": 6379, "hostPort": 80}]))]),
        open("port 80 (forwarded to 6379) is open: a container has hostPort 80")
    );
    assert_eq!(
        one(&[with(json!([{"containerPort": 5432, "hostPort": true}]))]),
        open("port True (forwarded to 5432) is open: a container has hostPort True")
    );
    clean(&[with(
        json!([{"containerPort": 5432, "hostPort": 5432, "hostIP": "127.0.0.1"}]),
    )]);
}

#[test]
fn the_port_forwarded_to_counts() {
    let named = db(json!({"ports": [{"name": "pg", "containerPort": 5432}]}));
    let forward = open("port 80 (forwarded to 5432) is open: Service api-out is a LoadBalancer");
    for (pod, target) in [(db(json!({})), json!(5432)), (named, json!("pg"))] {
        let out = service(json!({"ports": [{"port": 80, "targetPort": target}]}));
        assert_eq!(one(&[pod, out]), forward);
    }
    let digits = service(json!({"ports": [{"port": 80, "targetPort": "5432"}]}));
    assert_eq!(one(&[db(json!({})), digits]), forward);
    let low = service(json!({"ports": [{"port": 22, "targetPort": 8080}]}));
    assert_eq!(
        one(&[db(json!({})), low]),
        open("port 22 (forwarded to 8080) is open: Service api-out is a LoadBalancer")
    );
}

#[test]
fn a_target_that_cannot_be_told_is_not_verified() {
    for (target, what) in [
        (json!("pg"), "'pg', which no container here declares"),
        (json!([5432]), "written as a targetPort that is not a port"),
        (json!(54.5), "written as a targetPort that is not a port"),
    ] {
        let out = service(json!({"ports": [{"port": 80, "targetPort": target}]}));
        let (failed, unverified) = port(&[db(json!({})), out]);
        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(
            unverified,
            [format!(
                "m [not verified: Service api-out: the port it forwards to is {what}]"
            )]
        );
    }
}

#[test]
fn ordinary_ports_and_what_stays_inside_pass() {
    let db = db(json!({}));
    clean(&[db.clone(), service(json!({"ports": [{"port": 443}]}))]);
    clean(&[db.clone(), inner(json!({}))]);
    let internal = json!({"service.beta.kubernetes.io/azure-load-balancer-internal": "true"});
    clean(&[db.clone(), service(json!({ "annotations": internal }))]);
    clean(&[
        db.clone(),
        service(json!({"ports": [{"port": 5432, "protocol": "SCTP"}]})),
    ]);
    for protocol in [Value::Null, json!(""), json!("udp")] {
        one(&[
            db.clone(),
            service(json!({"ports": [{"port": 5432, "protocol": protocol}]})),
        ]);
    }
}

#[test]
fn source_ranges_narrow_a_load_balancer_only_and_only_when_they_can_be_read() {
    let db = db(json!({}));
    clean(&[
        db.clone(),
        service(json!({"loadBalancerSourceRanges": ["10.0.0.0/8", " fd00::/8 "]})),
    ]);
    let written = json!({"service.beta.kubernetes.io/load-balancer-source-ranges": "10.0.0.0/8, 203.0.113.0/24"});
    clean(&[db.clone(), service(json!({ "annotations": written }))]);
    for ranges in [
        json!(["0.0.0.0/0"]),
        json!(["10.0.0.0/8", "::/0"]),
        json!(["0.0.0.0/1"]),
        json!(["0.0.0.0/0.0.0.0"]),
        json!(["office"]),
        json!(["10.0.0.0/8", 7.5]),
        json!(["*"]),
    ] {
        one(&[
            db.clone(),
            service(json!({ "loadBalancerSourceRanges": ranges })),
        ]);
    }
    let narrow = json!(["10.0.0.0/8"]);
    one(&[
        db.clone(),
        service(json!({"type": "NodePort", "loadBalancerSourceRanges": narrow})),
    ]);
    one(&[
        db,
        service(json!({"loadBalancerSourceRanges": narrow, "externalIPs": ["203.0.113.7"]})),
    ]);
}

#[test]
fn raw_routes_and_routes_that_are_not_read() {
    let db = db(json!({}));
    for kind in ["TCPRoute", "TLSRoute", "UDPRoute"] {
        let to = route(kind, 5432, Value::Null, json!({}));
        // With no parent, the route itself opens nothing that can be told.
        assert!(one(&[db.clone(), inner(json!({})), to]).contains(&format!("{kind} r leads to")),);
    }
    clean(&[
        db.clone(),
        inner(json!({})),
        route("HTTPRoute", 5432, Value::Null, json!({})),
    ]);
    let other = json!({"apiVersion": "traefik.io/v1alpha1", "kind": "IngressRouteTCP", "metadata": {"name": "t"}});
    assert_eq!(
        port(&[db, other]),
        (
            vec![],
            vec![
                "m [not verified: IngressRouteTCP t is not read, so a port it opens is not judged]"
                    .to_string()
            ]
        )
    );
}

#[test]
fn a_gateway_route_is_judged_by_its_listener_and_its_backend() {
    let db = db(json!({}));
    let quiet = inner(json!({"ports": [{"port": 9000}]}));
    for number in [5432, 22] {
        assert_eq!(
            one(&[
                db.clone(),
                quiet.clone(),
                gateway(number, "TCP"),
                attached(9000)
            ]),
            format!("m [listener port {number} is open: Gateway gw carries TCPRoute r]")
        );
    }
    clean(&[
        db.clone(),
        quiet.clone(),
        gateway(443, "TLS"),
        attached(9000),
    ]);
    let (failed, unverified) = port(&[db.clone(), quiet.clone(), attached(9000)]);
    assert!(failed.is_empty());
    assert!(
        unverified[0].contains("Gateway gw is not in these files"),
        "{unverified:?}"
    );
    // A backend that is not there, or has no such port.
    for objects in [
        vec![db.clone(), gateway(443, "TCP"), attached(5432)],
        vec![
            db.clone(),
            inner(json!({"ports": [{"port": 80}]})),
            gateway(443, "TCP"),
            attached(5432),
        ],
    ] {
        assert!(one(&objects).contains("port 5432 is open: TCPRoute r leads to Service api-out"));
    }
    let (failed, unverified) = port(&[db.clone(), gateway(443, "TCP"), attached(9000)]);
    assert!(failed.is_empty());
    assert!(
        unverified[0].contains("whose port is not in these files"),
        "{unverified:?}"
    );
    let import = route(
        "TCPRoute",
        9000,
        json!({"name": "gw"}),
        json!({"kind": "ServiceImport"}),
    );
    let unverified = port(&[db.clone(), gateway(443, "TCP"), import]).1;
    assert!(
        unverified[0].contains("leads to a ServiceImport, which is not read"),
        "{unverified:?}"
    );
    let mesh = route(
        "TCPRoute",
        5432,
        json!({"group": "", "kind": "Service", "name": "api-out"}),
        json!({}),
    );
    clean(&[db, inner(json!({})), mesh]);
}

#[test]
fn a_pod_on_the_nodes_network() {
    let on_host = |ports: Value| {
        pod_spec(
            json!({"hostNetwork": true, "containers": [{"name": "c", "image": "x:1", "ports": ports}]}),
        )
    };
    assert_eq!(
        one(&[on_host(
            json!([{"containerPort": 5432, "hostIP": "127.0.0.1"}])
        )]),
        open("port 5432 is open: it uses the host network")
    );
    let (failed, unverified) = port(&[on_host(json!([]))]);
    assert!(failed.is_empty());
    assert_eq!(
        unverified,
        [
            "m [not verified: Deployment api uses the host network and declares no port, so what it opens is not known]"
        ]
    );
}

#[test]
fn the_same_fault_is_said_once() {
    let twice = json!([{"containerPort": 5432, "hostPort": 5432}]);
    one(&[db(json!({"ports": twice.clone()}))]);
    let out = service(json!({"ports": [{"port": 5432}, {"port": 5432}]}));
    one(&[db(json!({})), out]);
}

/// The elements the violations are on, for a part `api` with this runtime.
fn on(runtime: Value) -> Vec<Value> {
    let arch = json!({"nodes": [{"unique-id": "api", "node-type": "service",
        "metadata": [{"runtime": runtime}]}], "controls": controls()});
    let report = run(
        &arch,
        &[db(json!({})), service(json!({}))],
        Some(Input::Kubernetes),
    );
    report
        .violations
        .iter()
        .map(|f| f.json["element"].clone())
        .collect()
}

#[test]
fn a_fault_is_put_on_the_parts_that_own_the_workload() {
    assert_eq!(on(json!({})), [json!("api")]);
    assert_eq!(
        on(json!({"terraform-address": "azurerm_user_assigned_identity.api"})),
        [json!("api")]
    );
    assert_eq!(on(json!({"compose-service": "api"})), [Value::Null]);
    assert_eq!(on(json!({"external": true})), [Value::Null]);
    assert_eq!(on(json!({"kubernetes-workload": ["other"]})), [Value::Null]);
    let arch =
        json!({"nodes": [{"unique-id": "api", "node-type": "service"}], "controls": controls()});
    let report = run(&arch, &[db(json!({})), service(json!({}))], None);
    assert_eq!(report.violations[0].json["file"], "k8s.yaml");
}

#[test]
fn the_plan_is_asked_for_only_where_the_design_has_terraform_parts() {
    let arch = |runtime: Value| {
        json!({"nodes": [{"unique-id": "api", "node-type": "service", "metadata": [{"runtime": runtime}]}],
               "controls": controls()})
    };
    let none = run(&arch(json!({})), &[db(json!({}))], None);
    assert!(said(&none.violations).is_empty() && said(&none.unverified).is_empty());
    let terraform = arch(json!({"terraform-address": "x.y"}));
    assert_eq!(
        said(&run(&terraform, &[db(json!({}))], None).unverified),
        ["m [not verified: no --tfshow plan JSON given]"]
    );
    assert!(
        said(&run(&terraform, &[db(json!({}))], Some(Input::Kubernetes)).unverified).is_empty()
    );
}

#[test]
fn manifests_that_cannot_be_read_fail_the_check() {
    assert_eq!(
        port(&[json!({"kind": "Secret"})]).0,
        ["m [k8s.yaml: no Kubernetes workload in it]"]
    );
}
