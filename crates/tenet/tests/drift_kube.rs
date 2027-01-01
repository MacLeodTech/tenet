//! `tenet drift --kubernetes`, with the cases of tests/test_kube.py and test_kube_network.py.
mod common;

use serde_json::{Value, json};
use std::path::PathBuf;
use tenet::drift;

fn workload(name: &str, spec: Value) -> Value {
    let mut pod = json!({"containers": [{"name": "c", "image": "x"}]});
    for (key, value) in spec.as_object().unwrap() {
        pod[key] = value.clone();
    }
    json!({"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": name},
           "spec": {"template": {"metadata": {"labels": {"app": name}}, "spec": pod}}})
}

fn plain(name: &str) -> Value {
    workload(name, json!({}))
}

fn within(name: &str, namespace: Value) -> Value {
    let mut made = plain(name);
    made["metadata"]["namespace"] = namespace;
    made
}

fn service(kind: &str, selector: Value, more: Value) -> Value {
    let mut spec = json!({"type": kind, "selector": selector});
    for (key, value) in more.as_object().unwrap() {
        spec[key] = value.clone();
    }
    json!({"apiVersion": "v1", "kind": "Service", "metadata": {"name": "s"}, "spec": spec})
}

fn ingress(backend: &str) -> Value {
    json!({"apiVersion": "networking.k8s.io/v1", "kind": "Ingress", "metadata": {"name": "in"},
        "spec": {"rules": [{"http": {"paths": [{"backend": {"service": {"name": backend}}}]}}]}})
}

fn node(id: &str, kind: &str, runtime: Value) -> Value {
    let mut node = json!({"unique-id": id, "node-type": kind});
    if !runtime.is_null() {
        node["metadata"] = json!([{ "runtime": runtime }]);
    }
    node
}

fn part(id: &str) -> Value {
    node(id, "service", Value::Null)
}

