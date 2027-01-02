//! `tenet render` (the `render` of `cli.mjs`).

use std::path::{Path, PathBuf};
use std::process::Command;

mod common;

struct Run {
    code: i32,
    out: String,
    err: String,
}

fn tenet(args: &[&str]) -> Run {
    let done = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(args)
        .output()
        .unwrap();
    Run {
        code: done.status.code().unwrap(),
        out: String::from_utf8(done.stdout).unwrap(),
        err: String::from_utf8(done.stderr).unwrap(),
    }
}

const GOOD: &str = "title: Orders\nnodes:\n  a: {type: service}\n  b: {type: database}\nconnects:\n  - a -> b: HTTPS\n";

fn project(text: &str) -> (PathBuf, PathBuf) {
    let folder = common::scratch();
    let file = folder.join("orders.tenet.yaml");
    std::fs::write(&file, text).unwrap();
    (folder, file)
}

fn render(file: &Path, more: &[&str]) -> Run {
    let mut args = vec!["render", file.to_str().unwrap()];
    args.extend(more);
    tenet(&args)
}

fn read(path: PathBuf) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[test]
fn render_writes_both_files() {
    let (folder, file) = project(GOOD);
    let run = render(&file, &[]);
    assert_eq!(
        (run.code, run.out.as_str()),
        (0, "No problems found\n"),
        "{}",
        run.err
    );
    assert!(read(folder.join("orders.svg")).contains("All design checks pass"));
    let arch = read(folder.join("orders.architecture.json"));
    assert!(
        arch.ends_with("}\n") && arch.contains("https://example.invalid/orders.architecture.json")
    );
}

