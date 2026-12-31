//! Cases where the Python tools fail a run that must not pass here.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tenet::enforce;

fn project(files: &[(&str, &str)]) -> PathBuf {
    let dir = common::scratch();
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    dir
}

fn violations(arch: &Value, repo: &Path) -> Vec<String> {
    let options = enforce::Options {
        repo: repo.into(),
        ..Default::default()
    };
    enforce::run(arch, &options)
        .unwrap()
        .violations
        .iter()
        .map(|f| f.json["message"].as_str().unwrap().to_string())
        .collect()
}

fn on_a_part(control: Value) -> Value {
    json!({"nodes": [{"unique-id": "api", "node-type": "service",
        "controls": {"c": {"requirements": [control]}}}]})
}

fn library(id: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../../controls/examples/{id}.control.json"));
    on_a_part(serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap())
}

fn check(check: Value) -> Value {
    on_a_part(json!({"config": {"control-id": "SEC-1", "enforcement": [check]}}))
}

fn holds(found: &[String], part: &str) -> bool {
    found.iter().any(|m| m.contains(part))
}

#[test]
fn a_long_line_does_not_hide_what_is_below_it() {
    let long = "a=1;".repeat(400_000);
    let text = format!("{long}\nconst o={{rejectUnauthorized: false}}\n");
    let repo = project(&[("src/app.min.js", &text)]);
    let found = violations(&library("sec-tls-01"), &repo);
    assert!(holds(&found, "src/app.min.js:2"), "{found:?}");
    let long = "a=1;".repeat(800_000);
    let text = format!("{long}\n\nkey = \"AKIAABCDEFGHIJKLMNOP\"\n");
    let repo = project(&[("src/app.min.js", &text)]);
    let found = violations(&library("sec-secret-01"), &repo);
    assert!(holds(&found, "src/app.min.js:3"), "{found:?}");
}

/// A search that gives up is a failed run: Python would have had an answer.
#[test]
fn a_pattern_that_gives_up_fails_and_the_rest_is_searched() {
    let slow = r"^(?:(a)\1?)+$";
    let text = format!("{}!\naa\n", "a".repeat(60));
    let repo = project(&[("src/a.py", &text)]);
    let ask = |kind: &str| {
        check(json!({"check": kind, "message": "m", "paths": ["**/*.py"], "regex": slow}))
    };
    let found = violations(&ask("forbid-pattern"), &repo);
    assert!(holds(&found, "took too long on src/a.py"), "{found:?}");
    assert!(holds(&found, "src/a.py:2"), "{found:?}");
    let only = project(&[("src/a.py", &format!("{}!\n", "a".repeat(60)))]);
    let found = violations(&ask("require-pattern"), &only);
    assert!(holds(&found, "took too long on src/a.py"), "{found:?}");
    let mut part = library("sec-authn-01");
    let config = &mut part["nodes"][0]["controls"]["c"]["requirements"][0]["config"];
    config["code"] = json!("src");
    config["enforcement"] =
        json!([{"check": "require-pattern", "message": "m", "paths": ["**/*.py"], "regex": slow}]);
    let found = violations(&part, &only);
    assert!(holds(&found, "took too long on"), "{found:?}");
}

#[test]
fn a_compose_file_with_line_ends_only_yaml_1_1_knows_is_refused() {
    for end in [
        '\u{2028}', '\u{2029}', '\u{85}', '\u{7}', '\u{7f}', '\u{9f}',
    ] {
        let text = format!(
            "services:\n  api:\n    image: a:1\n    # note{end}    ports: [\"5432:5432\"]\n    restart: always\n"
        );
        let repo = project(&[("compose.yaml", &text)]);
        let found = violations(
            &check(json!({"check": "compose-images-pinned", "message": "m"})),
            &repo,
        );
        assert!(
            found.len() == 1 && holds(&found, "at line 4"),
            "{end:?}: {found:?}"
        );
    }
    let repo = project(&[(
        "compose.yaml",
        "%YAML 2.0\n---\nservices: {api: {image: 'a:1'}}\n",
    )]);
    let found = violations(
        &check(json!({"check": "compose-images-pinned", "message": "m"})),
        &repo,
    );
    assert_eq!(found.len(), 1, "{found:?}");
}

#[cfg(all(unix, not(target_os = "macos")))]
#[test]
fn files_whose_names_are_not_text_are_each_searched() {
    use std::os::unix::ffi::OsStrExt;
    let repo = project(&[]);
    let named = |bytes: &[u8]| repo.join(std::ffi::OsStr::from_bytes(bytes));
    std::fs::create_dir(named(b"src")).unwrap();
    std::fs::write(named(b"src/a\xfe.py"), "ok").unwrap();
    std::fs::write(named(b"src/a\xff.py"), "SECRET").unwrap();
    for extra in [json!({}), json!({"code-extensions": [".py"]})] {
        let mut ask = json!({"check": "forbid-pattern", "message": "m", "paths": ["**/*.py"], "regex": "SECRET"});
        if let Some(extensions) = extra.get("code-extensions") {
            ask["code-extensions"] = extensions.clone();
            ask["paths"] = json!(["**/a*"]);
        }
        assert_eq!(violations(&check(ask), &repo).len(), 1, "{extra}");
    }
    let mut part = library("sec-authn-01");
    let config = &mut part["nodes"][0]["controls"]["c"]["requirements"][0]["config"];
    config["code"] = json!("src");
    config["marker"] = json!("ok");
    config["handlers"] = json!("*.py");
    assert_eq!(violations(&part, &repo).len(), 1);
}
