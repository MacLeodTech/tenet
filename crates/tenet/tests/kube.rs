//! Reading rendered Kubernetes manifests, with the cases of tests/test_kube.py.
mod common;

use serde_json::{Value, json};
use std::path::PathBuf;
use tenet::kube::{self, Inventory};

fn workload(name: &str, kind: &str) -> Value {
    let template = json!({"metadata": {"labels": {"app": name}},
                          "spec": {"containers": [{"name": "c", "image": "x"}]}});
    let meta = json!({"name": name});
    match kind {
        "Pod" => json!({"apiVersion": "v1", "kind": kind,
                        "metadata": {"name": name, "labels": {"app": name}}, "spec": template["spec"]}),
        "CronJob" => json!({"apiVersion": "batch/v1", "kind": kind, "metadata": meta,
                            "spec": {"jobTemplate": {"spec": {"template": template}}}}),
        _ => json!({"apiVersion": "apps/v1", "kind": kind, "metadata": meta,
                    "spec": {"template": template}}),
    }
}

fn folder(files: &[(&str, &[u8])]) -> PathBuf {
    let dir = common::scratch();
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    dir
}

fn read(files: &[(&str, &str)]) -> Inventory {
    let files: Vec<(&str, &[u8])> = files.iter().map(|(n, t)| (*n, t.as_bytes())).collect();
    kube::inventory(&folder(&files)).map_err(|e| e.0).unwrap()
}

fn one(text: &str) -> Inventory {
    read(&[("all.yaml", text)])
}

fn refused(files: &[(&str, &str)]) -> String {
    let files: Vec<(&str, &[u8])> = files.iter().map(|(n, t)| (*n, t.as_bytes())).collect();
    let why = match kube::inventory(&folder(&files)) {
        Err(error) => error.0,
        Ok(_) => panic!("read"),
    };
    assert!(!why.contains("hunter2"), "{why}");
    why
}

fn names(inventory: &Inventory) -> Vec<String> {
    inventory.workloads.iter().map(kube::label).collect()
}

#[test]
fn every_workload_kind_is_found() {
    for kind in [
        "Deployment",
        "StatefulSet",
        "DaemonSet",
        "Job",
        "CronJob",
        "Pod",
        "ReplicaSet",
        "ReplicationController",
        "Rollout",
    ] {
        let found = one(&workload("api", kind).to_string());
        assert_eq!(names(&found), [format!("{kind} api")]);
        assert_eq!(found.workloads[0].images, ["x"], "{kind}");
    }
}

#[test]
fn a_replica_set_of_a_deployment_is_not_listed_twice() {
    let mut owned = workload("api-1", "ReplicaSet");
    owned["metadata"]["ownerReferences"] = json!([{"kind": "Deployment", "name": "api"}]);
    let text = format!("{}\n---\n{owned}\n", workload("api", "Deployment"));
    assert_eq!(names(&one(&text)), ["Deployment api"]);
}

#[test]
fn lists_several_documents_and_several_files_are_read_in_order() {
    let listed =
        json!({"apiVersion": "v1", "kind": "List", "items": [workload("api", "Deployment")]});
    let two = format!(
        "--- \n---\n{listed}\n---\n{}\n",
        workload("web", "Deployment")
    );
    let found = read(&[
        ("b.yaml", &workload("last", "Deployment").to_string()),
        ("a.yaml", &two),
        ("sub/c.JSON", &workload("db", "Deployment").to_string()),
        (".hidden/d.yaml", &workload("no", "Deployment").to_string()),
        ("notes.txt", "kind: Deployment"),
    ]);
    // The list's items come after the other documents of its file.
    assert_eq!(
        names(&found),
        [
            "Deployment web",
            "Deployment api",
            "Deployment last",
            "Deployment db"
        ]
    );
}

#[test]
fn a_file_may_be_given_by_itself_in_the_encodings_windows_writes() {
    let mut utf16 = vec![0xff, 0xfe];
    utf16.extend(
        workload("api", "Deployment")
            .to_string()
            .encode_utf16()
            .flat_map(u16::to_le_bytes),
    );
    let dir = folder(&[("out.txt", &utf16)]);
    let found = kube::inventory(&dir.join("out.txt"))
        .map_err(|e| e.0)
        .unwrap();
    assert_eq!(names(&found), ["Deployment api"]);
}

