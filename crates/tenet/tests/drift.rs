//! `tenet drift --compose`, `tenet paths` and `tenet add-control`, with the cases of
//! tests/test_drift.py. Text is what the Python tools print.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

fn node(id: &str, kind: &str, runtime: Option<Value>) -> Value {
    let mut node = json!({"unique-id": id, "node-type": kind, "name": id, "description": id});
    if let Some(runtime) = runtime {
        node["metadata"] = json!([{ "runtime": runtime }]);
    }
    node
}

fn service(id: &str) -> Value {
    node(id, "service", None)
}

fn link(a: &str, b: &str) -> Value {
    json!({"unique-id": format!("r-{a}-{b}"),
           "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}})
}

/// (exit code, what was printed, what was complained of)
type Run = (i32, String, String);

fn tenet(args: &[&str]) -> Run {
    let out = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(args)
        .output()
        .unwrap();
    (
        out.status.code().unwrap(),
        String::from_utf8(out.stdout).unwrap().replace("\r\n", "\n"),
        String::from_utf8(out.stderr).unwrap(),
    )
}

fn files(arch: &Value, given: &[u8]) -> (PathBuf, PathBuf) {
    let dir = common::scratch();
    let (a, input) = (dir.join("a.json"), dir.join("compose.yaml"));
    std::fs::write(&a, arch.to_string()).unwrap();
    std::fs::write(&input, given).unwrap();
    (a, input)
}

fn drift(nodes: Value, links: Value, compose: &str, extra: &[&str]) -> Run {
    let (arch, input) = files(
        &json!({"nodes": nodes, "relationships": links}),
        compose.as_bytes(),
    );
    let mut args = vec![
        "drift",
        "--arch",
        arch.to_str().unwrap(),
        "--compose",
        input.to_str().unwrap(),
    ];
    args.extend(extra);
    tenet(&args)
}

fn findings(nodes: Value, links: Value, compose: &str) -> Vec<(String, Value)> {
    let (code, printed, complaint) = drift(nodes, links, compose, &["--json"]);
    assert!(code == 0 || code == 1, "{complaint}");
    let found: Vec<Value> = serde_json::from_str(&printed).unwrap();
    found
        .into_iter()
        .map(|f| {
            (
                f["severity"].as_str().unwrap().to_string(),
                f["element"].clone(),
            )
        })
        .collect()
}

fn found(list: &[(&str, Value)]) -> Vec<(String, Value)> {
    list.iter()
        .map(|(s, e)| (s.to_string(), e.clone()))
        .collect()
}

#[test]
fn what_is_missing_or_not_modelled_is_said_as_python_says_it() {
    let nodes = json!([service("api"), node("db", "database", None)]);
    let (code, printed, _) = drift(
        nodes.clone(),
        json!([]),
        "services: {api: {}, cache: {}}",
        &[],
    );
    assert_eq!(code, 1);
    assert_eq!(
        printed,
        "MISSING  node 'db' maps to 'db', not deployed\nUNMODELLED  cache is deployed but not in the architecture\n"
    );
    let (code, printed, _) = drift(
        nodes,
        json!([]),
        "services: {api: {}, cache: {}}",
        &["--json"],
    );
    assert_eq!(code, 1);
    assert_eq!(
        printed,
        concat!(
            r#"[{"severity": "error", "source": "drift", "element": "db", "control": null, "message": "node 'db' maps to 'db', not deployed", "file": null, "line": null}, "#,
            r#"{"severity": "warning", "source": "drift", "element": null, "control": null, "message": "cache is deployed but not in the architecture", "file": null, "line": null}]"#,
            "\n"
        )
    );
    let (code, printed, _) = drift(
        json!([service("api")]),
        json!([]),
        "services: {api: {}}",
        &[],
    );
    assert_eq!(
        (code, printed.as_str()),
        (0, "No drift: deployment matches the architecture\n")
    );
    // Only a warning: the text form fails, the JSON form does not.
    let one = json!([service("api")]);
    assert_eq!(
        drift(one.clone(), json!([]), "services: {api: {}, x: {}}", &[]).0,
        1
    );
    assert_eq!(
        drift(one, json!([]), "services: {api: {}, x: {}}", &["--json"]).0,
        0
    );
}

#[test]
fn parts_are_matched_to_services() {
    let orders = json!([node(
        "api",
        "service",
        Some(json!({"compose-service": "orders"}))
    )]);
    assert_eq!(findings(orders, json!([]), "services: {orders: {}}"), []);
    let outside = json!([
        node("customer", "actor", None),
        node("shop", "system", None),
        node("pay", "service", Some(json!({"external": true}))),
        service("api")
    ]);
    assert_eq!(findings(outside, json!([]), "services: {api: {}}"), []);
    let terraform = json!([
        service("api"),
        node("db", "database", Some(json!({"terraform-address": "a.b"})))
    ]);
    assert_eq!(
        findings(terraform, json!([]), "services: {api: {}}"),
        found(&[("info", json!("db"))])
    );
}

#[test]
fn properties_and_networks_are_compared() {
    let socket = json!([node(
        "api",
        "service",
        Some(json!({"mounts-docker-socket": false}))
    )]);
    let (_, printed, _) = drift(
        socket,
        json!([]),
        "services: {api: {volumes: ['/var/run/docker.sock:/s']}}",
        &[],
    );
    assert_eq!(
        printed,
        "DRIFT    node 'api': mounts-docker-socket is True in deployment, model says False\n"
    );
    let typo = json!([node(
        "api",
        "service",
        Some(json!({"mount-docker-socket": false}))
    )]);
    assert_eq!(
        findings(typo, json!([]), "services: {api: {}}"),
        found(&[("warning", json!("api"))])
    );
    let two = json!([service("web"), service("api")]);
    let joined = json!([link("web", "api")]);
    assert_eq!(
        findings(
            two.clone(),
            joined.clone(),
            "services: {web: {networks: [a]}, api: {networks: {b: }}}"
        ),
        found(&[("error", json!("r-web-api"))])
    );
    assert_eq!(
        findings(
            two.clone(),
            joined.clone(),
            "services: {web: {network_mode: 'service:api'}, api: {networks: [b]}}"
        ),
        []
    );
    assert_eq!(
        findings(
            two.clone(),
            joined.clone(),
            "services: {web: {network_mode: host}, api: {networks: [b]}}"
        ),
        found(&[("info", json!("r-web-api"))])
    );
    let internal = "services: {web: {networks: [back]}, api: {networks: [back]}}\nnetworks: {back: {internal: true}}";
    assert_eq!(
        findings(two.clone(), json!([]), internal),
        found(&[("error", json!("web"))])
    );
    assert_eq!(
        findings(
            two,
            json!([]),
            "services: {web: {networks: [o]}, api: {networks: [o]}}"
        ),
        found(&[("info", Value::Null)])
    );
}

#[test]
fn a_network_the_file_does_not_settle_is_not_verified() {
    let web = |want: Value| json!([node("web", "service", Some(want))]);
    for networks in [
        "",
        "  other: {external: true}\n",
        "  other: {external: {name: x}}\n",
    ] {
        let compose = format!(
            "services: {{web: {{networks: [back, other]}}}}\nnetworks:\n  back: {{internal: true}}\n{networks}"
        );
        let want = web(json!({"reaches-external-network": false}));
        assert_eq!(
            findings(want, json!([]), &compose),
            found(&[("info", json!("web"))]),
            "{networks}"
        );
    }
    let open = "services: {web: {networks: [front, other]}}\nnetworks: {front: }";
    assert_eq!(
        findings(
            web(json!({"reaches-external-network": true})),
            json!([]),
            open
        ),
        []
    );
    assert_eq!(
        findings(
            web(json!({"reaches-external-network": false})),
            json!([]),
            open
        )[0]
        .0,
        "error"
    );
}

#[test]
fn a_file_that_cannot_be_compared_is_never_a_clean_result() {
    for content in [
        "",
        "services: {}",
        "name: x",
        "KEY=1",
        "include: [a.yaml]\nservices: {api: {}}",
        "services: {api: {extends: {service: base}}}",
    ] {
        let (code, printed, complaint) = drift(json!([service("api")]), json!([]), content, &[]);
        assert_eq!((code, printed.as_str()), (2, ""), "{content}: {complaint}");
    }
    let (code, printed, complaint) = drift(
        json!([]),
        json!([]),
        "services:\n  api:\n    environment: {TOKEN: s3cr3t\n",
        &[],
    );
    assert_eq!(code, 2);
    assert!(complaint.contains("line") && !format!("{printed}{complaint}").contains("s3cr3t"));
    let (arch, _) = files(&json!({"nodes": []}), b"");
    for args in [&["--terraform", "x"][..], &[]] {
        let mut all = vec!["drift", "--arch", arch.to_str().unwrap()];
        all.extend(args);
        assert_eq!(tenet(&all).0, 2, "{args:?}");
    }
}

fn graph() -> (PathBuf, String) {
    let arch = json!({"nodes": [node("user", "actor", None), node("waf", "network", None), service("api"), node("db", "database", None)],
        "relationships": [link("user", "waf"), link("waf", "api"), link("user", "api"), link("api", "user"), link("api", "db")]});
    let (file, _) = files(&arch, b"");
    let shown = file.to_str().unwrap().to_string();
    (file, shown)
}

#[test]
fn every_path_must_pass_what_is_named() {
    let (_, arch) = graph();
    let ask = |extra: &[&str]| {
        let mut args = vec!["paths", "--arch", &arch];
        args.extend(extra);
        tenet(&args)
    };
    let (code, printed, _) = ask(&["--from", "user", "--to", "db", "--must-pass-id", "waf"]);
    assert_eq!(
        (code, printed.as_str()),
        (
            1,
            "2 path(s) from user to db\nVIOLATION path skips required hop: user -> api -> db\n"
        )
    );
    assert_eq!(
        ask(&["--from=user", "--to=db", "--must-pass-type=service"]).0,
        0
    );
    assert_eq!(
        ask(&["--from", "db", "--to", "user"]).1,
        "0 path(s) from db to user\n"
    );
    // A part that is not there is an error, not a clean result.
    for (from, to, missing) in [("usr", "db", "usr"), ("user", "dbx", "dbx")] {
        let (code, printed, complaint) = ask(&["--from", from, "--to", to]);
        assert_eq!((code, printed.as_str()), (2, ""));
        assert_eq!(complaint, format!("tenet: no part '{missing}' in {arch}\n"));
    }
    assert_eq!(ask(&["--from", "user"]).0, 2);
}

/// What `tools/add_control.py` writes for this design and each control of the library.
#[test]
fn a_control_is_added_as_the_python_tool_adds_it() {
    let design = "{\"nodes\": [{\"unique-id\": \"api\", \"name\": \"Ordres é😀\", \"weight\": 1.0, \"big\": 1e16}], \"relationships\": []}";
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../controls/examples");
    let mut tried = 0;
    for entry in std::fs::read_dir(&examples).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        let control = name.split('.').next().unwrap().to_uppercase();
        let dir = common::scratch();
        let file = dir.join("a.json");
        std::fs::write(&file, design).unwrap();
        let args = [
            "add-control",
            "--arch",
            file.to_str().unwrap(),
            "--element",
            "api",
            "--control",
            &control,
        ];
        let (code, printed, complaint) = tenet(&args);
        assert_eq!(code, 0, "{complaint}");
        let domain = control.to_lowercase().replace("sec-", "");
        let domain = domain.rsplit_once('-').unwrap().0;
        assert_eq!(
            printed,
            format!("added {control} to 'api' under controls.{domain}\n")
        );
        let written = std::fs::read_to_string(&file)
            .unwrap()
            .replace("\r\n", "\n");
        assert!(written.starts_with("{\n  \"nodes\": [\n    {\n      \"unique-id\": \"api\",\n      \"name\": \"Ordres \\u00e9\\ud83d\\ude00\",\n      \"weight\": 1.0,\n      \"big\": 1e+16,\n      \"controls\": {\n"), "{written}");
        assert!(written.ends_with("\n  \"relationships\": []\n}\n"));
        tried += 1;
    }
    assert!(tried >= 16, "{tried}");
}

#[test]
fn an_unknown_control_or_element_changes_nothing() {
    let (_, arch) = graph();
    let before = std::fs::read(&arch).unwrap();
    let add = |element: &str, control: &str| {
        tenet(&[
            "add-control",
            "--arch",
            &arch,
            "--element",
            element,
            "--control",
            control,
        ])
    };
    let (code, _, complaint) = add("api", "SEC-NO-99");
    assert_eq!(code, 1);
    assert!(
        complaint.starts_with("unknown control SEC-NO-99; available: SEC-AUTHN-01, "),
        "{complaint}"
    );
    let (code, _, complaint) = add("nope", "SEC-TLS-01");
    assert_eq!(
        (code, complaint),
        (1, format!("no node or relationship 'nope' in {arch}\n"))
    );
    assert_eq!(std::fs::read(&arch).unwrap(), before);
}

#[test]
fn an_empty_connects_is_no_connection() {
    let arch = json!({"nodes": [service("a"), service("b")],
        "relationships": [{"unique-id": "r", "relationship-type": {"connects": {}}}]});
    let (file, _) = files(&arch, b"");
    let (code, printed, complaint) = tenet(&[
        "paths",
        "--arch",
        file.to_str().unwrap(),
        "--from",
        "a",
        "--to",
        "b",
    ]);
    assert_eq!(
        (code, printed.as_str()),
        (0, "0 path(s) from a to b\n"),
        "{complaint}"
    );
}

#[test]
fn the_last_part_of_an_id_stands_for_it() {
    let declared = |name: &str| node("f", "service", Some(json!({"compose-service": name})));
    let (code, out, err) = drift(
        json!([declared("a"), declared("b")]),
        json!([]),
        "services:\n  a:\n    image: x\n  b:\n    image: x\n",
        &[],
    );
    assert_eq!(code, 1, "{out}{err}");
    assert!(out.contains("UNMODELLED  a is deployed"), "{out}");
    assert!(!out.contains("UNMODELLED  b"), "{out}");
}
