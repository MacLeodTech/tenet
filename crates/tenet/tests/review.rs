//! The lists and pictures written beside a design, against what today's tool writes
//! (`tests/compare/record_review.mjs`).

use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;
use tenet::review::{self, Checked};

/// The kinds this build writes, by the end of the file's name.
const PORTED: [&str; 3] = [".crossings.md", ".flows.md", ".svg"];
/// Of the pictures, those written so far: the grid, the context view and journeys.
const PICTURES: [&str; 4] = [".zones", ".context", ".flow", ".overview"];

#[test]
fn recorded_files_are_the_same() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("data/review.json")).unwrap();
    let mut wrong = Vec::new();
    for case in &cases {
        let temp = tempfile::tempdir().unwrap();
        let blocks: Vec<(String, String)> = case["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| {
                let text = |i: usize| pair[i].as_str().unwrap().to_string();
                (text(0), text(1))
            })
            .collect();
        let checked = Checked {
            arch: &case["arch"],
            findings: case["findings"].as_array().unwrap(),
            ran: case["ran"].as_bool().unwrap(),
            repo_checks: case["repoChecks"].as_bool().unwrap(),
            blocks: &blocks,
        };
        let design = temp.path().join("design.tenet.yaml");
        review::write_review(&design, &checked).unwrap();
        if let Some(views) = case.get("views") {
            let said = review::write_views(&design, &checked)
                .map_or_else(Some, |drawn| drawn.left_alone)
                .map(|why| format!("design.tenet.yaml: views: {why}"));
            if said.as_deref() != views["error"].as_str() {
                wrong.push(format!(
                    "{}: {said:?}, today {}",
                    case["name"], views["error"]
                ));
            }
        }
        let ours = |name: &str| {
            PORTED.iter().any(|end| name.ends_with(end))
                && (!name.ends_with(".svg")
                    || PICTURES.iter().any(|kind| name.contains(kind))
                    || name.contains(".view-"))
        };
        let expected: Vec<(&String, &str)> = case["files"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(name, _)| ours(name))
            .map(|(name, text)| (name, text.as_str().unwrap()))
            .collect();
        let mut written: Vec<String> = std::fs::read_dir(temp.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        written.sort();
        let names: Vec<&String> = expected.iter().map(|(name, _)| *name).collect();
        if written.iter().collect::<Vec<_>>() != names {
            wrong.push(format!("{}: {written:?}, today {names:?}", case["name"]));
            continue;
        }
        for (name, text) in expected {
            let ours = std::fs::read_to_string(temp.path().join(name)).unwrap();
            // Today draws a journey with no steps with no height, which nothing can show. Ours has one.
            if text.contains(r#"height="NaN""#) {
                assert!(!ours.contains("NaN"), "{name}");
                continue;
            }
            // A group's view is placed by the layout engine, which puts boxes elsewhere: what it shows is compared.
            if name.contains(".view-") {
                let (ours, today) = (shown(&ours), shown(text));
                if ours != today {
                    wrong.push(format!(
                        "{}: {name}\n  rust:  {ours:?}\n  today: {today:?}",
                        case["name"]
                    ));
                }
                continue;
            }
            if ours != text {
                let line = ours
                    .lines()
                    .zip(text.lines())
                    .find(|(a, b)| a != b)
                    .map(|(a, b)| format!("rust:  {a}\n  today: {b}"))
                    .unwrap_or_else(|| format!("{} bytes, today {}", ours.len(), text.len()));
                wrong.push(format!("{}: {name}\n  {line}", case["name"]));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// What a picture shows, wherever it puts it: its words, what it outlines, and how many lines it has.
fn shown(svg: &str) -> (Vec<String>, usize, usize) {
    let mut words: Vec<String> = svg
        .split("<text ")
        .skip(1)
        .filter_map(|rest| Some(rest.split_once('>')?.1.split_once("</text>")?.0.to_string()))
        .collect();
    words.sort();
    let outlined = svg.matches(r#"class="tenet-fail""#).count();
    (words, outlined, svg.matches("<polyline").count())
}

const ZONED: &str = "environments: {prod: {}}
zones: {dmz: {}, app: {}}
nodes:
  web: {type: service, environment: prod, zone: dmz}
  api: {type: service, environment: prod, zone: app}
connects: [web -> api: HTTPS]
";

fn tenet(folder: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(args)
        .current_dir(folder)
        .output()
        .unwrap()
}

fn project(design: &str) -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join("design.tenet.yaml"), design).unwrap();
    temp
}

fn list(folder: &Path) -> String {
    std::fs::read_to_string(folder.join("design.crossings.md")).unwrap()
}

#[test]
fn another_persons_list_is_left_alone() {
    for command in ["render", "check"] {
        let temp = project(ZONED);
        std::fs::write(temp.path().join("design.crossings.md"), "mine\n").unwrap();
        let out = tenet(temp.path(), &[command, "design.tenet.yaml"]);
        assert_eq!(out.status.code(), Some(2), "{command}");
        let said = String::from_utf8_lossy(&out.stderr);
        assert!(
            said.contains(
                "design.crossings.md was not written by tenet, so it was left alone; rename it"
            ),
            "{said}"
        );
        assert_eq!(list(temp.path()), "mine\n");
    }
}

#[cfg(unix)]
#[test]
fn a_link_is_replaced_not_followed() {
    let temp = project(ZONED);
    let elsewhere = temp.path().join("elsewhere");
    std::fs::write(&elsewhere, "keep\n").unwrap();
    std::os::unix::fs::symlink(&elsewhere, temp.path().join("design.crossings.md")).unwrap();
    tenet(temp.path(), &["render", "design.tenet.yaml"]);
    assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), "keep\n");
    assert!(list(temp.path()).starts_with("<!--tenet-crossings design-->\n"));
}

