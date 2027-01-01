//! `tenet check` and `tenet compare` from the command line (`main` of `cli.mjs`).

use std::path::Path;

const DATABASE: &str = "title: t\nnodes:\n  db: {type: database, controls: [SEC-DATA-01]}\n";
const SERVICE: &str = "title: t\nnodes:\n  api: {type: service}\n";
const COMPOSE: &str = "services:\n  api:\n    image: nginx\n";

struct Ran {
    code: Option<i32>,
    out: String,
    err: String,
}

struct Project(tempfile::TempDir);

impl Project {
    fn new(files: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            let file = dir.path().join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        Project(dir)
    }

    fn at(&self, folder: &str, args: &[&str]) -> Ran {
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args(args)
            .current_dir(self.0.path().join(folder))
            .output()
            .unwrap();
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        Ran {
            code: out.status.code(),
            out: text(&out.stdout),
            err: text(&out.stderr),
        }
    }

    fn run(&self, args: &[&str]) -> Ran {
        self.at("", args)
    }

    fn has(&self, name: &str) -> bool {
        self.0.path().join(name).exists()
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.0.path().join(name)).unwrap()
    }
}

fn simple() -> Project {
    Project::new(&[("d.tenet.yaml", SERVICE), ("compose.yaml", COMPOSE)])
}

#[test]
fn usage() {
    let project = simple();
    for args in [
        &["compare", "d.tenet.yaml"][..],
        &["compare", "d.tenet.yaml", "--compose", "c", "--tfshow", "p"],
        &["compare", "d.tenet.yaml", "--compose="],
        &[
            "compare",
            "d.tenet.yaml",
            "--compose",
            "compose.yaml",
            "--tf-dir",
            ".",
        ],
        &["check", "d.tenet.yaml", "--tf-dir", "."],
        &["check", "d.tenet.yaml", "--environment", "prod"],
        &["check", "d.tenet.yaml", "--against", "x"],
        &["check", "d.tenet.yaml", "--views"],
        &[
            "compare",
            "d.tenet.yaml",
            "--compose",
            "compose.yaml",
            "--views",
        ],
        &["render", "d.tenet.yaml", "--kubernetes", "."],
        &["render", "d.tenet.yaml", "--strict"],
        &["check"],
    ] {
        let ran = project.run(args);
        assert_eq!(ran.code, Some(2), "{args:?}");
        assert!(ran.err.contains("usage:"), "{args:?}: {}", ran.err);
    }
    assert!(!project.has("d.svg") && !project.has("d.compare.svg"));
}

#[test]
fn paths_refused() {
    let project = simple();
    for (args, said) in [
        (
            &["check", "d.tenet.yaml", "--repo", "nowhere"][..],
            "--repo is not a directory: nowhere",
        ),
        (
            &["compare", "d.tenet.yaml", "--repo=", "--compose", "c"],
            "--repo is not a directory: ",
        ),
        (
            &["check", "d.tenet.yaml", "--kubernetes", "none"],
            "no such file or folder: none",
        ),
        (&["check", "gone.yaml"], "no such file: gone.yaml"),
    ] {
        let ran = project.run(args);
        assert_eq!((ran.code, ran.err.trim_end()), (Some(2), said.trim_end()));
    }
}

#[test]
fn check_writes_both_files() {
    let project = simple();
    let ran = project.run(&["check", "d.tenet.yaml"]);
    assert_eq!(ran.code, Some(0), "{}{}", ran.out, ran.err);
    assert!(project.has("d.svg") && project.has("d.architecture.json"));
    let project = Project::new(&[
        ("d.tenet.yaml", DATABASE),
        (
            "compose.yaml",
            "services:\n  db:\n    image: postgres\n    ports: [\"5432:5432\"]\n",
        ),
    ]);
    let ran = project.run(&["check", "d.tenet.yaml"]);
    assert_eq!(ran.code, Some(1), "{}{}", ran.out, ran.err);
    assert!(ran.out.contains("publishes 5432:5432"), "{}", ran.out);
}

#[test]
fn compare_writes_only_its_picture() {
    let project = simple();
    let ran = project.run(&["compare", "d.tenet.yaml", "--compose", "compose.yaml"]);
    assert_eq!(ran.code, Some(0), "{}{}", ran.out, ran.err);
    assert!(project.has("d.compare.svg"));
    assert!(!project.has("d.svg") && !project.has("d.architecture.json"));
}

