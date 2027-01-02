//! The commands that take a design and draw it: `render`, `watch`, `check` and `compare`, as `main` of `cli.mjs`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde_json::Value;

use crate::args::Args;
use crate::check::{self, Against, Deployed, Deployment, Repo};
use crate::cli::{USAGE, usage};
use crate::design::{self, load, resolve, truthy};
use crate::{draw, report, review, watch, write};

/// Every option the design commands of today's tool know: one that does not apply is taken and ignored, and the
/// ones that would read as a check that was made are refused.
const VALUED: [&str; 15] = [
    "--library",
    "--format",
    "--design",
    "--repo",
    "--compose",
    "--tfshow",
    "--kubernetes",
    "--arm",
    "--cloudformation",
    "--against",
    "--add",
    "--out",
    "--tf-dir",
    "--environment",
    "--manifests",
];
const FLAGS: [&str; 9] = [
    "--update-standards",
    "--update-approval",
    "--locked",
    "--offline",
    "--strict",
    "--check",
    "--stdio",
    "--views",
    "--preview",
];

/// Whether the word after this option is its value.
pub(crate) fn takes_value(option: &str) -> bool {
    VALUED.contains(&option)
}

#[derive(Clone, Copy, PartialEq)]
enum Command {
    Render,
    Watch,
    Check,
    Compare,
}

/// What a command was asked for.
struct Asked {
    args: Args,
    file: PathBuf,
    options: load::Options,
    style: report::Style,
}

impl Asked {
    /// An option's value; one written as nothing is not given.
    fn value(&self, name: &str) -> Option<&str> {
        self.args.get(name).filter(|value| !value.is_empty())
    }

    fn repo(&self) -> &str {
        self.args.get("--repo").unwrap_or(".")
    }
}

/// A path as the command line means it: from the folder the command runs in.
fn here(path: &str) -> PathBuf {
    resolve(Path::new("."), path)
}

/// The design named and the options, or the exit code after saying why not.
fn asked(command: Command, args: &[String]) -> Result<Asked, u8> {
    let (args, files) = Args::split(args, &VALUED, &FLAGS).map_err(|why| {
        eprintln!("{why}\n\n{USAGE}");
        2
    })?;
    if let Some(folder) = args
        .get("--tf-dir")
        .filter(|f| !f.is_empty() && !Path::new(f).is_dir())
    {
        eprintln!("--tf-dir is not a directory: {folder}");
        return Err(2);
    }
    let style = match args.get("--format").unwrap_or("text") {
        "text" => Some(report::Style::Text),
        "json" => Some(report::Style::Json),
        "markdown" => Some(report::Style::Markdown),
        _ => None,
    };
    let (Some(style), [file]) = (style, files.as_slice()) else {
        return Err(usage());
    };
    let given = |name: &str| args.get(name).is_some_and(|value| !value.is_empty());
    let deployments = ["--compose", "--tfshow", "--kubernetes"]
        .into_iter()
        .filter(|name| given(name))
        .count();
    let drawing = matches!(command, Command::Render | Command::Watch);
    let comparing = command == Command::Compare;
    let wrong = ["--against", "--check", "--update-approval"]
        .iter()
        .any(|name| args.has(name))
        || drawing && (args.has("--kubernetes") || args.has("--strict"))
        || comparing && deployments != 1
        || given("--tf-dir") && !(comparing && given("--tfshow"))
        || args.has("--environment") && !comparing
        || args.has("--locked") && args.has("--update-standards")
        || command == Command::Watch && args.has("--update-standards");
    if wrong {
        return Err(usage());
    }
    if !file.to_ascii_lowercase().ends_with(".yaml") && !file.to_ascii_lowercase().ends_with(".yml")
    {
        eprintln!("the input must be a .yaml or .yml file");
        return Err(2);
    }
    if !Path::new(file).exists() {
        eprintln!("no such file: {file}");
        return Err(2);
    }
    let repo = args.get("--repo").unwrap_or(".");
    if command == Command::Check
        && let Some(path) = args.get("--kubernetes").filter(|p| !p.is_empty())
        && !resolve(Path::new(repo), path).exists()
    {
        eprintln!("no such file or folder: {path}");
        return Err(2);
    }
    if !drawing && !Path::new(repo).is_dir() {
        eprintln!("--repo is not a directory: {repo}");
        return Err(2);
    }
    if let Some(named) = args.get("--design").filter(|d| !Path::new(d).exists()) {
        eprintln!("no such file: {named}");
        return Err(2);
    }
    // `check` and `compare` take no `--views` in today's tool either.
    if args.has("--views") && !drawing {
        return Err(usage());
    }
    let options = load::Options {
        library: args.all("--library").iter().map(PathBuf::from).collect(),
        update: args.has("--update-standards"),
        locked: args.has("--locked"),
        offline: args.has("--offline"),
    };
    Ok(Asked {
        file: file.into(),
        options,
        style,
        args,
    })
}

/// A reader that stops early, as `head` does, loses the rest and nothing else.
fn say(text: &str) {
    let _ = writeln!(std::io::stdout(), "{text}");
}

