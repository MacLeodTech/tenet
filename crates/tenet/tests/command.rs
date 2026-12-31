//! Exit codes and output of the `validate` command, as measured from `calm validate`.
mod common;
use common::{arch, scratch, validate};
use serde_json::{Value, json};

fn tenet(files: &[(&str, &str)], args: &[&str]) -> (Option<i32>, String, String) {
    let dir = scratch();
    for (name, text) in files {
        std::fs::write(dir.join(name), text).unwrap();
    }
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(args)
        .current_dir(&dir)
        .output()
        .unwrap();
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    (out.status.code(), text(&out.stdout), text(&out.stderr))
}

/// One warning and no error: a node nothing connects to.
fn warned() -> String {
    let mut a = arch();
    a["relationships"] = json!([]);
    a.to_string()
}

#[test]
fn warnings_fail_only_with_strict() {
    let files = [("a.json", &*warned())];
    assert_eq!(tenet(&files, &["validate", "--arch", "a.json"]).0, Some(0));
    assert_eq!(
        tenet(&files, &["validate", "--arch", "a.json", "--strict"]).0,
        Some(1)
    );
}

#[test]
fn text_names_each_problem_or_says_there_is_none() {
    let (code, out, _) = tenet(
        &[("a.json", &arch().to_string())],
        &["validate", "--arch", "a.json"],
    );
    assert_eq!((code, out.trim()), (Some(0), "No problems found"));
    let (_, out, _) = tenet(&[("a.json", &warned())], &["validate", "--arch", "a.json"]);
    let line = "WARNING  /nodes/api/unique-id  Node with ID 'api' is not referenced by any relationships.  [architecture-nodes-must-be-referenced]";
    assert!(out.contains(line), "{out}");
}

#[test]
fn json_says_whether_there_were_errors_and_warnings() {
    let files = [("a.json", &*warned())];
    let (_, out, _) = tenet(
        &files,
        &["validate", "--arch", "a.json", "--format", "json"],
    );
    let report: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(
        (&report["hasErrors"], &report["hasWarnings"]),
        (&json!(false), &json!(true))
    );
}

#[test]
fn a_wrong_command_line_prints_usage_and_exits_2() {
    for args in [
        &["validate"][..],
        &["validate", "--arch"],
        &["validate", "--arch", "a", "--nope"],
        &["no-such"],
    ] {
        let (code, _, err) = tenet(&[], args);
        assert_eq!(code, Some(2), "{args:?}");
        assert!(err.contains("usage:"), "{err}");
    }
}

#[test]
fn a_missing_file_or_url_map_is_an_error_with_a_message() {
    let (code, _, err) = tenet(&[], &["validate", "--arch", "gone.json"]);
    assert_eq!(code, Some(1));
    assert!(err.contains("gone.json"), "{err}");
    let files = [("a.json", &*arch().to_string()), ("map.json", "[]")];
    let (code, _, err) = tenet(
        &files,
        &["validate", "--arch", "a.json", "--url-map", "map.json"],
    );
    assert_eq!(code, Some(1));
    assert!(err.contains("URL map"), "{err}");
}

#[test]
fn a_pattern_that_refers_to_itself_is_an_error_and_does_not_crash() {
    for pattern in [
        json!({"$ref": "#"}),
        json!({"allOf": [{"$ref": "#/$defs/a"}], "$defs": {"a": {"$ref": "#/$defs/a"}}}),
    ] {
        let run = validate(&arch(), &[("pattern.json", pattern)]);
        assert_eq!(run.code, 1, "{}", run.text);
        assert!(
            run.outputs.iter().any(|o| o["code"] == "json-schema"),
            "{}",
            run.text
        );
    }
}

#[test]
fn a_reader_that_stops_reading_does_not_crash_it() {
    use std::process::Stdio;
    let dir = scratch();
    std::fs::write(dir.join("a.json"), warned()).unwrap();
    let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["validate", "--arch", "a.json", "--strict"])
        .current_dir(&dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stdout.take());
    let out = child.wait_with_output().unwrap();
    assert_eq!(
        out.status.code(),
        Some(1),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[cfg(unix)]
#[test]
fn an_argument_that_is_not_text_is_a_usage_error() {
    use std::os::unix::ffi::OsStrExt;
    let odd = std::ffi::OsStr::from_bytes(b"\xff");
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([odd])
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[cfg(unix)]
#[test]
fn a_linked_file_that_never_ends_is_refused() {
    let mut a = arch();
    a["nodes"][0]["details"] = json!({"detailed-architecture": "/dev/zero"});
    let run = validate(&a, &[]);
    assert!(
        run.text.contains("is outside the project folder"),
        "{}",
        run.text
    );
}
