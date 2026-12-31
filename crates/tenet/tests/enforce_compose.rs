//! The checks of a Compose file, with the cases of tests/test_compose_data.py and
//! test_composed.py.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tenet::enforce::{self, Input, Report};

fn project(files: &[(&str, &str)]) -> PathBuf {
    let dir = common::scratch();
    for (name, text) in files {
        std::fs::write(dir.join(name), text).unwrap();
    }
    dir
}

fn judge(arch: &Value, repo: &Path, compose: Option<&str>, only: Option<Input>) -> Report {
    let options = enforce::Options {
        repo: repo.into(),
        compose: compose.map(str::to_string),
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

fn store(runtime: Option<Value>) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../controls/examples/sec-data-01.control.json");
    let control: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let mut node = json!({"unique-id": "db", "node-type": "database",
        "controls": {"data": {"requirements": [control]}}});
    if let Some(runtime) = runtime {
        node["metadata"] = json!([{ "runtime": runtime }]);
    }
    json!({ "nodes": [node] })
}

fn data(compose: Option<&str>, runtime: Option<Value>) -> (Vec<String>, Vec<String>) {
    let repo = match compose {
        Some(text) => project(&[("compose.yaml", text)]),
        None => project(&[]),
    };
    let report = judge(&store(runtime), &repo, None, None);
    let public = |all: Vec<String>| {
        all.into_iter()
            .filter(|m| m.contains("public") && !m.contains("not tied"))
            .collect()
    };
    (
        public(said(&report.violations)),
        public(said(&report.unverified)),
    )
}

fn db(body: &str) -> String {
    format!("services:\n  db:\n    image: x:1\n{body}")
}

fn violates(saying: &str, compose: Option<&str>, runtime: Option<Value>) {
    let (found, _) = data(compose, runtime);
    assert!(
        found.len() == 1 && found[0].contains(saying),
        "{compose:?}: {found:?}"
    );
}

#[test]
fn a_data_store_that_publishes_no_port_beyond_loopback_passes() {
    for body in [
        "",
        "    expose: ['5432']\n",
        "    ports: ['127.0.0.1:5432:5432', '[::1]:5433:5432']\n",
        "    ports: [{target: 5432, published: 5432, host_ip: 127.0.0.1}]\n",
    ] {
        let (found, notes) = data(Some(&db(body)), None);
        assert!(found.is_empty(), "{body}: {found:?}");
        assert_eq!(notes.len(), 1, "{notes:?}");
    }
}

#[test]
fn a_data_store_that_can_be_reached_fails() {
    for port in [
        "'5432:5432'",
        "'5432'",
        "'0.0.0.0:5432:5432'",
        "'192.168.1.5:5432:5432'",
        "'${BIND}:5432:5432'",
        "{target: 5432, published: 5432}",
        "22:22",
    ] {
        violates(
            "publishes",
            Some(&db(&format!("    ports: [{port}]\n"))),
            None,
        );
    }
    violates("host", Some(&db("    network_mode: host\n")), None);
    violates(
        "publishes",
        Some(
            "services:\n  db: {image: x, network_mode: 'service:side'}\n  side: {image: y, ports: ['5432:5432']}\n",
        ),
        None,
    );
    violates(
        "not in this file",
        Some(&db("    network_mode: 'container:other'\n")),
        None,
    );
    violates(
        "publishes",
        Some("services:\n  pg: {image: x, ports: ['5432:5432']}\n"),
        Some(json!({"compose-service": "pg"})),
    );
    violates("could not be judged", None, None);
    violates(
        "could not be judged",
        Some("services:\n  web: {image: x}\n"),
        None,
    );
    // Services that borrow each other's network end.
    let round = "services:\n  db: {image: x, network_mode: 'service:a'}\n  a: {image: x, network_mode: 'service:db'}\n";
    assert!(data(Some(round), None).0.is_empty());
}

#[test]
fn only_one_input_says_what_it_cannot_judge() {
    let repo = project(&[("compose.yaml", "services:\n  web: {image: x}\n")]);
    let report = judge(&store(None), &repo, None, Some(Input::Compose));
    assert!(report.violations.is_empty());
    assert!(
        said(&report.unverified)
            .iter()
            .any(|m| m.contains("not verified"))
    );
    let report = judge(&store(None), &project(&[]), Some("nope.yaml"), None);
    assert!(
        said(&report.violations)
            .iter()
            .any(|m| m.contains("nope.yaml not found"))
    );
}

fn part(checks: Value) -> Value {
    json!({"nodes": [{"unique-id": "g", "node-type": "service", "controls": {"c": {"requirements": [
        {"config": {"control-id": "SEC-1", "enforcement": checks}}]}}}]})
}

#[test]
fn the_socket_and_the_images_of_every_service_are_checked() {
    let repo = project(&[
        ("compose.yaml", "include: [a.yaml]"),
        (
            "a.yaml",
            "services:\n  x: {image: nginx, volumes: ['/var/run/docker.sock:/var/run/docker.sock']}\n  y: {image: 'r.io:5000/a:${TAG}'}\n  z: {image: a:latest}\n  d: {image: 'a@sha256:0'}\n  v: {image: 'a:1.2'}\n  n: {build: .}\n",
        ),
    ]);
    let checks = json!([{"check": "compose-socket-holders", "message": "socket"},
        {"check": "compose-images-pinned", "message": "pinned"}]);
    let report = judge(&part(checks.clone()), &repo, None, None);
    assert_eq!(
        said(&report.violations),
        [
            "socket [service 'x' mounts docker.sock]",
            "pinned [service 'x' image 'nginx']",
            "pinned [service 'y' image 'r.io:5000/a:${TAG}']",
            "pinned [service 'z' image 'a:latest']",
        ]
    );
    assert_eq!(report.violations[0].json["file"], "compose.yaml");
    let digest =
        json!([{"check": "compose-images-pinned", "require-digest": true, "message": "m"}]);
    assert_eq!(
        said(&judge(&part(digest), &repo, None, None).violations).len(),
        4
    );
    // A part that says it holds the socket may.
    let mut allowed = part(checks);
    allowed["nodes"][0]["metadata"] =
        json!({"runtime": {"compose-service": "x", "mounts-docker-socket": true}});
    assert!(
        !said(&judge(&allowed, &repo, None, None).violations)
            .iter()
            .any(|m| m.starts_with("socket"))
    );
}

#[test]
fn a_compose_file_that_cannot_be_read_is_a_violation() {
    let repo = project(&[("compose.yaml", "services: {x: {extends: {service: y}}}")]);
    let report = judge(
        &part(json!([{"check": "compose-images-pinned", "message": "m"}])),
        &repo,
        None,
        None,
    );
    assert_eq!(said(&report.violations).len(), 1);
    assert!(said(&report.violations)[0].contains("uses extends"));
}