#[test]
fn render_exit_codes() {
    let (folder, file) =
        project("nodes:\n  a: {type: service, controls: [{SEC-LOG-01: {retention-days: 1}}]}\n");
    let run = render(&file, &[]);
    assert_eq!(run.code, 1, "{}", run.err);
    assert!(run.out.contains("SEC-LOG-01"));
    assert!(read(folder.join("orders.svg")).contains(r#"class="tenet-fail" data-for="a""#));
    assert_eq!(
        render(&file, &["--format", "json"]).out.chars().next(),
        Some('[')
    );
    assert!(
        render(&file, &["--format=markdown"])
            .out
            .starts_with("| Severity |")
    );

    assert_eq!(render(&folder.join("no.yaml"), &[]).code, 2);
    for args in [
        &["--bogus"][..],
        &["--format", "xml"],
        &["--strict"],
        &["--kubernetes", "k"],
        &["extra"],
    ] {
        let run = render(&file, args);
        assert_eq!(run.code, 2, "{args:?}");
        assert!(run.err.contains("usage:"), "{args:?}: {}", run.err);
    }
    let run = tenet(&["render", "Cargo.toml"]);
    assert_eq!(
        (run.code, run.err.as_str()),
        (2, "the input must be a .yaml or .yml file\n")
    );
    // A check that cannot run.
    std::fs::write(&file, format!("pattern: ./missing.json\n{GOOD}")).unwrap();
    let run = render(&file, &[]);
    assert_eq!(run.code, 2, "{}", run.out);
    assert!(run.out.contains("validate did not run"));
    assert!(!read(folder.join("orders.svg")).contains("All design checks pass"));
}

#[test]
fn a_broken_design_banners_the_old_picture() {
    let (folder, file) = project(GOOD);
    assert_eq!(render(&file, &[]).code, 0);
    std::fs::write(&file, "nodes:\n  a: {type: service, controls: [NOPE]}\n").unwrap();
    let run = render(&file, &[]);
    assert_eq!(run.code, 1, "{}", run.err);
    assert!(
        run.out
            .starts_with("orders.tenet.yaml:2: unknown control 'NOPE'"),
        "{}",
        run.out
    );
    let svg = read(folder.join("orders.svg"));
    assert!(svg.contains("tenet-banner") && svg.contains("data-node-id=\"b\""));
    assert!(!svg.contains("All design checks pass"));
    // Something other than the design is what stops it.
    std::fs::write(&file, GOOD).unwrap();
    let run = render(&file, &["--library", "no-such-folder"]);
    assert_eq!(run.code, 2, "{}", run.out);
    assert!(run.err.starts_with("orders.tenet.yaml: "), "{}", run.err);
    assert!(read(folder.join("orders.svg")).contains("tenet-banner"));
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let path = entry.unwrap().path();
        let target = to.join(path.file_name().unwrap());
        if path.is_dir() {
            copy(&path, &target);
        } else {
            std::fs::copy(&path, target).unwrap();
        }
    }
}

#[test]
fn a_zoned_design_gets_its_grids_and_keeps_another_persons() {
    let (folder, file) = project("");
    let example = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/landing-zones");
    copy(&example, &folder);
    std::fs::rename(folder.join("design.tenet.yaml"), &file).unwrap();
    std::fs::write(folder.join("orders.zones.svg"), "old").unwrap();
    let run = render(&file, &[]);
    assert_eq!(run.code, 2, "{}{}", run.out, run.err);
    assert!(
        run.err
            .contains("orders.zones.svg was not written by tenet, so it was left alone; rename it"),
        "{}",
        run.err
    );
    assert_eq!(read(folder.join("orders.zones.svg")), "old");
    assert!(read(folder.join("orders.zones-shop.svg")).starts_with("<svg"));
    assert!(folder.join("orders.crossings.md").exists());
    assert!(read(folder.join("orders.svg")).starts_with("<svg"));
    assert!(folder.join("orders.architecture.json").exists());
}

#[test]
fn the_context_view_and_journeys_are_written() {
    let text = format!(
        "context: {{}}\nflow-style: [context, steps]\n{GOOD}flows:\n  f:\n    steps:\n      - a -> b: Sends the order\n"
    );
    let (folder, file) = project(&text);
    let run = render(&file, &[]);
    assert_eq!(run.code, 0, "{}{}", run.out, run.err);
    for name in [
        "orders.context.svg",
        "orders.flow.f.svg",
        "orders.flow-steps.f.svg",
        "orders.flows.md",
    ] {
        assert!(folder.join(name).exists(), "{name}");
    }
}

#[test]
fn a_design_without_groups_says_so() {
    let (folder, file) = project(GOOD);
    let run = render(&file, &["--views"]);
    assert_eq!(
        (run.code, run.err.as_str()),
        (
            0,
            "--views: the design has no groups (no \"contains\"), so there are no views\n"
        )
    );
    assert!(!folder.join("orders.overview.svg").exists());
}

#[test]
fn a_picture_that_cannot_be_written_is_exit_2() {
    let (folder, file) = project(GOOD);
    std::fs::create_dir(folder.join("orders.svg")).unwrap();
    let run = render(&file, &[]);
    assert_eq!(run.code, 2, "{}", run.out);
    assert!(
        run.err.starts_with("orders.tenet.yaml: cannot write "),
        "{}",
        run.err
    );
}

#[cfg(unix)]
#[test]
fn a_read_only_folder_is_one_line_and_exit_2() {
    use std::os::unix::fs::PermissionsExt;
    let (folder, file) = project(GOOD);
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
    // The administrator writes there all the same.
    let refused = std::fs::write(folder.join("probe"), "").is_err();
    let run = render(&file, &[]);
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
    if refused {
        assert_eq!(run.code, 2, "{}", run.out);
        assert_eq!(run.err.lines().count(), 1, "{}", run.err);
        assert!(!folder.join("orders.svg").exists());
    }
}

#[test]
fn offline_does_not_excuse_a_reference_that_is_not_loaded() {
    let (_, file) = project(
        "nodes:\n  a: {type: service, details: {detailed-architecture: \"https://example.invalid/d.json\"}}\n",
    );
    for more in [&[][..], &["--offline"][..]] {
        let run = render(&file, more);
        assert_eq!(run.code, 1, "{more:?}: {}", run.out);
        assert!(run.out.contains("ERROR"), "{more:?}: {}", run.out);
        assert!(!run.out.contains("editor"), "{more:?}: {}", run.out);
    }
}

#[test]
fn a_schema_named_by_a_relative_path_is_not_loaded() {
    let (folder, file) = project("$schema: ./loose.json\nnodes:\n  a: {type: service}\n");
    std::fs::write(
        folder.join("loose.json"),
        r#"{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://example.invalid/loose.json","type":"object"}"#,
    )
    .unwrap();
    let run = render(&file, &[]);
    assert_eq!(run.code, 2, "{}", run.out);
    assert!(run.out.contains("validate did not run"), "{}", run.out);
    assert!(!read(folder.join("orders.svg")).contains("All design checks pass"));
}

#[cfg(unix)]
#[test]
fn a_picture_cut_short_is_not_left_behind() {
    let (folder, file) = project(GOOD);
    // A file may grow to 1 KiB: the architecture fits, the picture does not.
    let done = Command::new("sh")
        .args(["-c", r#"trap "" XFSZ; ulimit -f 2; exec "$0" render "$1""#])
        .arg(env!("CARGO_BIN_EXE_tenet"))
        .arg(&file)
        .output()
        .unwrap();
    assert_eq!(done.status.code(), Some(2), "{done:?}");
    if let Ok(left) = std::fs::read_to_string(folder.join("orders.svg")) {
        assert!(
            left.trim_end().ends_with("</svg>"),
            "half a picture: {} bytes",
            left.len()
        );
    }
}

#[test]
fn options_may_come_before_the_command() {
    let (folder, file) = project(GOOD);
    let file = file.to_str().unwrap();
    for args in [
        &["--format", "json", "render", file][..],
        &["--locked", "render", file],
        &["--format=json", "--", "render", file],
        &["render", "--", file],
    ] {
        let run = tenet(args);
        assert_eq!(run.code, 0, "{args:?}: {}", run.err);
    }
    assert!(folder.join("orders.svg").exists());
    assert_eq!(tenet(&["--format", "json", "render", file]).out, "[]\n");
    // A value is not the command, and an unknown option is still refused.
    for args in [
        &["--library", "render", file][..],
        &["--bogus", "render", file],
        &["--format", "render", file],
        &["--locked", "validate", file],
    ] {
        assert_eq!(tenet(args).code, 2, "{args:?}");
    }
}
