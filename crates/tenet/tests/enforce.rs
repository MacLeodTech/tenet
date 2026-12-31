//! `tenet enforce` on the design alone. The files in data/enforce are what tools/enforce.py printed.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

fn data(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/enforce")
        .join(name)
}

/// Runs tenet and gives (exit code, what it printed, what it complained of).
fn tenet(args: &[&str]) -> (i32, String, String) {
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

fn enforce(arch: &Value, extra: &[&str]) -> (i32, String, String) {
    let dir = common::scratch();
    let file = dir.join("a.json");
    std::fs::write(&file, arch.to_string()).unwrap();
    let mut args = vec![
        "enforce",
        "--arch",
        file.to_str().unwrap(),
        "--repo",
        dir.to_str().unwrap(),
    ];
    args.extend(extra);
    tenet(&args)
}

fn control(checks: Value) -> Value {
    json!({"nodes": [], "relationships": [],
           "controls": {"c": {"requirements": [{"config": {"control-id": "SEC-X", "enforcement": checks}}]}}})
}

#[test]
fn a_design_is_judged_as_the_python_tool_judges_it() {
    let arch = data("design.json");
    let repo = common::scratch();
    for (name, code, extra) in [
        ("text", 1, &[][..]),
        ("json", 1, &["--json"]),
        ("model", 1, &["--model-only"]),
        ("compose", 0, &["--only", "compose", "--json"]),
        ("terraform", 1, &["--only=terraform"]),
    ] {
        let mut args = vec![
            "enforce",
            "--arch",
            arch.to_str().unwrap(),
            "--repo",
            repo.to_str().unwrap(),
        ];
        args.extend(extra);
        let expected = std::fs::read_to_string(data(&format!("design.{name}.out"))).unwrap();
        let (got, printed, _) = tenet(&args);
        assert_eq!(printed, expected.replace("\r\n", "\n"), "{name}");
        assert_eq!(got, code, "{name}");
    }
}

#[test]
fn a_clean_design_and_one_with_something_not_verified_say_so() {
    let none = control(json!([]));
    assert_eq!(enforce(&none, &[]).1, "All 0 enforcement checks pass\n");

    let unsaid = control(json!([{"check": "tf-exposure", "resources": [], "message": "m"}]));
    let (code, printed, _) = enforce(&unsaid, &[]);
    assert_eq!(code, 0);
    assert!(
        printed.starts_with("No violations; 1 not verified\n"),
        "{printed}"
    );
    assert_eq!(enforce(&unsaid, &["--strict"]).0, 1);
}

#[test]
fn what_is_not_ported_stops_before_anything_is_checked() {
    let arch = control(json!([]));
    for option in ["--tfshow", "--kubernetes"] {
        let (code, printed, complaint) = enforce(&arch, &[option, "x"]);
        assert_eq!((code, printed.as_str()), (2, ""));
        assert_eq!(complaint, format!("tenet: {option} is not ported yet\n"));
    }
}

#[test]
fn a_bad_call_exits_2() {
    let arch = data("design.json");
    let arch = arch.to_str().unwrap();
    for args in [
        &["enforce"][..],
        &["enforce", "--arch", arch],
        &["enforce", "--arch", arch, "--repo", "no-such-folder"],
        &["enforce", "--arch", arch, "--model-only", "--only", "all"],
        &["enforce", "--arch", arch, "--model-only", "--strange"],
        &["enforce", "--arch"],
    ] {
        assert_eq!(tenet(args).0, 2, "{args:?}");
    }
    assert_eq!(tenet(&["enforce", "--arch", arch, "--model-only"]).0, 1);
}

#[test]
fn a_setting_of_the_wrong_kind_names_the_control_and_passes_nothing() {
    for check in [
        json!({"check": "forbid-pattern", "paths": "*.py", "regex": "x", "message": "m"}),
        json!({"check": "require-pattern", "paths": ["*.py"], "message": "m"}),
        json!({"check": "require-pattern", "paths": ["*.py"], "regex": "(", "message": "m"}),
        json!({"check": "paths-must-traverse", "from": "a", "message": "m"}),
        json!({"message": "m"}),
        json!("forbid-pattern"),
    ] {
        let (code, printed, complaint) = enforce(&control(json!([check])), &[]);
        assert_eq!((code, printed.as_str()), (1, ""), "{check}");
        assert!(
            complaint.starts_with("tenet: control SEC-X: "),
            "{check}: {complaint}"
        );
    }
}
