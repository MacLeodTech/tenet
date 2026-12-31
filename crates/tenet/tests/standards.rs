//! The tests of `tenet/test/standards.test.mjs`.

mod common;

use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use tenet::design::{convert, library, standards};

fn repo(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(path)
}

fn shipped() -> standards::Standards {
    standards::load(&repo("standards"), false).unwrap()
}

fn evaluated(
    nodes: serde_json::Value,
    sets: &[&str],
) -> Vec<(String, serde_json::Value, serde_json::Value, String)> {
    let std = shipped();
    let library = library::load(std::slice::from_ref(&std.library)).unwrap();
    let arch = convert(&json!({"nodes": nodes}).to_string(), &library)
        .unwrap()
        .arch;
    let sets: Vec<String> = sets.iter().map(|s| s.to_string()).collect();
    standards::evaluate(&arch, &std, &sets)
        .unwrap()
        .into_iter()
        .map(|f| (f.severity.to_string(), f.element, f.control, f.message))
        .collect()
}

#[test]
fn what_is_missing_is_found_and_what_is_there_is_quiet() {
    let found = evaluated(json!({"db": {"type": "database"}}), &["personal-data"]);
    let errors: Vec<_> = found.iter().filter(|f| f.0 == "error").collect();
    assert_eq!(
        (&errors[0].1, &errors[0].2, errors.len()),
        (&json!("db"), &json!("SEC-DATA-01"), 1)
    );
    assert!(errors[0].3.contains("personal-data"));
    let quiet = json!({"db": {"type": "database", "controls": ["SEC-DATA-01"]}, "api": {"type": "service", "controls": ["SEC-LOG-01"]}});
    assert!(evaluated(quiet, &["personal-data"]).is_empty());
    let none = evaluated(json!({"a": {"type": "service"}}), &["baseline"]);
    assert_eq!(
        (none.len(), none[0].0.as_str(), &none[0].2),
        (1, "warning", &json!("SEC-SECRET-01"))
    );
    assert!(none[0].3.contains("system"));
}

#[test]
fn an_unknown_set_is_an_error_never_nothing_required() {
    let std = shipped();
    for name in ["nope", "constructor"] {
        let sets = vec![name.to_string()];
        assert!(
            standards::evaluate(&json!({"nodes": [], "relationships": []}), &std, &sets)
                .unwrap_err()
                .contains(name)
        );
        assert!(
            standards::patterns_for(&std, &sets)
                .unwrap_err()
                .contains(name)
        );
    }
    let found = standards::patterns_for(&std, &["personal-data".to_string()]).unwrap();
    assert_eq!(found.len(), 1);
    assert!(
        found[0].ends_with("templates/starter/baseline.pattern.json"),
        "{found:?}"
    );
}

/// A standards directory holding a copy of `controls/` and the given manifest.
fn folder(manifest: &str) -> PathBuf {
    let dir = common::scratch();
    for part in ["controls/schemas", "controls/examples"] {
        fs::create_dir_all(dir.join(part)).unwrap();
        for entry in fs::read_dir(repo(part)).unwrap() {
            let entry = entry.unwrap();
            fs::copy(entry.path(), dir.join(part).join(entry.file_name())).unwrap();
        }
    }
    fs::copy(
        repo("controls/url-map.json"),
        dir.join("controls/url-map.json"),
    )
    .unwrap();
    fs::write(dir.join("standards.yaml"), manifest).unwrap();
    dir
}

