//! Standards and blocks from Git, pinned in `tenet.lock`: `fetch.mjs`. The lock file and the
//! cache are those the old program writes, so either can use the other's.

use super::{js, resolve as resolve_path};
use icu_collator::{Collator, options::CollatorOptions};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// No remote helpers that run commands, no symlinks out of the checkout, files exactly as
/// committed.
const SAFE: [&str; 8] = [
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "core.symlinks=false",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.fsmonitor=false",
];
/// A Git hook sets these; followed, they would point these commands at the user's own repository.
const OWN_REPOSITORY: [&str; 7] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
];

#[derive(Clone)]
pub struct Wanted {
    pub source: String,
    pub version: Option<String>,
}

#[derive(Clone)]
pub struct Options {
    pub project_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub update: bool,
    pub locked: bool,
    pub offline: bool,
    /// "standards", "blocks" or "approved design", for messages.
    pub what: &'static str,
    /// Whether a folder holds what is wanted, so that it can be read where it is.
    pub holds: fn(&Path) -> bool,
    /// How long one Git command may take.
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            project_dir: PathBuf::from("."),
            cache_dir: cache_dir(),
            update: false,
            locked: false,
            offline: false,
            what: "standards",
            holds: |path| path.join(super::standards::MANIFEST).exists(),
            timeout: Duration::from_secs(60),
        }
    }
}

/// `TENET_CACHE`, or the place the old program uses.
pub fn cache_dir() -> PathBuf {
    match std::env::var_os("TENET_CACHE").filter(|v| !v.is_empty()) {
        Some(dir) => dir.into(),
        None => std::env::home_dir()
            .unwrap_or_default()
            .join(".cache/tenet/standards"),
    }
}

#[derive(Debug)]
pub struct Found {
    pub dir: PathBuf,
    pub commit: Option<String>,
    pub warning: Option<String>,
}

fn git_command(cwd: &Path, args: &[&str]) -> Command {
    let mut command = Command::new("git");
    command
        .args(SAFE)
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0");
    for name in OWN_REPOSITORY {
        command.env_remove(name);
    }
    command
}

fn git(cwd: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    run(git_command(cwd, args), args[0], timeout)
}

/// `GIT_TERMINAL_PROMPT` does not reach SSH, which asks on the terminal itself: about a host it
/// does not know, or for a passphrase. This has it fail instead. Where the user says how SSH is
/// run, or has a helper that asks for them, that is left as it is.
fn ssh_command(set: impl Fn(&str) -> bool, configured: bool) -> Option<&'static str> {
    let own = ["GIT_SSH_COMMAND", "GIT_SSH", "SSH_ASKPASS"];
    (!configured && !own.iter().any(|name| set(name))).then_some("ssh -o BatchMode=yes")
}

/// How long output is still waited for once Git has exited.
const GRACE: Duration = Duration::from_secs(1);

/// What a pipe has given so far, read as it comes so that Git never waits for it to be taken.
/// The receiver hears when the pipe closes.
fn collect(pipe: Option<impl Read + Send + 'static>) -> Collected {
    let collected = Arc::new(Mutex::new(Vec::new()));
    let (closed, heard) = channel();
    let into = Arc::clone(&collected);
    std::thread::spawn(move || {
        let mut part = [0; 8192];
        if let Some(mut pipe) = pipe {
            while let Ok(n @ 1..) = pipe.read(&mut part) {
                if let Ok(mut into) = into.lock() {
                    into.extend_from_slice(&part[..n]);
                }
            }
        }
        let _ = closed.send(());
    });
    (collected, heard)
}

type Collected = (Arc<Mutex<Vec<u8>>>, Receiver<()>);

/// Runs a command to its end or to `timeout`, and gives what it printed.
fn run(mut command: Command, name: &str, timeout: Duration) -> Result<String, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| format!("git did not start: {e}"))?;
    let out = collect(child.stdout.take());
    let err = collect(child.stderr.take());
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < timeout => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                // What Git started may still hold the pipes, so they are not waited for.
                return Err(format!("git {name} did not finish in time"));
            }
        }
    };
    // A helper Git leaves running can hold a pipe open for as long as it likes.
    let exited = Instant::now();
    let text = |(collected, closed): Collected| {
        let _ = closed.recv_timeout(GRACE.saturating_sub(exited.elapsed()));
        let collected = collected.lock().map(|c| c.clone()).unwrap_or_default();
        String::from_utf8_lossy(&collected).trim().to_string()
    };
    let (out, err) = (text(out), text(err));
    match status.success() {
        true => Ok(out),
        false if err.is_empty() => Err(format!("git {name} failed: {status}")),
        false => Err(err),
    }
}

