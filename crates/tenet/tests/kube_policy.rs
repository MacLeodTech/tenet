//! NetworkPolicy matching and the IP ranges it admits, as tools/kubepolicy.py works them out. The
//! network results are what Python's `ipaddress` gives.
mod common;

use serde_json::{Value, json};
use std::collections::HashMap;
use tenet::kube::{self, Inventory, policy};
use tenet::py::ip::{self, Network};

fn net(text: &str) -> Network {
    Network::parse(text).unwrap()
}

fn nets(texts: &[&str]) -> Vec<Network> {
    texts.iter().map(|t| net(t)).collect()
}

fn sorted(mut all: Vec<Network>) -> Vec<Network> {
    all.sort();
    all
}

#[test]
fn a_network_is_read_with_its_host_bits_and_masks() {
    for (written, meant) in [
        ("10.1.2.3/8", "10.0.0.0/8"),
        ("0.0.0.0/0.0.0.0", "0.0.0.0/0"),
        ("10.0.0.0/255.0.0.0", "10.0.0.0/8"),
        ("10.0.0.0/0.255.255.255", "10.0.0.0/8"),
        ("fd00::1%eth0/8", "fd00::/8"),
        ("1.2.3.4", "1.2.3.4/32"),
    ] {
        assert_eq!(net(written), net(meant), "{written}");
    }
    assert!(Network::parse("office").is_none() && Network::parse("10.0.0.0/33").is_none());
    assert_ne!(net("::/0"), net("0.0.0.0/0"));
}

#[test]
fn one_network_is_taken_out_of_another() {
    for (from, out, left) in [
        (
            "10.0.0.0/8",
            "10.64.0.0/10",
            vec!["10.128.0.0/9", "10.0.0.0/10"],
        ),
        ("0.0.0.0/0", "128.0.0.0/1", vec!["0.0.0.0/1"]),
        (
            "10.0.0.0/30",
            "10.0.0.1/32",
            vec!["10.0.0.2/31", "10.0.0.0/32"],
        ),
        ("10.0.0.0/8", "10.0.0.0/8", vec![]),
        ("10.0.0.0/16", "10.0.0.0/8", vec![]),
        ("10.0.0.0/8", "11.0.0.0/8", vec!["10.0.0.0/8"]),
        ("10.0.0.0/8", "::/0", vec!["10.0.0.0/8"]),
    ] {
        assert_eq!(
            sorted(policy::without(net(from), net(out))),
            sorted(nets(&left)),
            "{from} {out}"
        );
    }
}

#[test]
fn networks_that_touch_are_collapsed() {
    for (given, made) in [
        (vec!["0.0.0.0/1", "128.0.0.0/1"], vec!["0.0.0.0/0"]),
        (
            vec!["10.0.0.0/9", "10.128.0.0/9", "10.0.0.0/8", "11.0.0.0/8"],
            vec!["10.0.0.0/7"],
        ),
        (
            vec!["10.0.0.1/32", "10.0.0.0/32", "10.0.0.2/31"],
            vec!["10.0.0.0/30"],
        ),
        (vec!["::/1", "8000::/1"], vec!["::/0"]),
        (
            vec!["11.0.0.0/8", "12.0.0.0/8"],
            vec!["11.0.0.0/8", "12.0.0.0/8"],
        ),
    ] {
        assert_eq!(ip::collapse(nets(&given)), nets(&made), "{given:?}");
    }
}

fn pod(name: &str, namespace: Value, labels: Value) -> Value {
    json!({"apiVersion": "v1", "kind": "Pod",
           "metadata": {"name": name, "namespace": namespace, "labels": labels},
           "spec": {"containers": [{"image": "x"}]}})
}

fn network_policy(name: &str, namespace: Value, spec: Value) -> Value {
    json!({"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
           "metadata": {"name": name, "namespace": namespace}, "spec": spec})
}

fn read(objects: &[Value]) -> Inventory {
    let dir = common::scratch();
    let text: Vec<String> = objects.iter().map(Value::to_string).collect();
    std::fs::write(dir.join("a.yaml"), text.join("\n---\n")).unwrap();
    kube::inventory(&dir).map_err(|e| e.0).unwrap()
}

/// What `reaches` says of the first pod as a source of the second.
fn reaches(source: Value, destination: Value, rest: &[Value]) -> (Vec<String>, bool) {
    let mut all = vec![source, destination];
    all.extend_from_slice(rest);
    let found = read(&all);
    let mut seen = HashMap::new();
    policy::reaches(
        &found.workloads[0],
        &found.workloads[1],
        &found.policies,
        &found.namespaces,
        &mut seen,
    )
}

fn web() -> Value {
    pod("web", json!("a"), json!({"app": "web", "tier": "front"}))
}

fn db() -> Value {
    pod("db", json!("a"), json!({"app": "db"}))
}

fn admits(from: Value) -> Value {
    network_policy(
        "p",
        json!("a"),
        json!({"podSelector": {"matchLabels": {"app": "db"}}, "ingress": [{"from": from}]}),
    )
}

#[test]
fn a_label_selector_takes_each_operator() {
    let expression = |key: &str, operator: &str, values: Value| {
        admits(json!([{"podSelector": {"matchExpressions":
            [{"key": key, "operator": operator, "values": values}]}}]))
    };
    for (policy, named) in [
        (expression("app", "In", json!(["web"])), true),
        (expression("app", "In", json!(["other"])), false),
        (expression("app", "NotIn", json!(["web"])), false),
        (expression("gone", "NotIn", json!(["web"])), true),
        (expression("tier", "Exists", json!([])), true),
        (expression("gone", "Exists", json!([])), false),
        (expression("tier", "DoesNotExist", json!([])), false),
    ] {
        let found = reaches(web(), db(), std::slice::from_ref(&policy));
        assert_eq!(found.0.len(), usize::from(named), "{policy}");
    }
}