/// Check and draw one design, write what the command writes, and give the exit code.
fn run(asked: &Asked, command: Command, against: &Against) -> u8 {
    let comparing = command == Command::Compare;
    let suffix = if comparing { ".compare.svg" } else { ".svg" };
    let svg = write::beside(&asked.file, suffix);
    let mut unwritten = false;
    let mut save = |file: &Path, data: &str| {
        write::named(file, data.as_bytes()).map_err(|why| {
            unwritten = true;
            load::Failed::Other(why)
        })
    };
    let done =
        check::run(&asked.file, &asked.options, against, &mut |_, _| Ok(())).and_then(|outcome| {
            if !comparing {
                let arch = format!("{}\n", design::js::pretty(&outcome.arch));
                save(&write::beside(&asked.file, ".architecture.json"), &arch)?;
            }
            save(&svg, &outcome.svg)?;
            Ok(outcome)
        });
    let outcome = match done {
        Ok(outcome) => outcome,
        Err(failed) => {
            // Whatever went wrong, an earlier picture must not be left looking like the result of this run.
            let design = matches!(failed, load::Failed::Design(_));
            let (message, line) = failed.parts();
            let at = line.map_or_else(String::new, |line| format!(":{line}"));
            let name = asked.file.file_name().unwrap_or_default().to_string_lossy();
            let message = format!("{name}{at}: {}", report::lines(&message));
            if design {
                say(&message);
            } else {
                eprintln!("{message}");
            }
            let banner =
                draw::with_banner(write::last(&svg).as_deref(), std::slice::from_ref(&message));
            // The lists and pictures are marked even where the main picture cannot be.
            let drawn = write::named(&svg, banner.as_bytes());
            let viewed = match asked.args.has("--views") {
                true => review::stale_views(&asked.file, &message),
                false => Ok(()),
            };
            let marked = drawn.and(viewed).and(review::stale(&asked.file, &message));
            return match marked {
                Ok(()) if design => 1,
                Ok(()) => 2,
                Err(why) => {
                    // Already said, when it was writing that failed.
                    if !unwritten {
                        eprintln!("{}", report::lines(&why));
                    }
                    2
                }
            };
        }
    };
    if !outcome.findings.is_empty() || outcome.ran {
        say(&report::format(&outcome.findings, asked.style));
    }
    for line in &outcome.not_yet {
        eprintln!("{line}");
    }
    // A list in the way must not leave the views of an earlier run looking current.
    let listed = match comparing {
        true => Ok(()),
        false => review::write_review(&asked.file, &outcome.checked()),
    };
    if let Err(why) = &listed {
        eprintln!("{}", report::lines(why));
    }
    // After the findings: a view that cannot be made must not hide them.
    if asked.args.has("--views") {
        match views(&asked.file, &outcome) {
            Ok(0) => eprintln!(
                r#"--views: the design has no groups (no "contains"), so there are no views"#
            ),
            Ok(_) => {}
            Err(why) => {
                eprintln!("{why}");
                return 2;
            }
        }
    }
    if !outcome.ran || listed.is_err() {
        return 2;
    }
    let unverified = match asked.args.has("--strict") {
        true => {
            let all = outcome.findings.iter();
            all.filter(|f| truthy(&f["unverified"])).count()
        }
        false => 0,
    };
    if unverified > 0 {
        eprintln!("--strict: {unverified} not verified");
    }
    if !outcome.not_yet.is_empty() {
        return 2;
    }
    let failed = |f: &Value| f["severity"] == "error";
    u8::from(unverified > 0 || outcome.findings.iter().any(failed))
}

/// Draws the views, marking those there are out of date where one cannot be made.
fn views(file: &Path, outcome: &check::Outcome) -> Result<usize, String> {
    crate::watch::views(file, &outcome.checked())
}

pub(crate) fn render(args: &[String]) -> u8 {
    match asked(Command::Render, args) {
        Ok(asked) => run(&asked, Command::Render, &Against::Design),
        Err(code) => code,
    }
}

pub(crate) fn check(args: &[String]) -> u8 {
    let asked = match asked(Command::Check, args) {
        Ok(asked) => asked,
        Err(code) => return code,
    };
    let repo = here(asked.repo());
    let against = Against::Repo(Repo {
        compose: asked.value("--compose").map(str::to_string),
        tfshow: asked.value("--tfshow").map(here),
        kubernetes: asked.value("--kubernetes").map(|p| resolve(&repo, p)),
        repo,
    });
    run(&asked, Command::Check, &against)
}

pub(crate) fn compare(args: &[String]) -> u8 {
    let asked = match asked(Command::Compare, args) {
        Ok(asked) => asked,
        Err(code) => return code,
    };
    let repo = here(asked.repo());
    // Exactly one of the three is given.
    let file = if let Some(path) = asked.value("--kubernetes") {
        Deployed::Kubernetes(resolve(&repo, path))
    } else if let Some(path) = asked.value("--compose") {
        Deployed::Compose(resolve(&repo, path))
    } else {
        Deployed::Terraform {
            plan: here(asked.value("--tfshow").unwrap_or_default()),
            tf_dir: asked.value("--tf-dir").map(here),
        }
    };
    let against = Against::Deployment(Deployment {
        file,
        environment: asked.args.get("--environment").map(str::to_string),
    });
    run(&asked, Command::Compare, &against)
}

pub(crate) fn watch(args: &[String]) -> u8 {
    let asked = match asked(Command::Watch, args) {
        Ok(asked) => asked,
        Err(code) => return code,
    };
    say(&format!(
        "Watching {}. Ctrl+C to stop.",
        asked.file.display()
    ));
    let done = |pass| {
        let now = chrono::Local::now().format("%H:%M:%S");
        match pass {
            watch::Pass::Failed(message) => say(&format!("[{now}] {message}")),
            watch::Pass::Checked {
                findings,
                ran,
                not_yet,
            } => {
                let text = if ran || !findings.is_empty() {
                    report::format(&findings, asked.style)
                } else {
                    "checks did not run".into()
                };
                say(&format!("[{now}] {text}"));
                for line in not_yet {
                    eprintln!("{line}");
                }
            }
        }
    };
    let views = asked.args.has("--views");
    watch::watch(
        &asked.file,
        &asked.options,
        views,
        done,
        &AtomicBool::new(false),
    );
    0
}
