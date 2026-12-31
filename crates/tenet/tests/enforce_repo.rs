//! The checks that read a repository, as tests of tools/enforce.py hold them.
mod common;

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use tenet::enforce::{self, Report};

const KEY: &str = concat!("AKIA", "ABCDEFGHIJKLMNOP");

fn library(control: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../../controls/examples/{control}.control.json"));
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

fn project(files: &[(&str, &str)]) -> PathBuf {
    let dir = common::scratch();
    write(&dir, files);
    dir
}

fn write(dir: &Path, files: &[(&str, &str)]) {
    for (name, text) in files {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

fn judge(requirement: Value, repo: &Path) -> Report {
    let arch = json!({"nodes": [{"unique-id": "api", "node-type": "service",
        "controls": {"c": {"requirements": [requirement]}}}]});
    let options = enforce::Options {
        repo: repo.into(),
        ..Default::default()
    };
    enforce::run(&arch, &options).unwrap()
}

fn requirement(checks: Value) -> Value {
    json!({"config": {"control-id": "SEC-X", "enforcement": checks}})
}

fn said(findings: &[enforce::findings::Finding]) -> Vec<String> {
    findings
        .iter()
        .map(|f| f.json["message"].as_str().unwrap().to_string())
        .collect()
}

fn violations(report: &Report) -> String {
    said(&report.violations).join(" | ")
}

fn notes(report: &Report) -> String {
    said(&report.unverified).join(" | ")
}

fn git(repo: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env_remove("GIT_DIR")
        .output()
        .unwrap()
        .status;
    assert!(status.success(), "git {args:?}");
}

#[test]
fn a_required_line_must_be_in_some_file() {
    let checks = || {
        requirement(
            json!([{"check": "require-pattern", "paths": ["src/**/*.py"],
        "regex": "audit\\(", "message": "audit"}]),
        )
    };
    let none = judge(checks(), &project(&[]));
    assert_eq!(violations(&none), "");
    assert_eq!(
        notes(&none),
        "audit [not verified: no files match ['src/**/*.py']]"
    );
    let without = judge(checks(), &project(&[("src/a.py", "x = 1\n")]));
    assert_eq!(
        violations(&without),
        "audit [no match for /audit\\(/ in ['src/**/*.py']]"
    );
    let with = judge(checks(), &project(&[("src/a.py", "audit(x)\n")]));
    assert_eq!(
        (violations(&with).as_str(), notes(&with).as_str()),
        ("", "")
    );
}

#[cfg(unix)]
#[test]
fn a_required_line_only_in_a_file_linked_from_outside_is_not_verified() {
    use std::os::unix::fs::symlink;
    let checks = || {
        requirement(json!([{"check": "require-pattern", "paths": ["*.py"],
        "regex": "require_auth", "message": "auth"}]))
    };
    let outside = project(&[("a.py", "require_auth\n")]);
    let repo = project(&[]);
    symlink(outside.join("a.py"), repo.join("a.py")).unwrap();
    let report = judge(checks(), &repo);
    assert_eq!(violations(&report), "");
    assert_eq!(
        notes(&report),
        "auth [not verified: a.py links outside the repository]"
    );
    // A file of the project that holds it is enough.
    write(&repo, &[("b.py", "require_auth\n")]);
    assert_eq!(notes(&judge(checks(), &repo)), "");
    // And what fails today still fails: nothing anywhere holds the line.
    std::fs::write(outside.join("a.py"), "x\n").unwrap();
    std::fs::write(repo.join("b.py"), "x\n").unwrap();
    assert_eq!(
        violations(&judge(checks(), &repo)),
        "auth [no match for /require_auth/ in ['*.py']]"
    );
}

#[test]
fn a_forbidden_line_is_reported_where_it_is() {
    let repo = project(&[("src/a.py", "ok\r\nrequests.get(u, verify=False)\r\n")]);
    let report = judge(library("sec-tls-01"), &repo);
    assert!(
        violations(&report).contains("[src/a.py:2]"),
        "{}",
        violations(&report)
    );
    assert_eq!(report.violations[0].json["file"], "src/a.py");
    assert_eq!(report.violations[0].json["line"], 2);
}

#[test]
fn what_is_left_out_of_a_search_is_named_once() {
    let repo = project(&[
        ("ok.py", ""),
        ("build/a.py", ""),
        ("web/node_modules/b.js", ""),
        ("x_test.go", ""),
        ("test_y.py", ""),
    ]);
    let report = judge(library("sec-tls-01"), &repo);
    let left: Vec<String> = said(&report.unverified)
        .into_iter()
        .filter(|n| n.contains("not searched"))
        .collect();
    assert_eq!(left.len(), 1, "{left:?}");
    for part in ["build", "web/node_modules", "2 test files"] {
        assert!(left[0].contains(part), "{}", left[0]);
    }
    let repo = project(&[
        ("ok.py", ""),
        ("build/readme.md", ""),
        (".git/x.py", ""),
        ("src/tests/a.py", ""),
    ]);
    assert!(!notes(&judge(library("sec-tls-01"), &repo)).contains("not searched"));
}

#[test]
fn a_copy_of_the_checker_is_not_the_projects_source() {
    let mark = "Run the enforcement checks declared inside an architecture's controls";
    let repo = project(&[
        (
            "tools/enforce.py",
            &format!("\"\"\"{mark}\"\"\"\nverify=False\n"),
        ),
        ("tools/drift.py", "verify=False\n"),
        ("tools/mine.py", "verify=False\n"),
    ]);
    let found = violations(&judge(library("sec-tls-01"), &repo));
    assert!(found.contains("tools/mine.py:1"), "{found}");
    assert!(
        !found.contains("enforce.py") && !found.contains("drift.py"),
        "{found}"
    );
}

#[test]
fn ignored_folders_are_left_to_git() {
    let files = [
        (".gitignore", "target/\n.env\n"),
        ("target/out.txt", KEY),
        ("target/key.pem", "x"),
        ("src.txt", "ok"),
    ];
    let secret = || library("sec-secret-01");
    let plain = project(&files);
    let found = violations(&judge(secret(), &plain));
    assert!(
        found.contains("target/out.txt") && found.contains("target/key.pem"),
        "{found}"
    );

    let repo = project(&files);
    git(&repo, &["init", "-q"]);
    let report = judge(secret(), &repo);
    assert_eq!(violations(&report), "");
    assert!(notes(&report).contains("folders Git ignores were not searched: target"));
    // An ignored file that stands alone is still read, and so is what Git tracks.
    write(&repo, &[(".env", "A=1")]);
    assert!(violations(&judge(secret(), &repo)).contains(".env"));
    git(&repo, &["add", "-f", "target/out.txt"]);
    assert!(violations(&judge(secret(), &repo)).contains("target/out.txt"));
    // A repository that is itself inside an ignored folder is searched whole.
    assert!(violations(&judge(secret(), &repo.join("target"))).contains("out.txt"));
}

#[cfg(unix)]
#[test]
fn a_hostile_git_folder_runs_nothing() {
    let marker = common::scratch().join("ran");
    let repo = project(&[("src.txt", "ok"), ("sub/x", "")]);
    git(&repo, &["init", "-q"]);
    let command = format!("touch {}", marker.display());
    git(&repo, &["config", "core.fsmonitor", &command]);
    judge(library("sec-secret-01"), &repo);
    assert!(!marker.exists());
}

#[cfg(unix)]
#[test]
fn a_folder_that_cannot_be_read_is_not_verified() {
    use std::os::unix::fs::PermissionsExt;
    let repo = project(&[("ok.py", ""), ("locked/a.py", "")]);
    let locked = repo.join("locked");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o0)).unwrap();
    let report = judge(library("sec-tls-01"), &repo);
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(
        notes(&report).contains("cannot read the folder"),
        "{}",
        notes(&report)
    );
}
