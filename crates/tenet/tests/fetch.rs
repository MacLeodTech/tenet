//! The tests of `tenet/test/fetch.test.mjs`.

mod common;

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(unix)]
use std::time::{Duration, Instant};
use tenet::design::fetch::{self, Options, Wanted};

fn git(cwd: &Path, args: &[&str]) -> String {
    let mut command = Command::new("git");
    command.args([
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
    ]);
    let out = command.args(args).current_dir(cwd).output().unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A folder outside any repository.
fn temp() -> PathBuf {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("tenet-fetch-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct Setup {
    work: PathBuf,
    first: String,
    options: Options,
}

impl Setup {
    fn new() -> Setup {
        let work = temp();
        git(&work, &["init", "-q", "-b", "main"]);
        let mut setup = Setup {
            work,
            first: String::new(),
            options: Options {
                project_dir: temp(),
                cache_dir: temp(),
                ..Options::default()
            },
        };
        setup.first = setup.commit("one");
        setup
    }

    fn commit(&self, text: &str) -> String {
        fs::write(self.work.join("standards.yaml"), text).unwrap();
        git(&self.work, &["add", "."]);
        git(&self.work, &["commit", "-qm", text]);
        git(&self.work, &["tag", "-f", "-a", "-m", "v", "v1"]);
        git(&self.work, &["rev-parse", "HEAD"])
    }

    fn url(&self) -> String {
        format!("file://{}", self.work.display())
    }

    fn wanted(&self, version: &str) -> Wanted {
        Wanted {
            source: self.url(),
            version: Some(version.into()),
        }
    }

    fn pins(&self) -> Vec<Value> {
        let text = fs::read_to_string(self.options.project_dir.join("tenet.lock")).unwrap();
        serde_json::from_str::<Value>(&text).unwrap()["standards"]
            .as_array()
            .unwrap()
            .clone()
    }

    fn fresh(&self) -> Options {
        Options {
            cache_dir: temp(),
            ..self.options.clone()
        }
    }
}

fn get(wanted: &Wanted, options: &Options) -> Result<fetch::Found, String> {
    fetch::resolve(wanted, options)
}

fn text(found: &fetch::Found) -> String {
    fs::read_to_string(found.dir.join("standards.yaml")).unwrap()
}

#[test]
fn the_first_fetch_locks_the_commit_and_later_runs_need_no_source() {
    let s = Setup::new();
    let got = get(&s.wanted("v1"), &s.options).unwrap();
    assert_eq!(got.commit.as_deref(), Some(s.first.as_str()));
    assert_eq!(text(&got), "one");
    let lock = fs::read_to_string(s.options.project_dir.join("tenet.lock")).unwrap();
    // Written as JSON writes it: a Windows path has backslashes.
    let url = Value::from(s.url()).to_string();
    let expected = format!(
        "{{\n  \"standards\": [\n    {{\n      \"source\": {url},\n      \"version\": \"v1\",\n      \"commit\": \"{}\"\n    }}\n  ]\n}}\n",
        s.first
    );
    assert_eq!(lock, expected);
    fs::rename(&s.work, s.work.with_extension("gone")).unwrap();
    assert_eq!(get(&s.wanted("v1"), &s.options).unwrap().dir, got.dir);
}

#[test]
fn a_moved_tag_is_an_error_until_the_update_is_asked_for() {
    let s = Setup::new();
    get(&s.wanted("v1"), &s.options).unwrap();
    let second = s.commit("two");
    assert_eq!(
        get(&s.wanted("v1"), &s.options).unwrap().commit.as_deref(),
        Some(s.first.as_str())
    );
    let fresh = s.fresh();
    let moved = get(&s.wanted("v1"), &fresh).unwrap_err();
    assert!(
        moved.contains("moved") && moved.contains("--update-standards"),
        "{moved}"
    );
    assert_eq!(s.pins()[0]["commit"], s.first.as_str());
    let updated = get(
        &s.wanted("v1"),
        &Options {
            update: true,
            ..fresh
        },
    )
    .unwrap();
    assert_eq!(text(&updated), "two");
    assert_eq!(s.pins()[0]["commit"], second.as_str());
}

#[test]
fn locked_writes_no_pin_and_offline_contacts_nothing() {
    let s = Setup::new();
    let locked = Options {
        locked: true,
        ..s.options.clone()
    };
    assert!(
        get(&s.wanted("v1"), &locked)
            .unwrap_err()
            .contains("has no pin")
    );
    let offline = Options {
        offline: true,
        ..s.options.clone()
    };
    assert!(
        get(&s.wanted("v1"), &offline)
            .unwrap_err()
            .contains("standards not fetched, run `tenet check` once")
    );
    assert!(!s.options.project_dir.join("tenet.lock").exists());
    get(&s.wanted("v1"), &s.options).unwrap();
    assert!(
        get(
            &s.wanted("v1"),
            &Options {
                locked: true,
                offline: true,
                ..s.options.clone()
            }
        )
        .is_ok()
    );
}

#[test]
fn what_cannot_be_fetched_is_an_error() {
    let s = Setup::new();
    let none = Wanted {
        source: format!("{}-none", s.url()),
        version: Some("v1".into()),
    };
    for wanted in [none, s.wanted("v9"), s.wanted("main")] {
        assert!(
            get(&wanted, &s.options)
                .unwrap_err()
                .contains("could not fetch")
        );
    }
    assert!(
        get(
            &Wanted {
                source: s.url(),
                version: None
            },
            &s.options
        )
        .unwrap_err()
        .contains("version")
    );
    for (source, version) in [
        ("--upload-pack=x", "v1"),
        (s.url().as_str(), "-x"),
        ("ext::sh -c id", "v1"),
    ] {
        let wanted = Wanted {
            source: source.into(),
            version: Some(version.into()),
        };
        assert!(get(&wanted, &s.options).is_err(), "{source} {version}");
    }
}

#[test]
fn a_plain_directory_is_used_as_it_is_with_a_warning() {
    let project = temp();
    fs::write(project.join("standards.yaml"), "x").unwrap();
    let options = Options {
        project_dir: project.clone(),
        cache_dir: temp(),
        ..Options::default()
    };
    let got = get(
        &Wanted {
            source: ".".into(),
            version: None,
        },
        &options,
    )
    .unwrap();
    assert_eq!((got.dir, got.commit), (project, None));
    assert!(got.warning.unwrap().contains("not pinned"));
}

#[test]
fn a_relative_path_to_a_repository_is_taken_from_the_project() {
    let s = Setup::new();
    let name = s.work.file_name().unwrap().to_string_lossy();
    let wanted = Wanted {
        source: format!("../{name}"),
        version: Some("v1".into()),
    };
    assert_eq!(
        get(&wanted, &s.options).unwrap().commit.as_deref(),
        Some(s.first.as_str())
    );
}

#[test]
fn a_directory_in_the_project_cannot_stand_in_for_a_remote_repository() {
    let project = temp();
    fs::create_dir_all(project.join("standards")).unwrap();
    fs::write(project.join("standards/standards.yaml"), "mine").unwrap();
    let options = Options {
        project_dir: project,
        cache_dir: temp(),
        ..Options::default()
    };
    let wanted = Wanted {
        source: "standards".into(),
        version: Some("v1".into()),
    };
    assert!(
        get(&wanted, &options)
            .unwrap_err()
            .contains("could not fetch")
    );
}

#[test]
fn a_changed_cache_entry_is_not_used() {
    for extra in ["standards.yaml", "extra.json"] {
        let s = Setup::new();
        let dir = get(&s.wanted("v1"), &s.options).unwrap().dir;
        fs::write(dir.join(extra), "weak").unwrap();
        let again = get(&s.wanted("v1"), &s.options).unwrap();
        assert_eq!(text(&again), "one");
        assert!(!again.dir.join("extra.json").exists());
    }
}

#[test]
fn a_cached_copy_of_another_release_cannot_be_chosen_by_editing_the_lock() {
    let s = Setup::new();
    get(&s.wanted("v1"), &s.options).unwrap();
    let second = s.commit("two");
    git(&s.work, &["tag", "-f", "-a", "-m", "v", "v2"]);
    git(&s.work, &["tag", "-f", "-a", "-m", "v", "v1", &s.first]);
    get(&s.wanted("v2"), &s.options).unwrap();
    let lock = s.options.project_dir.join("tenet.lock");
    fs::write(
        &lock,
        fs::read_to_string(&lock)
            .unwrap()
            .replace(&s.first, &second),
    )
    .unwrap();
    assert!(
        get(&s.wanted("v1"), &s.options)
            .unwrap_err()
            .contains("moved")
    );
}

#[test]
fn designs_sharing_a_folder_keep_their_own_pins() {
    let s = Setup::new();
    git(&s.work, &["tag", "-f", "-a", "-m", "v", "v0"]);
    get(&s.wanted("v1"), &s.options).unwrap();
    get(&s.wanted("v0"), &s.options).unwrap();
    let versions: Vec<Value> = s.pins().iter().map(|p| p["version"].clone()).collect();
    assert_eq!(versions, ["v0", "v1"]);
}

#[test]
fn an_unreadable_lock_file_is_an_error_not_an_empty_one() {
    let s = Setup::new();
    for content in ["{}", "nonsense", "{\"standards\": {}}"] {
        fs::write(s.options.project_dir.join("tenet.lock"), content).unwrap();
        assert!(
            get(&s.wanted("v1"), &s.options)
                .unwrap_err()
                .contains("tenet.lock"),
            "{content}"
        );
    }
}

#[cfg(unix)]
#[test]
fn a_git_that_never_answers_is_stopped() {
    let s = Setup::new();
    // A source that is a named pipe: Git waits on it for ever.
    let pipe = temp().join("pipe");
    assert!(
        Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .unwrap()
            .success()
    );
    let wanted = Wanted {
        source: pipe.display().to_string(),
        version: Some("v1".into()),
    };
    let options = Options {
        timeout: Duration::from_secs(2),
        ..s.options.clone()
    };
    let started = Instant::now();
    assert!(
        get(&wanted, &options)
            .unwrap_err()
            .contains("could not fetch")
    );
    assert!(started.elapsed() < Duration::from_secs(20));
}

#[test]
fn a_pin_that_is_not_text_is_not_replaced() {
    for commit in ["5", "[\"x\"]"] {
        let s = Setup::new();
        let lock = s.options.project_dir.join("tenet.lock");
        let text = format!(
            "{{\"standards\": [{{\"source\": {}, \"version\": \"v1\", \"commit\": {commit}}}]}}",
            Value::from(s.url())
        );
        fs::write(&lock, &text).unwrap();
        assert!(
            get(&s.wanted("v1"), &s.options)
                .unwrap_err()
                .contains("moved"),
            "{commit}"
        );
        assert_eq!(fs::read_to_string(&lock).unwrap(), text);
    }
}
