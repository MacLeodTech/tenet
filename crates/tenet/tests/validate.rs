//! `tenet validate`, run as a user runs it.
mod common;
use common::{arch, validate};
use serde_json::json;

#[test]
fn a_node_without_a_name_is_an_error_at_that_node() {
    let mut a = arch();
    a["nodes"][0].as_object_mut().unwrap().remove("name");
    let run = validate(&a, &[]);
    assert_eq!(run.code, 1);
    assert!(
        run.has(
            "json-schema",
            "/nodes/api",
            "must have required property 'name'"
        ),
        "{}",
        run.text
    );
}

#[test]
fn a_clean_architecture_passes() {
    let run = validate(&arch(), &[]);
    assert_eq!((run.code, run.outputs.len()), (0, 0), "{}", run.text);
}

#[test]
fn a_requirement_url_that_cannot_be_loaded_is_an_error_and_never_a_pass() {
    let mut a = arch();
    a["controls"] = json!({"security": {"description": "d", "requirements": [
        {"requirement-url": "https://example.invalid/missing.json", "config": {}}]}});
    let run = validate(&a, &[]);
    assert_eq!(run.code, 1, "{}", run.text);
}

#[test]
fn a_file_that_is_not_json_gives_a_message_and_no_report() {
    let run = validate_text("not json");
    assert_eq!(run.0, 1);
    assert!(run.1.contains("is not valid JSON"), "{}", run.1);
}

fn validate_text(text: &str) -> (i32, String) {
    let dir = common::scratch();
    std::fs::write(dir.join("arch.json"), text).unwrap();
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["validate", "--arch", "arch.json"])
        .current_dir(&dir)
        .output()
        .unwrap();
    (
        out.status.code().unwrap(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[test]
fn nodes_that_is_not_a_list_is_reported_without_a_crash() {
    let mut a = arch();
    a["nodes"] = json!({"not": "a list"});
    let run = validate(&a, &[]);
    assert_eq!(run.code, 1, "{}", run.text);
    assert!(
        run.has("json-schema", "/nodes", "must be array"),
        "{}",
        run.text
    );
}