#[test]
fn compose_is_from_the_repository_and_tfshow_from_here() {
    let project = Project::new(&[
        ("design/d.tenet.yaml", DATABASE),
        (
            "repo/deploy.yaml",
            "services:\n  db:\n    image: postgres\n",
        ),
        ("here/plan.json", "{"),
    ]);
    let args = [
        "check",
        "../design/d.tenet.yaml",
        "--repo",
        "../repo",
        "--compose",
        "deploy.yaml",
        "--tfshow",
        "plan.json",
    ];
    let ran = project.at("here", &args);
    assert!(
        ran.out.contains("plan.json: not the output of"),
        "{}{}",
        ran.out,
        ran.err
    );
    let args = [
        "compare",
        "../design/d.tenet.yaml",
        "--repo",
        "../repo",
        "--compose",
        "deploy.yaml",
    ];
    let ran = project.at("here", &args);
    assert_eq!(ran.code, Some(0), "{}{}", ran.out, ran.err);
    assert!(project.has("design/d.compare.svg"));
}

#[test]
fn strict() {
    // Nothing published, and no plan to show that the data is encrypted.
    let project = Project::new(&[
        ("d.tenet.yaml", DATABASE),
        ("compose.yaml", "services:\n  db:\n    image: postgres\n"),
    ]);
    assert_eq!(project.run(&["check", "d.tenet.yaml"]).code, Some(0));
    let ran = project.run(&["check", "d.tenet.yaml", "--strict"]);
    assert_eq!(ran.code, Some(1), "{}{}", ran.out, ran.err);
    assert!(ran.err.trim().ends_with(" not verified"), "{}", ran.err);

    // A Compose file is not asked for what only a plan can show, so a plan is compared.
    let resource = r#"{"address": "null_resource.a", "mode": "managed", "type": "null_resource", "name": "a", "values": {}}"#;
    let plan = format!(
        r#"{{"format_version": "1.2", "planned_values": {{"root_module": {{"resources": [{resource}]}}}}, "configuration": {{"root_module": {{}}}}, "resource_changes": []}}"#
    );
    let project = Project::new(&[("d.tenet.yaml", DATABASE), ("plan.json", &plan)]);
    let args = ["compare", "d.tenet.yaml", "--tfshow", "plan.json"];
    assert!(!project.run(&args).err.contains("--strict"));
    let ran = project.run(&[&args[..], &["--strict"]].concat());
    assert_eq!(ran.code, Some(1), "{}{}", ran.out, ran.err);
    assert_eq!(ran.err.trim(), "--strict: 1 not verified");
}

#[test]
fn a_failed_compare_banners_its_own_picture() {
    let project = simple();
    let args = ["compare", "d.tenet.yaml", "--compose", "compose.yaml"];
    project.run(&args);
    project.run(&["render", "d.tenet.yaml"]);
    let (old, svg) = (project.read("d.compare.svg"), project.read("d.svg"));
    std::fs::write(project.0.path().join("compose.yaml"), "services: {}\n").unwrap();
    let ran = project.run(&args);
    assert_eq!(ran.code, Some(2), "{}{}", ran.out, ran.err);
    assert!(ran.err.starts_with("d.tenet.yaml: "), "{}", ran.err);
    let banner = project.read("d.compare.svg");
    assert!(banner != old && banner.contains("not a Compose file with services"));
    assert_eq!(project.read("d.svg"), svg);

    std::fs::write(project.0.path().join("d.tenet.yaml"), "nodes: [1\n").unwrap();
    let ran = project.run(&args);
    assert_eq!(ran.code, Some(1), "{}{}", ran.out, ran.err);
    assert!(ran.out.starts_with("d.tenet.yaml:"), "{}", ran.out);
}

#[test]
fn options_before_the_command() {
    let project = simple();
    let ran = project.run(&["--format", "json", "check", "d.tenet.yaml"]);
    assert_eq!(ran.code, Some(0), "{}", ran.err);
    assert!(ran.out.starts_with('['), "{}", ran.out);
    let args = [
        "--repo",
        ".",
        "compare",
        "--compose",
        "compose.yaml",
        "d.tenet.yaml",
    ];
    assert_eq!(project.run(&args).code, Some(0));
    assert!(Path::new(&project.0.path().join("d.compare.svg")).exists());
}
