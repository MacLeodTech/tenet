//! The checks that read a repository: lines that must or must not be there, and files that must
//! not be. What was not searched is said.

use super::findings::{Findings, Subject};
use super::{key, text, texts};
use crate::py::{self, files, re::Pattern, truthy};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Not the project's own code: installed, vendored, built or test code. Hidden folders are
/// skipped too.
pub const SKIPPED_DIRS: [&str; 13] = [
    "node_modules",
    "bower_components",
    "site-packages",
    "third_party",
    "vendor",
    "venv",
    "dist",
    "build",
    "target",
    "test",
    "tests",
    "__tests__",
    "testdata",
];
pub const TEST_FILES: [&str; 4] = ["*_test.*", "test_*.py", "*.test.*", "*.spec.*"];

/// A project may carry a copy of the Python checker (templates/init.sh). Reading it is not reading
/// the project's code. These are the files of tools/.
const CHECKER_FILES: [&str; 29] = [
    "access.py",
    "add_control.py",
    "composed.py",
    "discover.py",
    "discover_arm.py",
    "discover_cloudformation.py",
    "discover_code.py",
    "discover_config.py",
    "discover_deploy.py",
    "discover_groups.py",
    "discover_manifests.py",
    "discover_model.py",
    "draft.py",
    "drift.py",
    "enforce.py",
    "exposure.py",
    "follow.py",
    "forms.py",
    "found.py",
    "fronts.py",
    "kube.py",
    "kubepolicy.py",
    "kubeports.py",
    "netrules.py",
    "network.py",
    "paths.py",
    "tied.py",
    "tlspolicy.py",
    "wide.py",
];
const CHECKER_MARK: &str = "Run the enforcement checks declared inside an architecture's controls";

/// Files by their path in the repository, written with `/`, and where each is.
pub type Files = Vec<(String, PathBuf)>;

pub fn skipped_dir(name: &str) -> bool {
    SKIPPED_DIRS.contains(&name)
}

pub fn test_file(name: &str) -> bool {
    let name = name.to_lowercase();
    TEST_FILES.iter().any(|t| files::fnmatch(&name, t))
}

pub fn relative(repo: &Path, path: &Path) -> String {
    let inside = path.strip_prefix(repo).unwrap_or(path);
    let text = inside.to_string_lossy();
    if cfg!(windows) {
        text.replace('\\', "/")
    } else {
        text.into_owned()
    }
}

/// A pattern ending `/**` leaves out the whole folder; any other is matched from the right.
pub fn excluded(rel: &str, exclude: &[&str]) -> Result<bool, String> {
    for pattern in exclude {
        let out = if let Some(folder) = pattern.strip_suffix("**").filter(|p| p.ends_with('/')) {
            rel.starts_with(folder)
        } else {
            files::matches(rel, pattern)? || rel == *pattern
        };
        if out {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The folders Git ignores by name, each ending in `/`: build output and installed packages.
/// Nothing in them is committed. Empty outside a Git repository.
fn ignored_folders(repo: &Path) -> Vec<PathBuf> {
    let listed = crate::git::output(
        repo,
        &[
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ],
        None,
    )
    .unwrap_or_default();
    // "./" is the repository itself being ignored by one around it: then everything is asked for.
    let folders: Vec<&[u8]> = listed
        .split(|b| *b == 0)
        .filter(|n| n.ends_with(b"/") && *n != b"./")
        .collect();
    if folders.is_empty() {
        return Vec::new();
    }
    // A folder is also listed when only its files are ignored: keep those a rule names.
    let mut given = folders.join(&0);
    given.push(0);
    crate::git::output(repo, &["check-ignore", "-z", "--stdin"], Some(given))
        .unwrap_or_default()
        .split(|b| *b == 0)
        .filter(|n| !n.is_empty())
        .map(path_of)
        .collect()
}

/// A path as Git writes it, its bytes kept where the system's names are bytes.
fn path_of(name: &[u8]) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        std::ffi::OsStr::from_bytes(name).into()
    }
    #[cfg(not(unix))]
    {
        String::from_utf8_lossy(name).into_owned().into()
    }
}

fn first_six(items: &[String]) -> (String, String) {
    let more = if items.len() > 6 {
        format!(" and {} more", items.len() - 6)
    } else {
        String::new()
    };
    let shown = items.iter().take(6).map(String::as_str).collect::<Vec<_>>();
    (shown.join(", "), more)
}

/// The ignored folders a search with these patterns leaves out, and what to say of them.
fn left_to_git(repo: &Path, patterns: &[&str]) -> (Vec<PathBuf>, Vec<String>) {
    if !patterns.iter().any(|p| p.starts_with("**/")) {
        return Default::default();
    }
    let folders = ignored_folders(repo);
    if folders.is_empty() {
        return Default::default();
    }
    let names: Vec<String> = folders
        .iter()
        .map(|f| f.to_string_lossy().trim_end_matches('/').to_string())
        .collect();
    let (shown, more) = first_six(&names);
    let said = format!("folders Git ignores were not searched: {shown}{more}");
    (folders, vec![said])
}

/// The files the patterns name, each once.
pub fn found(
    repo: &Path,
    patterns: &[&str],
    exclude: &[&str],
    ignored: &[PathBuf],
) -> Result<Files, String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for pattern in patterns {
        for path in files::glob(repo, pattern)? {
            let rel = relative(repo, &path);
            let inside = path.strip_prefix(repo).unwrap_or(&path);
            if pattern.starts_with("**/") && ignored.iter().any(|f| inside.starts_with(f)) {
                continue;
            }
            if path.is_file() && !seen.contains(&path) && !excluded(&rel, exclude)? {
                seen.insert(path.clone());
                out.push((rel, path));
            }
        }
    }
    Ok(out)
}