#[test]
fn a_design_without_zones_removes_our_list_only() {
    let temp = project("nodes:\n  a: {type: service}\n");
    let file = temp.path().join("design.crossings.md");
    std::fs::write(&file, "<!--tenet-crossings design-->\nold\n").unwrap();
    tenet(temp.path(), &["render", "design.tenet.yaml"]);
    assert!(!file.exists());
    std::fs::write(&file, "mine\n").unwrap();
    tenet(temp.path(), &["render", "design.tenet.yaml"]);
    assert_eq!(list(temp.path()), "mine\n");
}

#[test]
fn a_failed_run_marks_the_list_out_of_date() {
    for args in [
        &["render", "design.tenet.yaml"][..],
        &["check", "design.tenet.yaml"],
        &["compare", "design.tenet.yaml", "--compose", "compose.yaml"],
    ] {
        let temp = project(ZONED);
        tenet(temp.path(), &["render", "design.tenet.yaml"]);
        std::fs::write(temp.path().join("design.tenet.yaml"), "nodes: [\n").unwrap();
        tenet(temp.path(), args);
        let text = list(temp.path());
        assert!(
            text.starts_with(
                "<!--tenet-crossings design-->\n# Out of date\n\nThe design could not be checked: design.tenet.yaml"
            ),
            "{args:?}: {text}"
        );
    }
}

#[test]
fn another_persons_picture_is_left_alone_and_a_failed_run_marks_ours() {
    let temp = project(ZONED);
    let picture = temp.path().join("design.zones.svg");
    std::fs::write(&picture, "<svg>mine</svg>\n").unwrap();
    let out = tenet(temp.path(), &["render", "design.tenet.yaml"]);
    assert_eq!(out.status.code(), Some(2));
    assert_eq!(
        std::fs::read_to_string(&picture).unwrap(),
        "<svg>mine</svg>\n"
    );
    // The list is written even so.
    assert!(list(temp.path()).starts_with("<!--tenet-crossings design-->"));

    std::fs::remove_file(&picture).unwrap();
    tenet(temp.path(), &["render", "design.tenet.yaml"]);
    // Another design's picture in the same folder is its own.
    let other = temp.path().join("design.zones-other.svg");
    std::fs::write(&other, "<svg>other</svg>\n").unwrap();
    std::fs::write(temp.path().join("design.tenet.yaml"), "nodes: [\n").unwrap();
    tenet(temp.path(), &["render", "design.tenet.yaml"]);
    let text = std::fs::read_to_string(&picture).unwrap();
    assert!(text.contains("tenet-banner"), "{text}");
    assert!(
        text.ends_with("<!--tenet-grid design -->\n</svg>\n"),
        "{text}"
    );
    assert_eq!(
        std::fs::read_to_string(&other).unwrap(),
        "<svg>other</svg>\n"
    );
}

const GROUPS: &str = "nodes:
  one: {type: system, contains: [a]}
  two: {type: system, contains: [b]}
  a: {type: service}
  b: {type: service}
connects: [a -> b: HTTPS]
";