/// The pins in `tenet.lock`: one for each source and version used by a design in the folder.
fn read_lock(file: &Path) -> Result<Vec<Value>, String> {
    if !file.exists() {
        return Ok(Vec::new());
    }
    let pins = std::fs::read_to_string(file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|lock| lock.get("standards")?.as_array().cloned());
    pins.ok_or_else(|| {
        format!(
            "{} is not a lock file tenet wrote; restore it, or delete it to pin again",
            file.display()
        )
    })
}

/// A cache entry is used only while it is still exactly the commit it is named after.
fn intact(dir: &Path, commit: &str, timeout: Duration) -> bool {
    let inner = dir.join(".git");
    if !inner.exists() {
        return false; // without this Git would answer for a repository around it
    }
    let (inner, tree) = (inner.display().to_string(), dir.display().to_string());
    let own = |more: &[&str]| {
        let mut args = vec!["--git-dir", &inner, "--work-tree", &tree];
        args.extend_from_slice(more);
        git(dir, &args, timeout)
    };
    own(&["rev-parse", "HEAD"]).is_ok_and(|head| head == commit)
        && own(&[
            "status",
            "--porcelain",
            "--ignored",
            "--untracked-files=all",
        ])
        .is_ok_and(|changes| changes.is_empty())
}

/// Fetch one tag into the cache, under the commit it points at.
fn fetch_tag(
    from: &str,
    wanted: &Wanted,
    version: &str,
    entries: &Path,
    timeout: Duration,
) -> Result<(PathBuf, String), String> {
    std::fs::create_dir_all(entries).map_err(|e| format!("{}: {e}", entries.display()))?;
    let unique = std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_nanos();
    let temp = entries.join(format!(".fetch-{}-{unique}", std::process::id()));
    std::fs::create_dir(&temp).map_err(|e| format!("{}: {e}", temp.display()))?;
    let fetch = || -> Result<(PathBuf, String), String> {
        let run = |args: &[&str]| git(&temp, args, timeout);
        run(&["init", "-q"])?;
        let tag = format!("refs/tags/{version}");
        let mut command = git_command(&temp, &["fetch", "-q", "--depth", "1", "--", from, &tag]);
        let configured = run(&["config", "--get", "core.sshCommand"]).is_ok();
        let set = |name: &str| std::env::var_os(name).is_some_and(|v| !v.is_empty());
        if let Some(ssh) = ssh_command(set, configured) {
            command.env("GIT_SSH_COMMAND", ssh);
        }
        self::run(command, "fetch", timeout)?;
        let commit = run(&["rev-parse", "FETCH_HEAD^{commit}"])?;
        run(&["checkout", "-q", &commit])?;
        let dir = entries.join(&commit);
        if !intact(&dir, &commit, timeout) {
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::rename(&temp, &dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        Ok((dir, commit))
    };
    let found = fetch();
    let _ = std::fs::remove_dir_all(&temp);
    found.map_err(|e| format!("could not fetch tag {version} of {}: {e}", wanted.source))
}

/// Only a source written as a path is looked for on disk. Otherwise a folder named like a URL
/// would replace it.
fn written_as_path(source: &str) -> bool {
    let separator = |c: Option<char>| c == Some('/') || cfg!(windows) && c == Some('\\');
    let dots = source
        .strip_prefix("..")
        .or_else(|| source.strip_prefix('.'));
    let relative = dots.is_some_and(|rest| rest.is_empty() || separator(rest.chars().next()));
    let drive = cfg!(windows) && {
        let b = source.as_bytes();
        b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\')
    };
    relative || source.starts_with('/') || drive
}

/// Find the standards a design names. The commit behind a tag is recorded in `tenet.lock` beside
/// the design and a different one is refused, unless `update` is set.
pub fn resolve(wanted: &Wanted, options: &Options) -> Result<Found, String> {
    let Wanted { source, version } = wanted;
    let what = options.what;
    if source.starts_with('-') || version.as_deref().is_some_and(|v| v.starts_with('-')) {
        return Err(format!(
            "a {what} source or version cannot start with \"-\""
        ));
    }
    let path = written_as_path(source).then(|| resolve_path(&options.project_dir, source));
    if let Some(path) = &path
        && (options.holds)(path)
        && !path.join(".git").exists()
    {
        let warning = format!("{what} read from the directory {source}: not pinned to a version");
        return Ok(Found {
            dir: path.clone(),
            commit: None,
            warning: Some(warning),
        });
    }
    let Some(version) = version.as_deref().filter(|v| !v.is_empty()) else {
        return Err(format!(
            "the {what} from {source} need a version (a Git tag), or a path starting with \"./\" to a folder"
        ));
    };

    let lock_file = resolve_path(&options.project_dir, "tenet.lock");
    let pins = read_lock(&lock_file)?;
    let same = |pin: &Value| pin["source"] == source.as_str() && pin["version"] == version;
    let locked = (!options.update)
        .then(|| pins.iter().find(|p| same(p)))
        .flatten()
        .map(|pin| &pin["commit"])
        .filter(|commit| super::truthy(commit))
        // A pin that is not text matches no commit: it is never quietly replaced.
        .map(|commit| match commit {
            Value::String(commit) => commit.clone(),
            other => js::stringify(other),
        });
    if options.locked && locked.is_none() {
        return Err(format!(
            "{} has no pin for {version} of {source}: run tenet without --locked and commit the file",
            lock_file.display()
        ));
    }
    // Kept apart by source and version, so a lock edit cannot pick up some other cached release.
    let name = Sha256::digest(js::stringify(&json!([source, version])));
    let name: String = name.iter().take(8).map(|b| format!("{b:02x}")).collect();
    let entries = options.cache_dir.join(name);
    if let Some(commit) = locked.as_deref() {
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        let dir = entries.join(commit);
        if (40..=64).contains(&commit.len())
            && commit.bytes().all(hex)
            && intact(&dir, commit, options.timeout)
        {
            let commit = Some(commit.to_string());
            return Ok(Found {
                dir,
                commit,
                warning: None,
            });
        }
    }
    if options.offline {
        // Nothing is contacted, and tenet.lock is left as it is.
        return Err(format!("{what} not fetched, run `tenet check` once"));
    }

    let from = path.map_or_else(|| source.clone(), |p| p.display().to_string());
    let (dir, commit) = fetch_tag(&from, wanted, version, &entries, options.timeout)?;
    if let Some(locked) = &locked
        && *locked != commit
    {
        let flag = match what {
            "approved design" => "--update-approval",
            _ => "--update-standards",
        };
        return Err(format!(
            "tag {version} of {source} has moved: tenet.lock has {locked}, the tag is now {commit}. \
             If that is expected, run again with {flag}."
        ));
    }
    let mut next: Vec<Value> = pins.iter().filter(|p| !same(p)).cloned().collect();
    next.push(json!({"source": source, "version": version, "commit": commit}));
    let collator = Collator::try_new(Default::default(), CollatorOptions::default())
        .map_err(|e| format!("cannot sort the pins: {e}"))?;
    let order = |pin: &Value| format!("{} {}", js::text(&pin["source"]), js::text(&pin["version"]));
    next.sort_by(|a, b| collator.compare(&order(a), &order(b)));
    // --locked reads the pins and writes nothing.
    if !options.locked {
        let text = format!("{}\n", js::pretty(&json!({"standards": next})));
        write_own(&lock_file, &text)?;
    }
    Ok(Found {
        dir,
        commit: Some(commit),
        warning: None,
    })
}

/// Write a file tenet names itself, beside a design. A link there is replaced, never followed:
/// a repository can carry one that points anywhere.
fn write_own(file: &Path, data: &str) -> Result<(), String> {
    let failed = |e: std::io::Error| format!("{}: {e}", file.display());
    if file.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
        std::fs::remove_file(file).map_err(failed)?;
    }
    std::fs::write(file, data).map_err(failed)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn ssh_is_told_not_to_ask_only_when_nothing_of_the_users_says_how_to_sign_in() {
        assert_eq!(ssh_command(|_| false, false), Some("ssh -o BatchMode=yes"));
        for own in ["GIT_SSH_COMMAND", "GIT_SSH", "SSH_ASKPASS"] {
            assert_eq!(ssh_command(|name| name == own, false), None, "{own}");
        }
        assert_eq!(ssh_command(|_| false, true), None, "core.sshCommand");
    }

    /// Git can leave a helper running that holds its output open, as an ssh master does.
    #[test]
    fn what_git_leaves_running_is_not_waited_for() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 30 & echo done"]);
        let started = Instant::now();
        assert_eq!(
            run(command, "stand-in", Duration::from_secs(60)),
            Ok("done".into())
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