fn connect(a: &str, b: &str) -> Value {
    json!({"unique-id": format!("{a}-{b}"),
           "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}})
}

fn manifests(objects: &[Value]) -> PathBuf {
    let dir = common::scratch();
    let text: Vec<String> = objects.iter().map(Value::to_string).collect();
    std::fs::write(dir.join("a.yaml"), text.join("\n---\n")).unwrap();
    dir
}

/// Every finding as (severity, element, line).
fn all(nodes: Value, links: Value, objects: &[Value]) -> Vec<(String, Value, String)> {
    let arch = json!({"nodes": nodes, "relationships": links});
    let found = match drift::kubernetes(&arch, &manifests(objects)) {
        Ok(found) => found,
        Err(_) => panic!("refused"),
    };
    found
        .into_iter()
        .map(|f| {
            let severity = f.json["severity"].as_str().unwrap().to_string();
            (severity, f.json["element"].clone(), f.line)
        })
        .collect()
}

/// The lines that are not informational.
fn failing(nodes: Value, links: Value, objects: &[Value]) -> Vec<String> {
    all(nodes, links, objects)
        .into_iter()
        .filter(|(severity, ..)| severity != "info")
        .map(|(.., line)| line)
        .collect()
}

fn compare(nodes: Value, objects: &[Value]) -> Vec<String> {
    failing(nodes, json!([]), objects)
}

/// Every line, as one text.
fn said(nodes: Value, objects: &[Value]) -> String {
    let lines: Vec<String> = all(nodes, json!([]), objects)
        .into_iter()
        .map(|(.., line)| line)
        .collect();
    lines.join("\n")
}

fn strings(lines: &[&str]) -> Vec<String> {
    lines.iter().map(|l| l.to_string()).collect()
}

#[test]
fn parts_missing_and_workloads_not_modelled() {
    assert!(compare(json!([part("api")]), &[plain("api")]).is_empty());
    assert_eq!(
        compare(json!([part("api")]), &[plain("worker")]),
        strings(&[
            "MISSING  node 'api' maps to 'api', not deployed",
            "UNMODELLED  Deployment worker is deployed but not in the architecture",
        ])
    );
    let named = |name: Value| {
        let runtime = json!({ "kubernetes-workload": name });
        compare(
            json!([node("api", "service", runtime)]),
            &[within("shop-api", json!("prod"))],
        )
    };
    assert!(named(json!("shop-api")).is_empty() && named(json!("prod/shop-api")).is_empty());
    assert_eq!(
        named(json!("test/shop-api"))[0],
        "MISSING  node 'api' maps to 'test/shop-api', not deployed"
    );
    assert_eq!(
        named(json!(["shop-api", "worker"])),
        strings(&["MISSING  node 'api' maps to 'worker', not deployed"])
    );
    assert_eq!(
        named(json!([]))[0],
        "MISSING  node 'api' maps to [], not deployed"
    );
}

#[test]
fn parts_deployed_elsewhere_are_not_missing() {
    let nodes = json!([
        part("api"),
        node("db", "database", json!({"terraform-address": "x.y"})),
        node("cache", "service", json!({"compose-service": "c"})),
        node("mail", "service", json!({"external": true})),
        node("user", "actor", Value::Null),
        node("web", "system", Value::Null)
    ]);
    assert!(compare(nodes.clone(), &[plain("api")]).is_empty());
    let text = said(nodes, &[plain("api")]);
    assert!(
        text.contains("NOT COMPARED  node 'db' is deployed by Terraform, so it was not compared")
    );
    assert!(text.contains("node 'cache' is deployed by Compose"));
}

#[test]
fn ways_in_that_no_actor_connects_to() {
    let app = json!({"app": "api"});
    let route = json!({"apiVersion": "gateway.networking.k8s.io/v1", "kind": "HTTPRoute",
        "metadata": {"name": "r"}, "spec": {"rules": [{"backendRefs": [{"name": "s", "port": 80}]}]}});
    let closed = || service("ClusterIP", app.clone(), json!({}));
    let nodes = json!([part("api"), node("user", "actor", Value::Null)]);
    for (objects, how) in [
        (
            vec![service("LoadBalancer", app.clone(), json!({}))],
            "Service s is a LoadBalancer",
        ),
        (
            vec![service("NodePort", app.clone(), json!({}))],
            "Service s is a NodePort",
        ),
        (
            vec![service(
                "ClusterIP",
                app.clone(),
                json!({"externalIPs": ["1.2.3.4"]}),
            )],
            "Service s has externalIPs",
        ),
        (
            vec![closed(), ingress("s")],
            "Ingress in leads to Service s",
        ),
        (vec![closed(), route], "HTTPRoute r leads to Service s"),
    ] {
        let mut all = vec![plain("api")];
        all.extend(objects);
        let expected = format!(
            "UNDOCUMENTED PATH  'api' is reachable from outside the cluster ({how}), but no actor connects to it"
        );
        assert_eq!(compare(nodes.clone(), &all), [expected]);
        assert!(failing(nodes.clone(), json!([connect("user", "api")]), &all).is_empty());
    }
    assert!(compare(nodes, &[plain("api"), closed()]).is_empty());
    let outside = compare(
        json!([]),
        &[
            plain("debug"),
            service("NodePort", json!({"app": "debug"}), json!({})),
        ],
    );
    assert!(
        outside[1].contains("Deployment debug is reachable from outside"),
        "{outside:?}"
    );
}

#[test]
fn a_way_in_that_leads_nowhere_is_said() {
    let gone = service("LoadBalancer", json!({"app": "gone"}), json!({}));
    let text = said(json!([]), &[plain("api"), gone]);
    assert!(text.contains(
        "NOT COMPARED  Service s is a LoadBalancer, but no workload here has the labels it selects, so it could not be followed"
    ));
    let text = said(json!([]), &[plain("api"), ingress("gone")]);
    assert!(text.contains(
        "Ingress in leads to Service gone, which is not in these files, so it could not be followed"
    ));
}

#[test]
fn what_a_pod_shows_must_be_declared_and_the_other_way() {
    let privileged =
        json!({"containers": [{"name": "c", "securityContext": {"privileged": true}}]});
    let init = json!({"initContainers": [{"securityContext": {"privileged": true}}]});
    let socket = json!({"volumes": [{"hostPath": {"path": "/var/run/docker.sock"}}]});
    for (pod, key, what) in [
        (privileged, "privileged", "runs a privileged container"),
        (init, "privileged", "runs a privileged container"),
        (
            json!({"hostNetwork": true}),
            "host-network",
            "uses the node's network",
        ),
        (socket, "mounts-docker-socket", "mounts the Docker socket"),
    ] {
        assert_eq!(
            compare(json!([part("api")]), &[workload("api", pod.clone())]),
            [format!(
                "DRIFT    Deployment api {what}; if that is meant, set runtime.{key}: true on its part"
            )]
        );
        let declared = node("api", "service", json!({ key: true }));
        assert!(compare(json!([declared]), &[workload("api", pod)]).is_empty());
    }
    let declared = node("api", "service", json!({"privileged": true}));
    assert_eq!(
        compare(json!([declared]), &[plain("api")]),
        strings(&[
            "DRIFT    node 'api' (Deployment api): privileged is False deployed, model says True"
        ])
    );
    // Declared true, one of the part's workloads having it is enough.
    let both = node(
        "api",
        "service",
        json!({"kubernetes-workload": ["api", "job"], "host-network": true}),
    );
    let objects = [workload("api", json!({"hostNetwork": true})), plain("job")];
    assert!(compare(json!([both]), &objects).is_empty());
}

#[test]
fn routes_and_policies_that_are_not_read_are_said() {
    let route = json!({"apiVersion": "traefik.io/v1alpha1", "kind": "IngressRoute", "metadata": {"name": "t"}});
    let cilium = json!({"apiVersion": "cilium.io/v2", "kind": "CiliumNetworkPolicy", "metadata": {"name": "c"}});
    let text = said(json!([part("api")]), &[plain("api"), route, cilium]);
    assert!(text.contains("IngressRoute t is not read, so what it exposes is not judged"));
    assert!(text.contains("CiliumNetworkPolicy c is not read, so what it allows is not judged"));
}

fn app(name: &str) -> Value {
    json!({"podSelector": {"matchLabels": {"app": name}}})
}

/// A policy on the pods of one name, or on all.
fn policy(to: &str, spec: Value) -> Value {
    let mut made = json!({"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
        "metadata": {"name": format!("p-{to}")}, "spec": spec});
    made["spec"]["podSelector"] = match to {
        "all" => json!({}),
        to => json!({"matchLabels": {"app": to}}),
    };
    made
}

fn from(peers: &[Value]) -> Value {
    json!({ "ingress": [{ "from": peers }] })
}

fn three(more: &[Value]) -> Vec<Value> {
    let mut all = vec![plain("web"), plain("api"), plain("db")];
    all.extend_from_slice(more);
    all
}

fn parts() -> Value {
    json!([part("web"), part("api"), part("db")])
}

fn paths(objects: &[Value], links: &[(&str, &str)]) -> Vec<String> {
    let links: Vec<Value> = links.iter().map(|(a, b)| connect(a, b)).collect();
    failing(parts(), json!(links), objects)
}

#[test]
fn access_a_policy_names_and_the_design_does_not_have() {
    let db = policy("db", from(&[app("web")]));
    assert_eq!(
        paths(&three(std::slice::from_ref(&db)), &[]),
        strings(&[
            "UNDOCUMENTED PATH  'web' can reach 'db' (NetworkPolicy p-db), but the model has no connection web -> db"
        ])
    );
    assert!(paths(&three(std::slice::from_ref(&db)), &[("web", "db")]).is_empty());
    assert_eq!(paths(&three(&[db]), &[("db", "web")]).len(), 1);
    let egress = policy("web", json!({"egress": [{"to": [app("db")]}]}));
    assert!(paths(&three(std::slice::from_ref(&egress)), &[])[0].contains("'web' can reach 'db'"));
    let blocked = policy("db", from(&[app("api")]));
    assert!(paths(&three(&[egress, blocked]), &[("api", "db")]).is_empty());
}

#[test]
fn pairs_that_cannot_be_told_and_parts_open_to_any_pod_are_notes() {
    let block = json!({"ipBlock": {"cidr": "203.0.113.0/24"}});
    let objects = three(&[
        policy("db", from(&[block])),
        policy("web", json!({"egress": [{"to": [app("db")]}]})),
    ]);
    assert!(paths(&objects, &[]).is_empty());
    // The note is about the pair, so it names no element.
    let unsure = "NOT COMPARED  whether a NetworkPolicy lets 'web' reach 'db' could not be told from these files";
    let noted = all(parts(), json!([]), &objects);
    assert!(
        noted
            .iter()
            .any(|(_, element, line)| element.is_null() && line == unsure)
    );
    assert!(said(parts(), &three(&[policy("db", json!({"ingress": []}))])).contains(
        "no NetworkPolicy limits these to named sources, so any pod may reach them and connections to them were not compared: web, api"
    ));
}

/// (failing lines, every line) for a part `api` whose policy has these rules, beside `web`.
fn admit(rules: Value, allowed: Value, actor: bool) -> (Vec<String>, String) {
    let mut api = part("api");
    if !allowed.is_null() {
        api = node("api", "service", json!({ "allowed-sources": allowed }));
    }
    let mut nodes = vec![part("web"), api];
    let mut links = Vec::new();
    if actor {
        nodes.push(node("user", "actor", Value::Null));
        links.push(connect("user", "api"));
    }
    let objects = [
        plain("web"),
        plain("api"),
        policy("api", json!({ "ingress": rules })),
        policy("web", json!({"ingress": []})),
    ];
    let every = all(json!(nodes), json!(links), &objects);
    let text: Vec<String> = every.iter().map(|(.., line)| line.clone()).collect();
    let failed = every
        .into_iter()
        .filter(|(severity, ..)| severity == "error")
        .map(|(.., line)| line)
        .filter(|line| line.contains("'api'"))
        .collect();
    (failed, text.join("\n"))
}

fn block(cidr: &str) -> Value {
    json!({"ipBlock": {"cidr": cidr}})
}

#[test]
fn a_policy_that_names_who_may_call_and_lets_anyone_in_too() {
    let named = block("10.40.1.0/24");
    let any = json!({"namespaceSelector": {}});
    let beside = json!({"podSelector": {}});
    let (failed, _) = admit(json!([{"from": [named, beside]}]), Value::Null, false);
    assert_eq!(
        failed,
        strings(&[
            "UNDOCUMENTED PATH  'api' names who may call it, and NetworkPolicy p-api also lets any pod in its namespace in"
        ])
    );
    let (failed, _) = admit(json!([{"from": [named, any]}]), Value::Null, false);
    assert!(
        failed[0].ends_with("lets any pod or address in"),
        "{failed:?}"
    );
    let ports = json!([{"from": [named], "ports": [{"port": 8443}]}, {"ports": [{"port": 9090}]}]);
    let (failed, text) = admit(ports.clone(), Value::Null, false);
    assert!(failed.is_empty());
    assert!(text.contains(
        "open to anyone on ports that no rule naming a source lists, which was not judged: api (NetworkPolicy p-api)"
    ));
    // Where the sources are listed, another port is not another matter.
    assert_eq!(admit(ports, json!(["10.40.1.0/24"]), false).0.len(), 1);
    assert!(
        admit(json!([{"from": [named, beside]}]), Value::Null, true)
            .0
            .is_empty()
    );
}

#[test]
fn admitted_ranges_and_the_listed_sources() {
    let listed = || json!(["10.40.1.0/24"]);
    let from = |cidr: &str| json!([{"from": [block(cidr)]}]);
    assert!(admit(from("10.40.1.7/32"), listed(), false).0.is_empty());
    assert_eq!(
        admit(from("10.41.1.0/24"), listed(), false).0,
        strings(&[
            "UNDOCUMENTED PATH  'api' admits 10.41.1.0/24 (NetworkPolicy p-api), which its runtime.allowed-sources does not cover"
        ])
    );
    for unreadable in [json!(["10.40.1.0/99"]), json!("everyone"), json!([null])] {
        assert_eq!(
            admit(from("10.40.1.0/24"), unreadable, false).0,
            strings(&[
                "UNDOCUMENTED PATH  node 'api': runtime.allowed-sources is not a list of IP ranges"
            ])
        );
    }
    assert!(admit(from("10.0.0.0/8"), listed(), true).0.is_empty());
    let (failed, text) = admit(from("10.40.0.0/16"), Value::Null, false);
    assert!(failed.is_empty());
    assert!(text.contains("have no runtime.allowed-sources"), "{text}");
    assert!(text.contains("api (10.40.0.0/16)"));
}

#[test]
fn listed_sources_with_no_policy_and_those_of_what_holds_the_part() {
    let listed = json!({"allowed-sources": ["10.40.1.0/24"]});
    let api = node("api", "service", listed.clone());
    assert!(compare(json!([api.clone()]), &[plain("api")])[0].contains(
        "api (Deployment api) lists the sources it allows, but no NetworkPolicy limits who may call it"
    ));
    let cilium = json!({"apiVersion": "cilium.io/v2", "kind": "CiliumNetworkPolicy", "metadata": {"name": "c"}});
    assert!(compare(json!([api.clone()]), &[plain("api"), cilium.clone()]).is_empty());
    assert!(
        said(json!([api]), &[plain("api"), cilium]).contains("that is read limits who may call it")
    );
    let nodes = json!([part("api"), node("claims", "system", listed)]);
    let links = json!([{"unique-id": "c", "relationship-type":
        {"composed-of": {"container": "claims", "nodes": ["api"]}}}]);
    let objects = [plain("api"), policy("api", from(&[block("10.0.0.0/8")]))];
    // The system that lists sources has no workload of its own, and says so first.
    let failed = failing(nodes, links, &objects).join("\n");
    assert!(
        failed.contains("MISSING  node 'claims'") && failed.contains("'api' admits 10.0.0.0/8")
    );
}

#[test]
fn a_namespace_that_is_not_text_does_not_stop_the_run() {
    let odd = within("web", json!(["a"]));
    let by_label = policy(
        "db",
        from(&[json!({"namespaceSelector": {"matchLabels": {"app": "x"}}})]),
    );
    said(
        json!([part("web"), part("db")]),
        &[odd, plain("db"), by_label],
    );
}

#[test]
fn the_command_exits_as_python_does() {
    let dir = manifests(&[plain("api")]);
    std::fs::write(
        dir.join("a.json"),
        json!({"nodes": [part("api")], "relationships": []}).to_string(),
    )
    .unwrap();
    let run = |args: &[&str]| {
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args(["drift", "--arch", "a.json"])
            .args(args)
            .current_dir(&dir)
            .output()
            .unwrap();
        (
            out.status.code().unwrap(),
            String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n"),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    };
    let (code, printed, _) = run(&["--kubernetes", "a.yaml"]);
    assert_eq!(code, 0, "{printed}");
    assert!(printed.starts_with("No drift: deployment matches the architecture\nNOT COMPARED  "));
    let (code, printed, _) = run(&["--kubernetes", "a.yaml", "--json"]);
    assert_eq!(code, 0);
    assert!(printed.contains("NetworkPolicy") && printed.starts_with('['));
    let (code, _, complaint) = run(&["--kubernetes", "gone.yaml"]);
    assert_eq!(
        (code, complaint.trim()),
        (2, "gone.yaml: cannot be read (FileNotFoundError)")
    );
    assert_eq!(run(&["--kubernetes", "a.yaml", "--compose", "a.yaml"]).0, 2);
}

#[test]
fn many_copies_of_two_workloads_are_compared_without_delay() {
    let pods: String = ["api", "db"]
        .iter()
        .map(|name| {
            let pod = format!("{{apiVersion: v1, kind: Pod, metadata: {{name: {name}}}}}");
            let more = format!(", *{name}").repeat(399);
            format!("- &{name} {pod}\n- {{apiVersion: v1, kind: List, items: [*{name}{more}]}}\n")
        })
        .collect();
    let dir = common::scratch();
    std::fs::write(
        dir.join("a.yaml"),
        format!("apiVersion: v1\nkind: List\nitems:\n{pods}"),
    )
    .unwrap();
    let arch = json!({"nodes": [part("api"), part("db")], "relationships": []});
    assert!(drift::kubernetes(&arch, &dir).is_ok());
}

/// Three hundred parts, each with a workload, under one policy.
fn crowd(policy: Value, connected: bool) -> Vec<(String, Value, String)> {
    let names: Vec<String> = (0..300).map(|i| format!("n{i}")).collect();
    let nodes: Vec<Value> = names.iter().map(|n| part(n)).collect();
    let mut links = Vec::new();
    for a in names.iter().filter(|_| connected) {
        links.extend(names.iter().filter(|b| *b != a).map(|b| connect(a, b)));
    }
    let mut objects: Vec<Value> = names.iter().map(|n| plain(n)).collect();
    objects.push(
        json!({"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
                        "metadata": {"name": "p"}, "spec": policy}),
    );
    let started = std::time::Instant::now();
    let found = all(json!(nodes), json!(links), &objects);
    // Well under a second when pairs are looked up; far over this when they are searched for.
    let took = started.elapsed();
    assert!(took.as_secs() < 30, "took {took:?}");
    found
}

#[test]
fn many_parts_that_all_reach_each_other_are_listed_without_delay() {
    let from =
        json!([{"podSelector": {"matchExpressions": [{"key": "app", "operator": "Exists"}]}}]);
    let found = crowd(
        json!({"podSelector": {}, "ingress": [{"from": from}]}),
        false,
    );
    assert_eq!(
        found.iter().filter(|f| f.2.contains(" can reach ")).count(),
        300 * 299
    );
}

#[test]
fn many_pairs_that_cannot_be_told_are_listed_without_delay() {
    let from = json!([{"namespaceSelector": {"matchLabels": {"team": "a"}}}]);
    let policy = json!({"podSelector": {}, "ingress": [{"from": from}]});
    let found = crowd(policy, false);
    let untold = found
        .iter()
        .filter(|f| f.2.contains("could not be told"))
        .count();
    assert_eq!(untold, 300 * 299);
}

#[test]
fn many_parts_with_every_connection_modelled_are_compared_without_delay() {
    let from =
        json!([{"podSelector": {"matchExpressions": [{"key": "app", "operator": "Exists"}]}}]);
    let found = crowd(
        json!({"podSelector": {}, "ingress": [{"from": from}]}),
        true,
    );
    assert_eq!(
        found.iter().filter(|f| f.2.contains(" can reach ")).count(),
        0
    );
}