#[test]
fn a_namespace_whose_labels_are_not_in_the_files_cannot_be_told() {
    let policy = admits(json!([{"namespaceSelector": {"matchLabels": {"team": "x"}}}]));
    let other = pod("web", json!("b"), json!({}));
    let found = reaches(other.clone(), db(), std::slice::from_ref(&policy));
    assert_eq!(found, (vec![], true));
    let namespace = json!({"apiVersion": "v1", "kind": "Namespace",
        "metadata": {"name": "b", "labels": {"team": "x"}}});
    let found = reaches(other.clone(), db(), &[policy, namespace]);
    assert_eq!(found, (vec!["p".to_string()], false));
    // Its name is a label every namespace has.
    let by_name = admits(json!([{"namespaceSelector":
        {"matchLabels": {"kubernetes.io/metadata.name": "b"}}}]));
    assert_eq!(reaches(other, db(), &[by_name]).0, ["p"]);
}

#[test]
fn a_policy_that_applies_only_by_a_guessed_namespace_blocks_nothing() {
    let named = json!([{"podSelector": {"matchLabels": {"app": "web"}}}]);
    // The destination writes no namespace, the policy does.
    let destination = pod("db", Value::Null, json!({"app": "db"}));
    let shut = network_policy(
        "shut",
        json!("a"),
        json!({"podSelector": {}, "ingress": []}),
    );
    let egress = network_policy(
        "out",
        json!("a"),
        json!({"podSelector": {"matchLabels": {"app": "web"}}, "policyTypes": ["Egress"],
               "egress": [{"to": [{"podSelector": {"matchLabels": {"app": "db"}}}]}]}),
    );
    assert_eq!(
        reaches(web(), destination, &[shut.clone(), egress.clone()]),
        (vec![], true)
    );
    // Written on both, it blocks.
    assert_eq!(reaches(web(), db(), &[shut, egress]), (vec![], false));
    assert_eq!(reaches(web(), db(), &[admits(named)]).0, ["p"]);
}

#[test]
fn the_rules_that_name_who_may_call_and_those_open_beside_them() {
    let any = json!({});
    let named = json!({"from": [{"podSelector": {"matchLabels": {"app": "web"}}}], "ports": [{"port": 5432}]});
    let open_on = |ports: Value| json!({"ports": ports});
    let judge = |ingress: Value| {
        let found = read(&[
            db(),
            network_policy(
                "p",
                json!("a"),
                json!({"podSelector": {}, "ingress": ingress}),
            ),
        ]);
        let mut seen = HashMap::new();
        let rules = policy::ingress_rules(&found.workloads[0], &found.policies, &mut seen);
        let (opened, aside) = policy::open_beside(&rules);
        (
            opened.len(),
            aside.len(),
            policy::only_its_namespace(&rules),
        )
    };
    assert_eq!(judge(json!([named, any])), (1, 0, false));
    assert_eq!(
        judge(json!([named, open_on(json!([{"port": 9000}]))])),
        (0, 1, false)
    );
    assert_eq!(
        judge(json!([named, open_on(json!([{"port": 5432}]))])),
        (1, 0, false)
    );
    // A name may stand for any number.
    assert_eq!(
        judge(json!([named, open_on(json!([{"port": "pg"}]))])),
        (1, 0, false)
    );
    assert_eq!(
        judge(json!([named, open_on(json!([{"port": 1, "endPort": 9}]))])),
        (1, 0, false)
    );
    assert_eq!(
        judge(json!([named, {"from": [{"podSelector": {}}]}])),
        (1, 0, true)
    );
}

#[test]
fn admitted_ranges_are_held_to_the_listed_ones() {
    let admitted = |block: Value| {
        let found = read(&[db(), admits(json!([{ "ipBlock": block }]))]);
        let mut seen = HashMap::new();
        let rules = policy::ingress_rules(&found.workloads[0], &found.policies, &mut seen);
        let (_, written, left) = policy::ranges(&rules).remove(0);
        (written, left)
    };
    let within = |block: Value, allowed: Value| {
        let allowed = policy::networks(&allowed).unwrap();
        !policy::outside(admitted(block).1.as_deref(), &allowed)
    };
    assert!(within(json!({"cidr": "10.1.0.0/16"}), json!("10.0.0.0/8")));
    assert!(!within(
        json!({"cidr": "11.0.0.0/8"}),
        json!(["10.0.0.0/8"])
    ));
    assert!(within(
        json!({"cidr": "10.0.0.0/7", "except": ["11.0.0.0/8"]}),
        json!("10.0.0.0/8")
    ));
    assert!(within(
        json!({"cidr": "10.0.0.0/8"}),
        json!(["10.128.0.0/9", "10.0.0.0/9"])
    ));
    assert!(!within(json!({"cidr": "::/0"}), json!("0.0.0.0/0")));
    // What cannot be read is outside whatever is listed.
    assert!(!within(json!({"cidr": "office"}), json!("0.0.0.0/0")));
    assert!(!within(
        json!({"cidr": "10.0.0.0/8", "except": ["x"]}),
        json!("10.0.0.0/8")
    ));
    assert_eq!(admitted(json!({})).0, "None");
    assert!(policy::networks(&json!([1])).is_none() && policy::networks(&json!({})).is_none());
    assert!(policy::everywhere(&json!("::/0")) && policy::everywhere(&json!("1.2.3.4/0")));
}