#[test]
fn a_manifest_that_could_silently_require_nothing_is_rejected() {
    let rule = |r: &str| format!("library: controls\nsets:\n  s:\n    - {r}\n");
    for (manifest, part) in [
        (
            rule("{control: SEC-NOPE-01, on: {node-type: system}}"),
            "SEC-NOPE-01",
        ),
        (rule("{control: SEC-TLS-01}"), "\"on\""),
        (
            rule("{control: SEC-TLS-01, on: {relationship: conects}}"),
            "conects",
        ),
        (
            rule("{control: SEC-TLS-01, on: {node_type: system}}"),
            "node_type",
        ),
        (
            rule("{contrl: SEC-TLS-01, on: {node-type: system}}"),
            "contrl",
        ),
        (rule("{pattern: missing.json}"), "missing.json"),
        (
            rule("{control: SEC-FW-01, on: {node-type: system}}"),
            "limits every rule",
        ),
        (
            "library: controls\nsets: {s: []}".into(),
            "must be a list of rules",
        ),
        ("library: controls\nsets: {}".into(), "at least one set"),
        (
            "sets: {s: [{control: SEC-TLS-01, on: {node-type: system}}]}".into(),
            "library must be a path",
        ),
        (
            "library: nowhere\nsets: {s: [1]}".into(),
            "nowhere does not exist",
        ),
        (
            "library: controls\nsets: {s: [1]}\nmore: 1".into(),
            "two keys",
        ),
    ] {
        let error = standards::load(&folder(&manifest), false)
            .err()
            .expect(&manifest);
        assert!(
            error.starts_with("standards.yaml: ") && error.contains(part),
            "{error} for {manifest}"
        );
    }
    let good = "library: controls\nsets: {s: [{control: SEC-TLS-01, on: {node-type: system}}]}";
    assert!(standards::load(&folder(good), false).is_ok());
    let dir = folder(good);
    fs::write(dir.join("controls/url-map.json"), "{}").unwrap();
    assert!(
        standards::load(&dir, false)
            .err()
            .unwrap()
            .contains("url-map")
    );
}

#[test]
fn a_fetched_repository_may_not_reach_outside_itself() {
    assert!(
        standards::load(&repo("standards"), true)
            .err()
            .unwrap()
            .contains("outside")
    );
}

#[test]
fn pipeline_rules_are_checked_as_they_are_loaded() {
    let good = "pipeline: tests, before: production, level: error";
    let load = |rule: &str| {
        standards::load(
            &folder(&format!("library: controls\nsets: {{mine: [{{{rule}}}]}}")),
            false,
        )
    };
    let loaded = load(good).unwrap();
    let sets = vec!["mine".to_string()];
    assert!(standards::patterns_for(&loaded, &sets).unwrap().is_empty());
    for rule in [
        good.replace("tests", "testing"),
        good.replace("tests", "deploy"),
        good.replace("production", "staging"),
        good.replace("error", "fatal"),
        "pipeline: tests, level: error".into(),
        format!("{good}, when: x"),
        format!("{good}, also: x"),
        format!("{good}, also: [\"\"]"),
        format!("{good}, environments: []"),
    ] {
        assert!(
            load(&rule).err().expect(&rule).contains("set 'mine'"),
            "{rule}"
        );
    }
}

// From the review: wrong types must not pass as names.
#[test]
fn names_that_are_not_text_are_refused() {
    let rule = |r: &str| format!("library: controls\nsets:\n  s:\n    - {r}\n");
    for manifest in [
        rule("{control: [SEC-TLS-01], on: {node-type: system}}"),
        rule("{control: SEC-TLS-01, on: {relationship: [connects]}}"),
    ] {
        assert!(
            standards::load(&folder(&manifest), false).is_err(),
            "{manifest}"
        );
    }
    let good = "library: controls\nsets: {s: [{control: SEC-TLS-01, on: {node-type: system}}]}";
    for config in [r#"{"control_id": "X-1"}"#, r#"{"control-id": 7}"#] {
        let dir = folder(good);
        let example = format!(r#"{{"requirement-url": "u", "config": {config}}}"#);
        fs::write(dir.join("controls/examples/x.control.json"), example).unwrap();
        assert!(
            standards::load(&dir, false)
                .err()
                .unwrap()
                .contains("control-id"),
            "{config}"
        );
    }
    let dir = folder(good);
    fs::write(
        dir.join("controls/url-map.json"),
        r#"{"u": ["schemas/enforcement.defs.json"]}"#,
    )
    .unwrap();
    assert!(
        standards::load(&dir, false)
            .err()
            .unwrap()
            .contains("url-map.json")
    );
}

#[test]
fn a_manifest_that_is_not_yaml_names_its_line() {
    let error = standards::load(&folder("library: controls\nsets:\n  s: 1\n t: 2\n"), false)
        .err()
        .unwrap();
    assert!(
        error.starts_with("standards.yaml: ") && error.ends_with("(line 4)"),
        "{error}"
    );
}
