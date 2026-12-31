//! A design may link only to files of its own project: the Git repository holding it, or
//! without one the folder it is in. What the command line names may be anywhere.
mod common;
use common::arch;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

/// A new folder outside any repository, which the build folder is not.
fn scratch() -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let name = format!(
        "tenet-project-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let dir = std::env::temp_dir().join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(path: &Path, value: &Value) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, value.to_string()).unwrap();
}

/// Runs `validate` on `a.json` from `design` under `root`, where its links are read from.
/// Gives the exit code and the output.
fn run(root: &Path, args: &[&str]) -> (Option<i32>, String) {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["validate", "--arch", "a.json", "--format", "json"])
        .args(args)
        .current_dir(root.join("design"))
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    (
        out.status.code(),
        text + &String::from_utf8_lossy(&out.stderr),
    )
}

fn linking(to: &str) -> Value {
    let mut a = arch();
    a["nodes"][0]["details"] = json!({"detailed-architecture": to});
    a
}

const OUTSIDE: &str = "is outside the project folder";

#[test]
fn a_link_out_of_the_folder_is_an_error_without_a_repository() {
    let root = scratch();
    write(&root.join("secret.json"), &arch());
    write(&root.join("design/a.json"), &linking("../secret.json"));
    let (code, out) = run(&root, &[]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains(OUTSIDE), "{out}");
}

#[test]
fn a_link_within_the_repository_is_followed() {
    let root = scratch();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    write(&root.join("shared/sub.json"), &arch());
    write(&root.join("design/a.json"), &linking("../shared/sub.json"));
    let (code, out) = run(&root, &[]);
    assert_eq!(code, Some(0), "{out}");
}

#[test]
fn a_requirement_named_by_an_absolute_path_outside_is_refused() {
    let root = scratch();
    let secret = root.join("secret.json");
    write(&secret, &json!({"$id": "https://example.invalid/s.json"}));
    let mut a = arch();
    a["nodes"][0]["controls"] = json!({"c": {"description": "d", "requirements":
        [{"requirement-url": secret.to_str().unwrap(), "config": {"a": 1}}]}});
    write(&root.join("design/a.json"), &a);
    let (code, out) = run(&root, &[]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains(OUTSIDE), "{out}");
}

#[test]
fn a_refused_interface_definition_is_an_error_not_a_warning() {
    let root = scratch();
    write(
        &root.join("def.json"),
        &json!({"$id": "https://example.invalid/d.json"}),
    );
    let mut a = arch();
    a["nodes"][0]["interfaces"] =
        json!([{"unique-id": "i", "definition-url": "../def.json", "config": {}}]);
    write(&root.join("design/a.json"), &a);
    let (code, out) = run(&root, &[]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains(OUTSIDE), "{out}");
}

#[test]
fn a_refused_required_pattern_is_not_passed_over() {
    let root = scratch();
    write(&root.join("need.json"), &json!({"type": "object"}));
    let mut a = linking("sub.json");
    a["nodes"][0]["details"]["required-pattern"] = json!("../need.json");
    write(&root.join("design/sub.json"), &arch());
    write(&root.join("design/a.json"), &a);
    let (code, out) = run(&root, &[]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains(OUTSIDE), "{out}");
}

#[test]
fn files_the_command_line_names_may_be_anywhere() {
    let root = scratch();
    write(&root.join("elsewhere/sub.json"), &arch());
    write(
        &root.join("elsewhere/map.json"),
        &json!({"https://example.invalid/sub": "sub.json"}),
    );
    write(
        &root.join("design/a.json"),
        &linking("https://example.invalid/sub"),
    );
    let (code, out) = run(&root, &["--url-map", "../elsewhere/map.json"]);
    assert_eq!(code, Some(0), "{out}");
}

#[cfg(unix)]
#[test]
fn a_link_that_leaves_through_a_symbolic_link_is_refused() {
    let root = scratch();
    write(&root.join("secret.json"), &arch());
    write(&root.join("design/a.json"), &linking("inner.json"));
    std::os::unix::fs::symlink("../secret.json", root.join("design/inner.json")).unwrap();
    let (code, out) = run(&root, &[]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains(OUTSIDE), "{out}");
}