#[test]
fn json_indented_with_tabs_is_read() {
    let text =
        "{\n\t\"apiVersion\": \"v1\",\n\t\"kind\": \"Pod\",\n\t\"metadata\": {\"name\": \"a\"}\n}";
    assert_eq!(names(&read(&[("a.json", text)])), ["Pod a"]);
}

#[test]
fn values_of_another_type_are_taken_as_python_takes_them() {
    let pod = json!({"apiVersion": "v1", "kind": "Pod",
        "metadata": {"generateName": 7, "namespace": 3, "labels": ["a"]},
        "spec": {"hostNetwork": "true", "containers": [
            {"securityContext": {"privileged": "true"}, "image": 5,
             "ports": [{"hostPort": true, "containerPort": 80}, {"hostPort": "81", "containerPort": 81},
                       {"hostPort": 82.0, "containerPort": 82}, {"hostPort": 0, "containerPort": 83},
                       {"hostPort": 84, "containerPort": 84, "hostIP": "127.0.0.1"},
                       {"name": 9, "hostPort": 85, "containerPort": 5432, "hostIP": null}]}]}});
    let found = one(&pod.to_string());
    let w = &found.workloads[0];
    assert_eq!(kube::label(w), "Pod 3/7");
    assert!(w.labels.is_empty() && !w.privileged && !w.host_network);
    assert_eq!(w.images, ["5"]);
    let shown: Vec<String> = w.host_ports.iter().map(ToString::to_string).collect();
    assert_eq!(shown, ["True", "85"]);
    assert_eq!(w.port_names.len(), 1);
    assert_eq!(w.port_names["9"].number, 5432);
}

#[test]
fn a_port_too_large_to_hold_is_refused_not_passed_over() {
    let text = r#"{"apiVersion": "v1", "kind": "Pod", "spec": {"containers": [
        {"ports": [{"hostPort": 1000000000000000000000000000000000000000000, "containerPort": 1}]}]}}"#;
    assert!(refused(&[("a.json", text)]).contains("too large"));
}

#[test]
fn the_socket_and_the_folders_that_hold_it() {
    for (path, held) in [
        ("/var/run/docker.sock", true),
        ("/", true),
        // A double slash is the same folder to the node, whatever posixpath.normpath keeps.
        ("//", true),
        ("//var/run", true),
        ("//run/", true),
        ("//var/log", false),
        ("///", true),
        ("/var/", true),
        ("/run/../var/run", true),
        ("/var/log", false),
    ] {
        let mut pod = workload("api", "Pod");
        pod["spec"]["volumes"] = json!([{"name": "d", "hostPath": {"path": path}}]);
        let found = one(&pod.to_string());
        assert_eq!(found.workloads[0].mounts_docker_socket, held, "{path}");
    }
}

#[test]
fn a_name_is_matched_with_or_without_a_namespace() {
    let mut there = workload("api", "Deployment");
    there["metadata"]["namespace"] = json!("prod");
    let found = one(&there.to_string());
    let w = &found.workloads[0];
    for (given, matched) in [
        ("api", true),
        ("prod/api", true),
        ("test/api", false),
        ("web", false),
    ] {
        assert_eq!(kube::matches(w, &json!(given)), matched, "{given}");
    }
}

#[test]
fn a_service_sends_to_what_all_its_labels_pick_in_its_namespace() {
    let service = |selector: Value, namespace: Value| {
        json!({"apiVersion": "v1", "kind": "Service", "metadata": {"name": "s", "namespace": namespace},
               "spec": {"selector": selector}})
    };
    let mut api = workload("api", "Deployment");
    api["metadata"]["namespace"] = json!("a");
    for (selector, namespace, count) in [
        (json!({"app": "api"}), json!("a"), 1),
        (json!({"app": "api"}), Value::Null, 1),
        (json!({"app": "api"}), json!("b"), 0),
        (json!({"app": "api", "tier": "web"}), json!("a"), 0),
        // A value of nothing picks what lacks the label, as in Python.
        (json!({"app": "api", "tier": null}), json!("a"), 1),
        (json!({}), json!("a"), 0),
    ] {
        let found = one(&format!(
            "{api}\n---\n{}\n",
            service(selector.clone(), namespace.clone())
        ));
        let picked = kube::selected(&found, &found.services[0]);
        assert_eq!(picked.len(), count, "{selector} {namespace}");
    }
}

