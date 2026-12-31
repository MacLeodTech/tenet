//! What the review of stage 3a set aside to be done after.
mod common;

use serde_json::{Value, json};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tenet::py::re::Pattern;
use tenet::yaml11;

fn design(text: &str) -> std::path::PathBuf {
    let file = common::scratch().join("a.json");
    std::fs::write(&file, text).unwrap();
    file
}

/// Runs tenet, which must end within the time.
fn tenet(args: &[&str]) -> (i32, String) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let started = Instant::now();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed() > Duration::from_secs(20) {
            child.kill().unwrap();
            panic!("tenet did not end: {args:?}");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let out = child.wait_with_output().unwrap();
    (
        out.status.code().unwrap(),
        String::from_utf8(out.stdout).unwrap().replace("\r\n", "\n"),
    )
}

#[test]
fn add_control_leaves_the_numbers_of_the_design_as_they_are() {
    let file = design(
        r#"{"nodes": [{"unique-id": "api", "a": 12345678901234567890123, "b": -0, "c": -98765432109876543210, "d": -0.0, "e": 18446744073709551615, "f": "-0 12345678901234567890123"}]}"#,
    );
    let (code, _) = tenet(&[
        "add-control",
        "--arch",
        file.to_str().unwrap(),
        "--element",
        "api",
        "--control",
        "SEC-TLS-01",
    ]);
    assert_eq!(code, 0);
    let written = std::fs::read_to_string(&file)
        .unwrap()
        .replace("\r\n", "\n");
    for line in [
        "\"a\": 12345678901234567890123,",
        "\"b\": 0,",
        "\"c\": -98765432109876543210,",
        "\"d\": -0.0,",
        "\"e\": 18446744073709551615,",
        "\"f\": \"-0 12345678901234567890123\",",
    ] {
        assert!(written.contains(line), "{line}\n{written}");
    }
    let bad = design(r#"{"nodes": [{"unique-id": "api", "a": 0123456789012345678901234}]}"#);
    assert_eq!(
        tenet(&[
            "add-control",
            "--arch",
            bad.to_str().unwrap(),
            "--element",
            "api",
            "--control",
            "SEC-TLS-01"
        ])
        .0,
        1
    );
}

#[test]
fn a_refused_yaml_file_says_what_is_not_read() {
    let why = |text: &str| yaml11::load(text).unwrap_err().why.unwrap_or_default();
    assert!(why("x: .inf").contains(".inf"));
    assert!(why("x: .NaN").contains(".nan"));
    assert!(why("x: 123456789012345678901234567890").contains("too large"));
    let mut bomb = "a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n".to_string();
    for i in 1..8 {
        let of = format!("*a{}", i - 1);
        bomb += &format!("a{i}: &a{i} [{}]\n", vec![of; 10].join(", "));
    }
    assert!(why(&bomb).contains("aliases"), "{}", why(&bomb));
    assert!(why(&format!("x: {}{}", "[".repeat(600), "]".repeat(600))).contains("deep"));
    // What Python refuses too stays "not valid YAML".
    assert_eq!(why("x: ["), "");
    assert_eq!(why("x: 2024-13-45"), "");
    assert_eq!(why("x: 0x_"), "");
}

/// Fifteen parts that all reach each other and the start, and no way from them to the end.
fn dead_ends() -> Value {
    let names: Vec<String> = (0..15).map(|i| format!("n{i}")).collect();
    let mut pairs: Vec<(&str, &str)> = vec![("start", "end")];
    for a in &names {
        pairs.push(("start", a));
        pairs.push((a, "start"));
        pairs.extend(
            names
                .iter()
                .filter(|b| *b != a)
                .map(|b| (a.as_str(), b.as_str())),
        );
    }
    let relationships: Vec<Value> = pairs
        .iter()
        .enumerate()
        .map(|(i, (a, b))| {
            json!({"unique-id": format!("r{i}"),
            "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}})
        })
        .chain([json!({"unique-id": "empty", "relationship-type": {"connects": {}}})])
        .collect();
    let mut nodes: Vec<Value> = ["start", "end"]
        .into_iter()
        .chain(names.iter().map(String::as_str))
        .map(|id| json!({"unique-id": id, "node-type": "service"}))
        .collect();
    nodes[0]["controls"] = json!({"c": {"requirements": [{"config": {"control-id": "SEC-1",
        "enforcement": [{"check": "paths-must-traverse", "message": "m", "from": "start", "to": "end",
                         "must-pass-id": ["n0"]}]}}]}});
    json!({"nodes": nodes, "relationships": relationships})
}

#[test]
fn parts_that_lead_nowhere_are_not_walked_through() {
    let file = design(&dead_ends().to_string());
    let file = file.to_str().unwrap();
    let (code, printed) = tenet(&["paths", "--arch", file, "--from", "start", "--to", "end"]);
    assert_eq!(
        (code, printed.as_str()),
        (0, "1 path(s) from start to end\n")
    );
    let (code, printed) = tenet(&["enforce", "--arch", file, "--model-only"]);
    assert_eq!(code, 1, "{printed}");
    assert!(
        printed.contains("path skips a required hop: start -> end"),
        "{printed}"
    );
}

#[test]
fn an_exact_count_that_gives_nothing_back() {
    let found = |pattern: &str, text: &str| Pattern::new(pattern).unwrap().search(text).unwrap();
    // As Python 3.14: possessive as a whole, not each time round.
    assert!(!found(r"(?:k*[ab]{1,2}){2}+c", "abc"));
    assert!(found(r"(?!(?:k*[ab]{1,2}){2}+c)abc", "abc"));
    assert!(found(r"a{3}+b", "aaab"));
}
