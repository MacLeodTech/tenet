//! `compose-images-pinned` on Kubernetes manifests, with the cases of tests/test_kube_pins.py.
mod common;

use serde_json::{Value, json};
use std::path::PathBuf;
use tenet::enforce::{self, Input, Report};

fn workload(name: &str, images: &[&str]) -> Value {
    let containers: Vec<Value> = images
        .iter()
        .enumerate()
        .map(|(i, image)| json!({"name": format!("c{i}"), "image": image}))
        .collect();
    json!({"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": name},
        "spec": {"template": {"metadata": {"labels": {"app": name}}, "spec": {"containers": containers}}}})
}

fn pins() -> Value {
    json!({"pinned": {"requirements": [{"config": {"control-id": "SEC-PIN-01",
        "enforcement": [{"check": "compose-images-pinned", "message": "m"}]}}]}})
}

fn folder(objects: &[Value]) -> PathBuf {
    let dir = common::scratch();
    let text: Vec<String> = objects.iter().map(Value::to_string).collect();
    std::fs::write(dir.join("k8s.yaml"), text.join("\n---\n")).unwrap();
    dir
}

fn judge(arch: &Value, objects: &[Value], only: Option<Input>, compose: Option<&str>) -> Report {
    let repo = folder(objects);
    if let Some(compose) = compose {
        std::fs::write(repo.join("compose.yaml"), compose).unwrap();
    }
    let options = enforce::Options {
        kubernetes: Some(repo.join("k8s.yaml")),
        repo,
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

/// Two parts, with the control on the design or on one of them.
fn two(on: Option<usize>) -> Value {
    let mut arch = json!({"nodes": [{"unique-id": "api", "node-type": "service"},
                                    {"unique-id": "web", "node-type": "service"}]});
    match on {
        Some(node) => arch["nodes"][node]["controls"] = pins(),
        None => arch["controls"] = pins(),
    }
    arch
}

fn images(on: Option<usize>, objects: &[Value]) -> Report {
    judge(&two(on), objects, Some(Input::Kubernetes), None)
}

#[test]
fn a_latest_or_untagged_image_fails_and_the_file_is_named() {
    for image in [
        "shop/api:latest",
        "shop/api",
        "registry:5000/api",
        "shop/api:",
        "a:${TAG}",
        "a b:1",
    ] {
        let found = images(None, &[workload("api", &[image])]);
        assert_eq!(
            said(&found.violations),
            [format!("m [Deployment api image '{image}']")]
        );
        assert_eq!(found.violations[0].json["file"], "k8s.yaml");
    }
    let digest = format!("shop/api@sha256:{}", "a".repeat(64));
    let found = images(
        None,
        &[workload(
            "api",
            &["shop/api:1.4.2", &digest, "${REGISTRY}/api:1.0"],
        )],
    );
    assert!(said(&found.violations).is_empty() && said(&found.unverified).is_empty());
}

#[test]
fn a_digest_may_be_required_and_every_container_counts() {
    let mut arch = two(None);
    arch["controls"]["pinned"]["requirements"][0]["config"]["enforcement"][0]["require-digest"] =
        json!(true);
    let found = judge(&arch, &[workload("api", &["a:1"])], None, None);
    assert_eq!(said(&found.violations), ["m [Deployment api image 'a:1']"]);
    let mut pod = workload("api", &["a:1"]);
    pod["spec"]["template"]["spec"]["initContainers"] = json!([{"image": "busybox"}]);
    pod["spec"]["template"]["spec"]["ephemeralContainers"] = json!([{"image": "shell"}]);
    assert_eq!(
        said(&images(None, &[pod]).violations),
        [
            "m [Deployment api image 'busybox']",
            "m [Deployment api image 'shell']"
        ]
    );
}

#[test]
fn a_part_is_judged_by_its_own_workloads() {
    let both = [workload("api", &["a:1"]), workload("web", &["shop/web"])];
    assert!(images(Some(0), &both).violations.is_empty());
    assert_eq!(
        said(&images(Some(1), &both).violations),
        ["m [Deployment web image 'shop/web']"]
    );
    let none = images(Some(0), &[workload("web", &["shop/web:1"])]);
    assert!(none.violations.is_empty());
    assert_eq!(
        said(&none.unverified),
        ["m [not verified: no workload in the manifests is 'api']"]
    );
}

/// The control on `shop`, which may hold other parts.
fn shop(nodes: Value, held: &[&str]) -> Report {
    let mut arch = json!({ "nodes": nodes, "relationships": [] });
    if !held.is_empty() {
        arch["relationships"] = json!([{"unique-id": "c", "relationship-type":
            {"composed-of": {"container": "shop", "nodes": held}}}]);
    }
    arch["nodes"][0]["controls"] = pins();
    judge(
        &arch,
        &[workload("api", &["a:1"])],
        Some(Input::Kubernetes),
        None,
    )
}

#[test]
fn each_workload_that_is_missing_is_said_and_parts_elsewhere_are_noted() {
    let nodes = json!([{"unique-id": "shop", "node-type": "system"},
        {"unique-id": "api", "node-type": "service"}, {"unique-id": "worker", "node-type": "service"}]);
    let found = said(&shop(nodes, &["api", "worker"]).unverified);
    assert_eq!(
        found,
        ["m [not verified: no workload in the manifests is 'worker']"]
    );
    let named = json!([{"unique-id": "shop", "node-type": "service",
        "metadata": [{"runtime": {"kubernetes-workload": ["api", "apj"]}}]}]);
    assert_eq!(
        said(&shop(named, &[]).unverified),
        ["m [not verified: no workload in the manifests is 'apj']"]
    );
    for runtime in [
        json!({"compose-service": "db"}),
        json!({"terraform-address": "a.b"}),
        json!({"external": true}),
    ] {
        let nodes = json!([{"unique-id": "shop", "node-type": "database", "metadata": [{"runtime": runtime}]}]);
        let found = shop(nodes, &[]);
        assert!(found.violations.is_empty());
        assert_eq!(
            said(&found.unverified),
            [
                "SEC-PIN-01 (node 'shop'): shop: deployed by other means than Kubernetes, so no image of it was judged"
            ]
        );
    }
}

#[test]
fn a_control_on_a_relationship_that_names_no_part_says_so() {
    let arch = json!({"nodes": [], "relationships": [
        {"unique-id": "r", "relationship-type": {}, "controls": pins()}]});
    let found = judge(
        &arch,
        &[workload("api", &["a"])],
        Some(Input::Kubernetes),
        None,
    );
    assert!(found.violations.is_empty());
    assert_eq!(
        said(&found.unverified),
        ["SEC-PIN-01 (relationship 'r'): it names no part, so no image was judged for it"]
    );
}

#[test]
fn manifests_no_control_reads_are_said() {
    let found = judge(
        &json!({"nodes": []}),
        &[workload("api", &["a"])],
        None,
        None,
    );
    assert_eq!(
        said(&found.unverified),
        ["no control here reads the Kubernetes manifests (SEC-PIN-01 and SEC-PORT-01 do)"]
    );
}

#[test]
fn a_compose_file_is_read_beside_them_only_where_there_is_one() {
    let api = [workload("api", &["shop/api:1"])];
    let alone = judge(&two(None), &api, None, None);
    assert!(said(&alone.violations).is_empty() && said(&alone.unverified).is_empty());
    let compose = "services:\n  db:\n    image: postgres\n";
    let beside = judge(&two(None), &api, None, Some(compose));
    assert_eq!(
        said(&beside.violations),
        ["m [service 'db' image 'postgres']"]
    );
}

#[test]
fn manifests_that_cannot_be_read_fail_the_check() {
    let found = images(None, &[json!({"kind": "Secret"})]);
    assert_eq!(
        said(&found.violations),
        ["m [k8s.yaml: no Kubernetes workload in it]"]
    );
}

#[test]
fn the_command_takes_the_manifests() {
    let dir = folder(&[workload("api", &["a:latest"])]);
    std::fs::write(dir.join("a.json"), two(None).to_string()).unwrap();
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "enforce",
            "--arch",
            "a.json",
            "--repo",
            ".",
            "--kubernetes",
            "k8s.yaml",
        ])
        .current_dir(&dir)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(
        String::from_utf8_lossy(&out.stdout)
            .starts_with("VIOLATION SEC-PIN-01 (design): m  [Deployment api image 'a:latest']")
    );
}

#[test]
fn two_workloads_alike_are_each_reported_for_a_part_as_for_the_design() {
    let twice = [workload("api", &["a"]), workload("api", &["a"])];
    for on in [None, Some(0)] {
        assert_eq!(images(on, &twice).violations.len(), 2, "{on:?}");
    }
}