#[test]
fn views_follow_the_groups_and_a_failed_run_marks_them() {
    let temp = project(GROUPS);
    let at = |name: &str| temp.path().join(name);
    let render = || tenet(temp.path(), &["render", "--views", "design.tenet.yaml"]);
    assert_eq!(render().status.code(), Some(0));
    assert!(at("design.view-one.svg").exists() && at("design.view-two.svg").exists());

    // A group that went takes its view with it.
    let one = GROUPS.replace("  two: {type: system, contains: [b]}\n", "");
    std::fs::write(at("design.tenet.yaml"), &one).unwrap();
    assert_eq!(render().status.code(), Some(0));
    assert!(at("design.view-one.svg").exists() && !at("design.view-two.svg").exists());

    std::fs::write(at("design.tenet.yaml"), "nodes: [").unwrap();
    assert_eq!(render().status.code(), Some(1));
    for name in ["design.overview.svg", "design.view-one.svg"] {
        let svg = std::fs::read_to_string(at(name)).unwrap();
        assert!(svg.contains("tenet-banner"), "{name}");
        assert!(svg.ends_with("-->\n</svg>\n"), "{name}");
    }
}

#[test]
fn another_persons_view_is_left_alone_and_the_others_are_written() {
    let temp = project(GROUPS);
    let at = |name: &str| temp.path().join(name);
    std::fs::write(at("design.view-one.svg"), "<svg>mine</svg>\n").unwrap();
    let out = tenet(temp.path(), &["render", "--views", "design.tenet.yaml"]);
    assert_eq!(out.status.code(), Some(2));
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(
        said.contains("design.tenet.yaml: views: design.view-one.svg was not written by tenet"),
        "{said}"
    );
    assert_eq!(
        std::fs::read_to_string(at("design.view-one.svg")).unwrap(),
        "<svg>mine</svg>\n"
    );
    // One file in the way says nothing against the views that were just drawn.
    for name in ["design.overview.svg", "design.view-two.svg"] {
        let svg = std::fs::read_to_string(at(name)).unwrap();
        assert!(!svg.contains("tenet-banner"), "{name}");
    }
}

#[test]
fn a_hyphen_in_the_designs_name_keeps_the_journey_list_ours() {
    let design = "nodes:
  a: {type: service}
  b: {type: service}
connects: [a -> b: HTTPS]
flow-style: [steps]
flows: {order: {steps: [a -> b: x]}}
";
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("my-app.tenet.yaml");
    let at = temp.path().join("my-app.flows.md");
    std::fs::write(&file, design).unwrap();
    // As today's tool writes it.
    std::fs::write(&at, "<!-- tenet-flows my-app -->\nold\n").unwrap();
    let out = tenet(temp.path(), &["render", "my-app.tenet.yaml"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = std::fs::read_to_string(&at).unwrap();
    assert!(text.starts_with("<!-- tenet-flows my-app -->\n"), "{text}");
}

#[test]
fn a_list_in_the_way_does_not_hold_back_the_views() {
    let temp = project(ZONED_GROUPS);
    let at = |name: &str| temp.path().join(name);
    std::fs::write(at("design.crossings.md"), "mine\n").unwrap();
    let out = tenet(temp.path(), &["render", "--views", "design.tenet.yaml"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(at("design.view-one.svg").exists());
}

#[cfg(unix)]
#[test]
fn a_file_that_cannot_be_read_is_not_ours_and_holds_nothing_back() {
    use std::os::unix::fs::PermissionsExt;
    let temp = project(ZONED);
    let closed = temp.path().join("design.zones-old.svg");
    std::fs::write(&closed, "x\n").unwrap();
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
    let out = tenet(temp.path(), &["render", "design.tenet.yaml"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(temp.path().join("design.zones.svg").exists());
}

#[test]
fn a_picture_that_cannot_be_written_does_not_stop_the_marking() {
    let temp = project(ZONED);
    tenet(temp.path(), &["render", "design.tenet.yaml"]);
    let picture = temp.path().join("design.svg");
    std::fs::remove_file(&picture).unwrap();
    std::fs::create_dir(&picture).unwrap();
    std::fs::write(temp.path().join("design.tenet.yaml"), "nodes: [\n").unwrap();
    let out = tenet(temp.path(), &["render", "design.tenet.yaml"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(list(temp.path()).contains("# Out of date"));
}

const ZONED_GROUPS: &str = "environments: {prod: {}}
zones: {dmz: {}, app: {}}
nodes:
  one: {type: system, contains: [web]}
  web: {type: service, environment: prod, zone: dmz}
  api: {type: service, environment: prod, zone: app}
connects: [web -> api: HTTPS]
";