#[test]
fn what_leads_in_is_kept() {
    let text = r#"
apiVersion: v1
kind: Service
metadata: {name: lb, annotations: {service.beta.kubernetes.io/load-balancer-source-ranges: " 10.0.0.0/8, ,11.0.0.0/8"}}
spec: {type: LoadBalancer, externalIPs: [1.2.3.4], ports: [{port: 80}, {port: "81"}]}
---
apiVersion: v1
kind: Service
metadata: {name: in, annotations: {networking.gke.io/load-balancer-type: Internal}}
spec: {type: LoadBalancer}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: i}
spec: {defaultBackend: {serviceName: old}, rules: [{http: {paths: [{backend: {service: {name: new}}}]}}]}
---
apiVersion: gateway.networking.k8s.io/v1
kind: TCPRoute
metadata: {name: t, namespace: n}
spec: {parentRefs: [{name: g}], rules: [{backendRefs: [{name: db, port: 5432}]}]}
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: {name: g}
spec: {listeners: [{port: 5432, protocol: TCP}]}
---
apiVersion: traefik.io/v1alpha1
kind: IngressRoute
metadata: {name: r}
---
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata: {name: c}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: p}
---
apiVersion: v1
kind: Namespace
metadata: {name: n, labels: {team: a}}
---
apiVersion: v1
kind: Secret
metadata: {name: s}
stringData: {p: hunter2}
---
apiVersion: v1
kind: Pod
metadata: {name: a}
"#;
    let found = one(text);
    let lb = &found.services[0];
    assert_eq!(
        lb.ways,
        [("has externalIPs", false), ("is a LoadBalancer", true)]
    );
    assert_eq!(lb.source_ranges, [json!("10.0.0.0/8"), json!("11.0.0.0/8")]);
    assert_eq!(lb.ports.len(), 1);
    assert!(found.services[1].ways.is_empty());
    let targets: Vec<&str> = found.backends.iter().map(|b| b.target.as_str()).collect();
    assert_eq!(targets, ["old", "new", "db"]);
    assert_eq!(found.raw_routes[0].route, "TCPRoute t");
    assert_eq!(found.raw_routes[0].namespace, Some(json!("n")));
    assert_eq!(found.gateways[0].listeners.len(), 1);
    assert_eq!(found.unread, ["IngressRoute r"]);
    assert_eq!(found.unjudged, ["CiliumNetworkPolicy c"]);
    assert_eq!(found.policies.len(), 1);
    assert_eq!(found.namespaces["n"], json!({"team": "a"}));
    assert!(!format!("{found:?}").contains("hunter2"));
}

#[test]
fn a_template_a_kustomization_and_nothing_to_compare_are_refused() {
    let why = refused(&[("a.yaml", "kind: {{ .Values.kind }}\npassword: hunter2")]);
    assert!(
        why.starts_with("a.yaml: is a template") && why.contains("helm template"),
        "{why}"
    );
    let api = workload("api", "Deployment").to_string();
    let why = refused(&[
        ("k/kustomization.yaml", "resources: [a.yaml]"),
        ("k/a.yaml", &api),
    ]);
    assert!(
        why.starts_with("k: holds a kustomization") && why.contains("kubectl kustomize"),
        "{why}"
    );
    assert!(refused(&[("a.yaml", "password: hunter2")]).ends_with("no Kubernetes workload in it"));
    // Where a file breaks off, the two readers name neighbouring lines.
    assert!(refused(&[("a.yaml", "a: [hunter2")]).starts_with("a.yaml: not valid YAML at line "));
}