fn suffix(path: &Path) -> String {
    path.extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

/// The folders whose files cannot be listed: a check of every file has not read them.
pub fn unlisted_folders(repo: &Path) -> Vec<String> {
    let mut found = Vec::new();
    files::walk(
        repo,
        &mut |_, dirs, _| dirs.retain(|d| d != ".git"),
        &mut |folder| found.push(relative(repo, folder)),
    );
    found.sort();
    found
}

/// Whether a folder that is being skipped holds source nothing else searched, or cannot be read.
fn holds_source(
    repo: &Path,
    folder: &Path,
    extensions: &[&str],
    exclude: &[&str],
    already: &HashSet<PathBuf>,
) -> Result<bool, String> {
    let (mut held, mut failed, mut wrong) = (false, false, None);
    files::walk(
        folder,
        &mut |top, dirs, names| {
            for name in names {
                let path = top.join(&name);
                let rel = relative(repo, &path);
                if extensions.contains(&suffix(Path::new(&name)).as_str())
                    && !already.contains(&path)
                {
                    match excluded(&rel, exclude) {
                        Ok(out) => held |= !out,
                        Err(why) => wrong = Some(why),
                    }
                }
            }
            if held {
                dirs.clear();
            }
        },
        &mut |_| failed = true,
    );
    wrong.map_or(Ok(held || failed), Err)
}

/// What a search for source left out: "folder", "test" or "link", and the path.
type LeftOut = Vec<(&'static str, String)>;

#[derive(Default)]
pub struct Source {
    pub files: Files,
    pub unreadable: Vec<String>,
    pub left_out: LeftOut,
}

/// The project's source files with one of these extensions, wherever they are. `already` are being
/// searched anyway, so they are not said to be left out.
pub fn source_files(
    repo: &Path,
    extensions: &[&str],
    exclude: &[&str],
    already: &HashSet<PathBuf>,
) -> Result<Source, String> {
    let (mut files_found, mut left_out) = (Vec::new(), Vec::new());
    let mut unreadable = Vec::new();
    let mut wrong: Option<String> = None;
    let real = std::fs::canonicalize(repo).unwrap_or_else(|_| repo.into());
    let mut visit = |folder: &Path,
                     dirs: &mut Vec<std::ffi::OsString>,
                     names: Vec<std::ffi::OsString>|
     -> Result<(), String> {
        let mut kept = Vec::new();
        for dir in dirs.drain(..) {
            let path = folder.join(&dir);
            let name = dir.to_string_lossy().into_owned();
            let rel = relative(repo, &path);
            let link = path.is_symlink();
            let skip = name.starts_with('.')
                || skipped_dir(&name.to_lowercase())
                || path.join("pyvenv.cfg").is_file();
            if !skip {
                kept.push(dir);
            }
            if name == ".git" || excluded(&rel, exclude)? || !(skip || link) {
                continue;
            }
            // A link to somewhere inside adds nothing: that place is searched or named itself.
            if link && std::fs::canonicalize(&path).is_ok_and(|to| to.starts_with(&real)) {
                continue;
            }
            if holds_source(repo, &path, extensions, exclude, already)? {
                left_out.push((if link { "link" } else { "folder" }, rel));
            }
        }
        *dirs = kept;
        let copied = names.iter().any(|n| n == "enforce.py")
            && py::read_text(&folder.join("enforce.py"))
                .is_ok_and(|text| text.contains(CHECKER_MARK));
        for name in names {
            let path = folder.join(&name);
            let rel = relative(repo, &path);
            let name = name.to_string_lossy();
            if (copied && CHECKER_FILES.contains(&name.as_ref()))
                || !extensions.contains(&suffix(&path).as_str())
                || !path.is_file()
                || excluded(&rel, exclude)?
            {
                continue;
            }
            if !test_file(&name) {
                files_found.push((rel, path));
            } else if !already.contains(&path) {
                left_out.push(("test", rel));
            }
        }
        Ok(())
    };
    files::walk(
        repo,
        &mut |folder, dirs, names| {
            if wrong.is_none() {
                wrong = visit(folder, dirs, names).err();
            }
        },
        &mut |folder| unreadable.push(folder.display().to_string()),
    );
    match wrong {
        Some(why) => Err(why),
        None => Ok(Source {
            files: files_found,
            unreadable,
            left_out,
        }),
    }
}

/// One line saying what a source search left out.
fn unsearched(left_out: &LeftOut) -> Option<String> {
    let of = |kind: &str| -> Vec<String> {
        left_out
            .iter()
            .filter(|(k, _)| *k == kind)
            .map(|(_, path)| path.clone())
            .collect()
    };
    let named = |label: &str, paths: &[String]| {
        let (shown, more) = first_six(paths);
        format!("{label} {shown}{more}")
    };
    let (folders, tests, links) = (of("folder"), of("test"), of("link"));
    let mut parts = Vec::new();
    if !folders.is_empty() {
        parts.push(named("folders", &folders));
    }
    if !tests.is_empty() {
        let plural = if tests.len() == 1 { "" } else { "s" };
        parts.push(format!("{} test file{plural}", tests.len()));
    }
    if !links.is_empty() {
        parts.push(named("linked folders", &links));
    }
    (!parts.is_empty()).then(|| format!("source that was not searched: {}", parts.join("; ")))
}

/// After this many lines of one file, a pattern is not tried on the rest.
const MOST_GIVEN_UP: usize = 3;

pub fn gave_up(rel: &str) -> String {
    format!("the pattern took too long on {rel}, so it was not searched to the end")
}

/// What a `forbid-pattern` check found.
pub struct Search {
    /// Where the pattern is, as (file, line).
    hits: Vec<(String, usize)>,
    /// Why parts of the code went unread.
    unread: Vec<String>,
    /// The files the pattern could not be tried on to the end.
    gave_up: Vec<String>,
    /// Whether anything at all was read.
    anything: bool,
    /// What was left out on purpose.
    noted: Vec<String>,
}

fn search(repo: &Path, check: &Value) -> Result<Search, String> {
    let pattern = Pattern::new(text(check, "regex")?)?;
    let exclude = texts(check, "exclude")?;
    let extensions = texts(check, "code-extensions")?;
    key(check, "paths")?;
    let paths = texts(check, "paths")?;
    let (ignored, said) = left_to_git(repo, &paths);
    let mut to_read = found(repo, &paths, &exclude, &ignored)?;
    let mut unread = Vec::new();
    let mut left_out = Vec::new();
    if !extensions.is_empty() {
        let already: HashSet<PathBuf> = to_read.iter().map(|(_, path)| path.clone()).collect();
        let source = source_files(repo, &extensions, &exclude, &already)?;
        // A Compose or config file that matched is not the code having been read.
        let code = |rel: &String| extensions.contains(&suffix(Path::new(rel)).as_str());
        if source.files.is_empty() && !to_read.iter().any(|(rel, _)| code(rel)) {
            unread.push("no source files to search".to_string());
        }
        unread.extend(
            source
                .unreadable
                .iter()
                .map(|folder| format!("cannot read the folder {folder}")),
        );
        left_out = source.left_out;
        to_read.extend(
            source
                .files
                .into_iter()
                .filter(|(_, path)| !already.contains(path)),
        );
    }
    let mut hits = Vec::new();
    let mut gave_up = Vec::new();
    for (rel, path) in &to_read {
        let Ok(content) = py::read_text(path) else {
            unread.push(format!("cannot read {rel}"));
            continue;
        };
        let mut failed = 0;
        for (line, content) in py::lines(&content).enumerate() {
            match pattern.search(content) {
                Ok(true) => hits.push((rel.clone(), line + 1)),
                Ok(false) => {}
                Err(_) => {
                    if failed == 0 {
                        gave_up.push(rel.clone());
                    }
                    failed += 1;
                    // The run has failed already; a pattern that never ends is not tried on
                    // every line.
                    if failed == MOST_GIVEN_UP {
                        break;
                    }
                }
            }
        }
    }
    if extensions.is_empty() && paths.iter().any(|p| p.starts_with("**/")) {
        unread.extend(
            unlisted_folders(repo)
                .into_iter()
                .map(|folder| format!("cannot read the folder {folder}")),
        );
    }
    let mut noted: Vec<String> = unsearched(&left_out).into_iter().collect();
    noted.extend(said);
    Ok(Search {
        hits,
        unread,
        gave_up,
        anything: !to_read.is_empty(),
        noted,
    })
}

/// What has been searched: the same check is on many parts.
pub type Searched = HashMap<String, Search>;

pub fn forbid_pattern(
    out: &mut Findings,
    searched: &mut Searched,
    repo: &Path,
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    let same = Value::Array(
        ["paths", "exclude", "code-extensions", "regex"]
            .map(|name| check[name].clone())
            .to_vec(),
    )
    .to_string();
    let result = match searched.entry(same) {
        std::collections::hash_map::Entry::Occupied(kept) => kept.into_mut(),
        std::collections::hash_map::Entry::Vacant(new) => new.insert(search(repo, check)?),
    };
    out.assumed(&result.noted);
    if !result.anything && !truthy(&check["code-extensions"]) {
        out.unchecked(about, &check["paths"]);
    }
    for reason in &result.unread {
        out.skipped(about, reason);
    }
    // Python would have had an answer, so this is a failed run and not a check left open.
    for rel in &result.gave_up {
        out.add_at(about, &gave_up(rel), rel, None);
    }
    for (rel, line) in &result.hits {
        out.add_at(about, &format!("{rel}:{line}"), rel, Some(*line));
    }
    Ok(())
}

pub fn require_pattern(
    out: &mut Findings,
    repo: &Path,
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    let regex = text(check, "regex")?;
    let pattern = Pattern::new(regex)?;
    key(check, "paths")?;
    let paths = texts(check, "paths")?;
    let found = found(repo, &paths, &[], &[])?;
    if found.is_empty() {
        out.unchecked(about, &check["paths"]);
        return Ok(());
    }
    let top = std::fs::canonicalize(repo).unwrap_or_else(|_| repo.into());
    let inside = |path: &Path| std::fs::canonicalize(path).is_ok_and(|to| to.starts_with(&top));
    // A file linked from outside cannot show that the project has the line; the files that only
    // such a link would meet it by are said.
    let mut outside = Vec::new();
    let mut unread = Vec::new();
    let mut too_long = Vec::new();
    for (rel, path) in &found {
        let Ok(content) = py::read_text(path) else {
            unread.push(format!("cannot read {rel}"));
            continue;
        };
        match pattern.search(&content) {
            Ok(true) if inside(path) => return Ok(()),
            Ok(true) => outside.push(format!("{rel} links outside the repository")),
            Ok(false) => {}
            Err(_) => too_long.push(rel),
        }
    }
    for rel in &too_long {
        out.add_at(about, &gave_up(rel), rel, None);
    }
    if outside.is_empty() && unread.is_empty() && too_long.is_empty() {
        out.add(
            about,
            &format!("no match for /{regex}/ in {}", py::repr(&check["paths"])),
        );
    }
    for reason in outside.iter().chain(&unread) {
        out.skipped(about, reason);
    }
    Ok(())
}

pub fn forbid_file(
    out: &mut Findings,
    repo: &Path,
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    key(check, "paths")?;
    let paths = texts(check, "paths")?;
    let (ignored, said) = left_to_git(repo, &paths);
    out.assumed(&said);
    for (rel, _) in found(repo, &paths, &[], &ignored)? {
        out.add_at(about, &rel, &rel, None);
    }
    if paths.iter().any(|p| p.starts_with("**/")) {
        for folder in unlisted_folders(repo) {
            out.skipped(about, &format!("cannot read the folder {folder}"));
        }
    }
    Ok(())
}