#[test]
fn a_fault_in_a_later_document_names_its_own_line() {
    let why = refused(&[("a.yaml", "a: 1\n---\nb: [hunter2\n")]);
    assert!(
        why == "a.yaml: not valid YAML at line 3" || why == "a.yaml: not valid YAML at line 4",
        "{why}"
    );
}

#[test]
fn bad_tags_and_aliases_that_cannot_be_followed_are_refused() {
    let api = workload("api", "Deployment").to_string();
    for text in [
        "a: !!bool hunter2".to_string(),
        "a: !!timestamp hunter2".to_string(),
        // A list that holds itself, and an anchor from another document.
        format!("&a {{apiVersion: v1, kind: List, items: [*a]}}\n---\n{api}"),
        format!("x: &a 1\n---\ny: *a\n---\n{api}"),
    ] {
        assert!(refused(&[("a.yaml", &text)]).starts_with("a.yaml: "));
    }
}

#[cfg(unix)]
#[test]
fn links_in_a_folder_are_refused_and_a_missing_path_is_said() {
    let api = workload("api", "Deployment").to_string();
    for (link, to) in [("b.yaml", "a.yaml"), ("sub", ".")] {
        let dir = folder(&[("a.yaml", api.as_bytes())]);
        std::os::unix::fs::symlink(to, dir.join(link)).unwrap();
        let why = kube::inventory(&dir).map_err(|e| e.0).map(|_| ());
        assert_eq!(
            why,
            Err(format!(
                "{link}: is a link, which is not followed; compare a folder of real files"
            ))
        );
    }
    let gone = kube::inventory(&common::scratch().join("gone.yaml"))
        .map_err(|e| e.0)
        .map(|_| ());
    assert_eq!(
        gone,
        Err("gone.yaml: cannot be read (FileNotFoundError)".into())
    );
}

const POD: &str = "{apiVersion: v1, kind: Pod, metadata: {name: db}}";

#[test]
fn a_list_reached_through_aliases_is_opened_once() {
    let mut text = format!(
        "apiVersion: v1\nkind: List\nitems:\n- &a {{apiVersion: v1, kind: List, items: [{POD}]}}\n"
    );
    let mut inner = "a";
    for name in ["b", "c", "d"] {
        let aliases = vec![format!("*{inner}"); 22].join(", ");
        text.push_str(&format!(
            "- &{name} {{apiVersion: v1, kind: List, items: [{aliases}]}}\n"
        ));
        inner = name;
    }
    assert_eq!(names(&one(&text)), ["Pod db"]);
}

#[test]
fn a_workload_named_again_by_an_alias_is_there_again() {
    let text = format!("apiVersion: v1\nkind: List\nitems: [&p {POD}, *p]\n");
    assert_eq!(names(&one(&text)), ["Pod db", "Pod db"]);
}

#[test]
fn binary_data_is_said_to_be_not_read_rather_than_broken() {
    let why = refused(&[("a.yaml", "a: 1\nb: !!binary aHVudGVyMg==\n")]);
    assert_eq!(why, "a.yaml: holds !!binary, which is not read, at line 2");
}

#[cfg(unix)]
#[test]
fn of_a_kustomization_and_an_unreadable_folder_the_first_met_is_said() {
    use std::os::unix::fs::PermissionsExt;
    let api = workload("api", "Deployment").to_string();
    for (kustomized, closed, said) in [
        ("a", "b", "a: holds a kustomization"),
        ("b", "a", "a: cannot be read (PermissionError)"),
    ] {
        let kustomization = format!("{kustomized}/kustomization.yaml");
        let dir = folder(&[
            (&kustomization, b"resources: []"),
            ("c.yaml", api.as_bytes()),
        ]);
        let shut = dir.join(closed);
        std::fs::create_dir(&shut).unwrap();
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o000)).unwrap();
        let why = kube::inventory(&dir).map_err(|e| e.0).map(|_| ());
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o700)).unwrap();
        let why = why.unwrap_err();
        assert!(why.starts_with(said), "{why}");
    }
}
