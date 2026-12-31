//! A require-pattern check of a part that says where its code is (`code`: a folder or a list),
//! what shows it is protected (`marker`: plain text), which files handle requests (`handlers`:
//! patterns, from the code folder; each file must then hold the marker), or what starts a route
//! (`routes`: plain texts; each route must then hold the marker, in any file of the code folder).
//! What the part does not say stays as the control has it.

use super::findings::{Findings, Subject};
use super::repo::{self, Files, TEST_FILES, skipped_dir, test_file};
use super::{key, text, texts};
use crate::py::{self, files, re::Pattern};
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};
use std::path::{Component, Path, PathBuf};

/// What counts as source in a folder a part names as its code.
const CODE_EXTENSIONS: [&str; 21] = [
    ".py", ".go", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".java", ".kt", ".cs", ".rb",
    ".php", ".rs", ".mts", ".cts", ".vue", ".svelte", ".kts", ".scala", ".swift",
];

/// Installed packages are not the project's handlers, whatever a pattern says.
const INSTALLED_DIRS: [&str; 7] = [
    ".git",
    ".venv",
    "venv",
    "node_modules",
    "bower_components",
    "site-packages",
    "__pycache__",
];
/// Of a handler pattern.
const MOST_PARTS: usize = 20;

fn one_line(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|t| !t.trim().is_empty() && t.chars().all(py::printable))
}

/// One text, or a list of them; nothing if it is neither.
fn lines_of(value: &Value) -> Option<Vec<&str>> {
    let items = match value {
        Value::Array(items) => items.iter().collect(),
        one => vec![one],
    };
    let lines: Option<Vec<&str>> = items.into_iter().map(one_line).collect();
    lines.filter(|l| !l.is_empty())
}

fn parts(path: &str) -> Vec<String> {
    Path::new(path)
        .components()
        .filter_map(|c| match c {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            Component::ParentDir => Some("..".into()),
            _ => None,
        })
        .collect()
}

/// Whether a path, as its parts, matches a pattern's parts; `**` stands for any number of them.
/// Without `whole`, whether a folder's path could lead to a match.
fn match_parts(names: &[String], pattern: &[String], whole: bool) -> bool {
    // By the number of the names used up: the places in the pattern that can be reached.
    let mut at = vec![false; pattern.len() + 1];
    at[0] = true;
    let spread = |at: &mut [bool]| {
        for (j, part) in pattern.iter().enumerate() {
            if part == "**" && at[j] {
                at[j + 1] = true;
            }
        }
    };
    spread(&mut at);
    for name in names {
        let mut next = vec![false; pattern.len() + 1];
        for (j, part) in pattern.iter().enumerate() {
            if !at[j] {
                continue;
            }
            if part == "**" {
                next[j] = true;
            } else if files::fnmatch(name, part) {
                next[j + 1] = true;
            }
        }
        spread(&mut next);
        at = next;
    }
    if whole {
        at[pattern.len()]
    } else {
        at[..pattern.len()].contains(&true)
    }
}

/// The source files the patterns name, those among them that are test, build or hidden files, and
/// what stopped the search from being complete. Linked folders are not followed.
struct Handlers {
    found: Files,
    left_out: Files,
    problems: Vec<String>,
}

fn handler_files(root: &Path, patterns: &[&str]) -> Handlers {
    let mut wanted: Vec<(&str, Vec<String>)> = Vec::new();
    for pattern in patterns {
        if !wanted.iter().any(|(p, _)| p == pattern) {
            wanted.push((pattern, parts(pattern)));
        }
    }
    let inside = |path: &Path| -> Vec<String> {
        let inside = path.strip_prefix(root).unwrap_or(path);
        inside
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect()
    };
    let reached = |names: &[String], whole: bool| -> Vec<&str> {
        wanted
            .iter()
            .filter(|(_, pattern)| match_parts(names, pattern, whole))
            .map(|(p, _)| *p)
            .collect()
    };
    let (mut found, mut left_out) = (Files::new(), Files::new());
    let mut problems = Vec::new();
    let mut unlisted = Vec::new();
    let mut matched = HashSet::new();
    files::walk(
        root,
        &mut |folder, dirs, names| {
            dirs.retain(|d| {
                !INSTALLED_DIRS.contains(&d.to_string_lossy().as_ref())
                    && !reached(&inside(&folder.join(d)), false).is_empty()
            });
            for dir in dirs.iter() {
                if folder.join(dir).is_symlink() {
                    problems.push(format!(
                        "{} is a linked folder, so it was not looked in",
                        inside(&folder.join(dir)).join("/")
                    ));
                }
            }
            for name in names {
                let path = folder.join(&name);
                let at = inside(&path);
                let hit = reached(&at, true);
                let name = name.to_string_lossy().into_owned();
                let lower = name.to_lowercase();
                let code = CODE_EXTENSIONS.iter().any(|e| lower.ends_with(e));
                if hit.is_empty() || !code {
                    continue;
                }
                matched.extend(hit);
                let skipped = at[..at.len() - 1]
                    .iter()
                    .any(|p| p.starts_with('.') || skipped_dir(&p.to_lowercase()))
                    || test_file(&name)
                    || name.starts_with('.');
                if !path.is_file() {
                    problems.push(format!("{} is not a file that can be read", at.join("/")));
                } else if skipped {
                    left_out.push((at.join("/"), path));
                } else {
                    found.push((at.join("/"), path));
                }
            }
        },
        &mut |folder| unlisted.push(folder.to_path_buf()),
    );
    for folder in unlisted {
        if folder == root || !reached(&inside(&folder), false).is_empty() {
            let shown = folder.to_string_lossy().replace('\\', "/");
            problems.push(format!("cannot read the folder {shown}"));
        }
    }
    problems.extend(
        patterns
            .iter()
            .filter(|p| !matched.contains(*p))
            .map(|p| format!("no source file matches {p}")),
    );
    Handlers {
        found,
        left_out,
        problems,
    }
}

/// Whether a line holds decorators and nothing else but a comment. A line that also holds what
/// they decorate belongs to that, not to what comes after.
fn decorator_only(line: &str) -> bool {
    let mut rest = line.trim();
    if !rest.starts_with('@') {
        return false;
    }
    while let Some(after) = rest.strip_prefix('@') {
        rest = after
            .trim_start_matches(|c: char| c.is_alphanumeric() || "_$.".contains(c))
            .trim_start();
        if !rest.starts_with('(') {
            continue;
        }
        let (mut depth, mut quote, mut escaped, mut end) = (0, None, false, 0);
        for (i, c) in rest.char_indices() {
            if let Some(q) = quote {
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == q {
                    quote = None;
                }
            } else if "\"'`".contains(c) {
                quote = Some(c);
            } else if c == '(' {
                depth += 1;
            } else if c == ')' {
                depth -= 1;
                if depth == 0 {
                    end = i + 1;
                    break;
                }
            }
        }
        if depth != 0 {
            return false;
        }
        rest = rest[end..].trim_start();
    }
    rest.is_empty() || rest.starts_with('#') || rest.starts_with("//")
}

fn line_start(text: &str, at: usize) -> usize {
    text[..at].rfind('\n').map_or(0, |i| i + 1)
}

/// (line number, route text, the code belonging to the route) for each place a route text is
/// found. A route's code runs to the next one; the decorator lines directly above it are part
/// of it.
fn route_blocks<'t>(
    text: &'t str,
    routes: &Pattern,
) -> Result<Vec<(usize, &'t str, &'t str)>, String> {
    let mut starts: Vec<(usize, usize, &str)> = Vec::new();
    for (at, route) in routes.finditer(text)? {
        let mut start = line_start(text, at);
        while start > 0 {
            let above = line_start(text, start - 1);
            if !decorator_only(&text[above..start]) {
                break;
            }
            start = above;
        }
        if starts.last().is_some_and(|last| start <= last.0) {
            // Stacked decorators make one route; a second route further along a line of code is
            // its own.
            if text[line_start(text, at)..].trim_start().starts_with('@') {
                continue;
            }
            start = at;
        }
        starts.push((start, at, route));
    }
    let ends = starts.iter().skip(1).map(|s| s.0).chain([text.len()]);
    let lines = |at: usize| text[..at].matches('\n').count() + 1;
    Ok(starts
        .iter()
        .zip(ends)
        .map(|(&(start, at, route), end)| (lines(at), route, &text[start..end]))
        .collect())
}

/// `Path.resolve`: links followed as far as the path is there.
fn resolve(path: &Path) -> PathBuf {
    if let Ok(real) = std::fs::canonicalize(path) {
        return real;
    }
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.into());
    let mut out = PathBuf::new();
    for part in absolute.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            part => {
                out.push(part);
                if let Ok(real) = std::fs::canonicalize(&out) {
                    out = real;
                }
            }
        }
    }
    out
}

/// The first five, and how many more there are.
fn first_five(names: &[&str]) -> String {
    let more = if names.len() > 5 {
        format!(" and {} more", names.len() - 5)
    } else {
        String::new()
    };
    format!("{}{more}", names[..names.len().min(5)].join(", "))
}

fn holds_path(files: &Files, path: &Path) -> bool {
    files.iter().any(|(_, p)| p == path)
}

/// What the part says, once it is known to be usable.
struct Asked<'a> {
    folders: Option<Vec<&'a str>>,
    marker: Option<&'a str>,
    handlers: Option<Vec<&'a str>>,
    routes: Option<Vec<&'a str>>,
}

fn asked(config: &Value) -> Result<Asked<'_>, &'static str> {
    let said = |name: &str| config.get(name);
    let marker = match said("marker") {
        Some(marker) => {
            Some(one_line(marker).ok_or("marker must be one line of text to look for")?)
        }
        None => None,
    };
    let folders = match said("code") {
        Some(code) => Some(lines_of(code).ok_or("code must be a folder or a list of folders")?),
        None => None,
    };
    let stays = |p: &&str| {
        let parts = parts(p);
        !Path::new(p).has_root()
            && !(cfg!(windows) && p.contains(':'))
            && !parts.iter().any(|part| part == "..")
            && (1..=MOST_PARTS).contains(&parts.len())
    };
    let handlers =
        match said("handlers") {
            Some(handlers) => Some(lines_of(handlers).filter(|p| p.iter().all(stays)).ok_or(
                "handlers must be a file pattern, or a list, that stays in the code folder",
            )?),
            None => None,
        };
    let routes = match said("routes") {
        Some(routes) => Some(
            lines_of(routes)
                .ok_or("routes must be the text that starts a route, or a list of them")?,
        ),
        None => None,
    };
    Ok(Asked {
        folders,
        marker,
        handlers,
        routes,
    })
}

pub fn part_code(
    out: &mut Findings,
    about: Subject,
    repo: &Path,
    check: &Value,
    config: &Value,
) -> Result<(), String> {
    let asked = match asked(config) {
        Ok(asked) => asked,
        Err(why) => {
            out.add(about, why);
            return Ok(());
        }
    };
    let mut required = 0;
    for entry in config["enforcement"].as_array().into_iter().flatten() {
        required += usize::from(text(entry, "check")? == "require-pattern");
    }
    if required > 1 {
        out.add(
            about,
            "code and marker need a control with one require-pattern check",
        );
        return Ok(());
    }
    let top = resolve(repo);
    let quoted = asked
        .routes
        .iter()
        .flatten()
        .map(|r| format!("'{r}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let regex = match asked.marker {
        Some(_) => key(check, "regex")?.as_str().unwrap_or_default(),
        None => text(check, "regex")?,
    };
    let wanted = match asked.marker {
        Some(marker) => py::re::escape(marker),
        None => regex.to_string(),
    };
    let wanted = Pattern::new(&wanted)?;
    let sought = match asked.marker {
        Some(marker) => format!("'{marker}'"),
        None => format!("/{regex}/"),
    };
    // A message that quotes the control's own pattern would ask for what this part is not
    // asked for.
    let message = match asked.marker {
        Some(marker) if !regex.is_empty() => {
            Value::from(py::string(about.message).replace(regex, marker))
        }
        _ => about.message.clone(),
    };
    let about = Subject {
        message: &message,
        ..about
    };
    // The longest route first: a shorter one may be its beginning.
    let routes = match &asked.routes {
        Some(routes) => {
            let mut longest = routes.clone();
            longest.sort_by_key(|r| std::cmp::Reverse(r.chars().count()));
            let any: Vec<String> = longest.iter().map(|r| py::re::escape(r)).collect();
            Some(Pattern::new(&any.join("|"))?)
        }
        None => None,
    };
    let folders: Vec<Option<&str>> = match &asked.folders {
        Some(folders) => folders.iter().copied().map(Some).collect(),
        None => vec![None],
    };
    let named_element = about.element.named();
    let control = py::string(about.control);
    for folder in folders {
        let (mut found, mut left_out) = (Files::new(), Files::new());
        // `every` is the folder, for routes elsewhere.
        let (mut every, mut every_left_out) = (Files::new(), Files::new());
        let mut problems = Vec::new();
        let place;
        match (folder, &asked.handlers) {
            (None, None) => {
                key(check, "paths")?;
                found = repo::found(repo, &texts(check, "paths")?, &[], &[])?;
                place = py::repr(&check["paths"]);
            }
            (None, Some(patterns)) => {
                Handlers {
                    found,
                    left_out,
                    problems,
                } = handler_files(repo, patterns);
                place = patterns.join(", ");
            }
            (Some(folder), handlers) => {
                let root = resolve(&repo.join(folder));
                if Path::new(folder).is_absolute() || !root.starts_with(&top) {
                    out.add(
                        about,
                        &format!("code folder {folder} must be inside the repository"),
                    );
                    continue;
                }
                let from_top = root.strip_prefix(&top).unwrap_or(&root);
                if from_top.components().any(|c| {
                    let part = c.as_os_str().to_string_lossy();
                    part.starts_with('.') || skipped_dir(&part.to_lowercase())
                }) {
                    out.add(
                        about,
                        &format!("code folder {folder} is a test, build, installed or hidden folder, which is never counted"),
                    );
                    continue;
                }
                if handlers.is_some() || routes.is_some() {
                    let prefix = if root == top {
                        String::new()
                    } else {
                        format!("{}/", repo::relative(&top, &root))
                    };
                    let search = |wanted: &[&str]| {
                        let mut handlers = if root.is_dir() {
                            handler_files(&root, wanted)
                        } else {
                            Handlers {
                                found: Files::new(),
                                left_out: Files::new(),
                                problems: Vec::new(),
                            }
                        };
                        for (name, _) in handlers.found.iter_mut().chain(&mut handlers.left_out) {
                            *name = format!("{prefix}{name}");
                        }
                        handlers
                    };
                    let mut shown = folder.to_string();
                    if let Some(patterns) = handlers {
                        Handlers {
                            found,
                            left_out,
                            problems,
                        } = search(patterns);
                        shown = format!("{} in {folder}", patterns.join(", "));
                    }
                    place = shown;
                    if routes.is_some() {
                        let all = search(&["**"]);
                        (every, every_left_out) = (all.found, all.left_out);
                        for problem in all.problems {
                            if !problems.contains(&problem)
                                && problem != "no source file matches **"
                            {
                                problems.push(problem);
                            }
                        }
                    }
                } else {
                    place = folder.to_string();
                    if root.is_dir() {
                        let source =
                            repo::source_files(&root, &CODE_EXTENSIONS, &[], &HashSet::new())?;
                        found = source.files;
                        for bad in source.unreadable {
                            out.skipped(about, &format!("cannot read the folder {bad}"));
                        }
                    }
                }
            }
        }
        let mut named: HashSet<PathBuf> = if asked.handlers.is_some() {
            found.iter().map(|(_, p)| p.clone()).collect()
        } else {
            HashSet::new()
        };
        for problem in &problems {
            match folder {
                Some(folder) => out.skipped(about, &format!("{problem} (in {folder})")),
                None => out.skipped(about, problem),
            }
        }
        // A link must not take the search out of the repository: pass or fail would tell what a
        // file there holds.
        let mut outside = BTreeSet::new();
        for files in [&found, &left_out, &every, &every_left_out] {
            for (name, path) in files {
                if !resolve(path).starts_with(&top) {
                    outside.insert((name.clone(), path.clone()));
                }
            }
        }
        for files in [&mut found, &mut left_out, &mut every, &mut every_left_out] {
            files.retain(|(_, path)| !outside.iter().any(|(_, other)| other == path));
        }
        for (name, path) in &outside {
            named.remove(path);
            out.skipped(
                about,
                &format!("{name} links outside the repository, so it was not read"),
            );
        }
        // None where the pattern could not be tried to its end.
        let holds = |text: &str| wanted.search(text).ok();
        if let Some(routes) = &routes {
            // Elsewhere in the folder, only a file that holds a route is a handler.
            for (have, extra) in [(true, &every), (false, &every_left_out)] {
                for (name, path) in extra {
                    if holds_path(&found, path) || holds_path(&left_out, path) {
                        continue;
                    }
                    let Ok(content) = py::read_text(path) else {
                        out.skipped(about, &format!("cannot read {name}"));
                        continue;
                    };
                    if !route_blocks(&content, routes)?.is_empty() {
                        let list = if have { &mut found } else { &mut left_out };
                        list.push((name.clone(), path.clone()));
                    }
                }
            }
        }
        // A file that can only be a test is noted; one that could be a route (`build/`,
        // `test_x.py`) is not verified.
        let is_test = |name: &str| {
            let mut parts: Vec<&str> = name.split('/').collect();
            let last = parts.pop().unwrap_or_default().to_lowercase();
            parts
                .iter()
                .any(|p| ["tests", "__tests__", "testdata"].contains(p))
                || TEST_FILES
                    .iter()
                    .filter(|t| **t != "test_*.py")
                    .any(|t| files::fnmatch(&last, t))
        };
        let tests: Vec<&str> = left_out
            .iter()
            .map(|(n, _)| n.as_str())
            .filter(|n| is_test(n))
            .collect();
        if !tests.is_empty() {
            let which = if routes.is_some() {
                "with routes"
            } else {
                "the handlers pattern also matches"
            };
            out.assumed(&[format!(
                "{control} ({named_element}): test files {which} were not asked for {sought}: {}",
                first_five(&tests)
            )]);
        }
        let mut without = Vec::new();
        for (name, path) in left_out.iter().filter(|(n, _)| !is_test(n)) {
            let lacks = match py::read_text(path) {
                Ok(content) => match &routes {
                    Some(routes) => {
                        let blocks = route_blocks(&content, routes)?;
                        if blocks.is_empty() {
                            holds(&content) != Some(true)
                        } else {
                            blocks
                                .iter()
                                .any(|(_, _, block)| holds(block) != Some(true))
                        }
                    }
                    None => holds(&content) != Some(true),
                },
                Err(_) => true,
            };
            if lacks {
                without.push(name.as_str());
            }
        }
        if !without.is_empty() {
            out.skipped(
                about,
                &format!(
                    "not counted as handlers, being test, build or hidden files, and without {sought}: {}",
                    first_five(&without)
                ),
            );
        }
        let narrowed = asked.handlers.is_some() || routes.is_some();
        if found.is_empty() && narrowed && (!problems.is_empty() || !without.is_empty()) {
            continue;
        }
        if found.is_empty() {
            let mut none = if routes.is_some() {
                format!("no route ({quoted}) found")
            } else {
                "no source files".to_string()
            };
            if routes.is_some() && !left_out.is_empty() {
                none += ", outside test, build and hidden files,";
            }
            out.skipped(about, &format!("{none} in {place}"));
            continue;
        }
        let each = if asked.handlers.is_some() {
            "each file of "
        } else {
            ""
        };
        let looked = if routes.is_some() {
            format!("each route ({quoted}) of ")
        } else {
            each.to_string()
        };
        out.assumed(&[format!(
            "{control} ({named_element}): looked for {sought} in {looked}{place}, as the design says"
        )]);
        if let Some(routes) = &routes {
            let mut seen = false;
            for (name, path) in &found {
                let Ok(content) = py::read_text(path) else {
                    out.skipped(about, &format!("cannot read {name}"));
                    continue;
                };
                let blocks = route_blocks(&content, routes)?;
                seen |= !blocks.is_empty();
                for (line, route, block) in &blocks {
                    match holds(block) {
                        Some(true) => {}
                        Some(false) => out.add_at(
                            about,
                            &format!("no {sought} for {route} in {name}:{line}"),
                            name,
                            Some(*line),
                        ),
                        None => out.add_at(about, &repo::gave_up(name), name, None),
                    }
                }
                if blocks.is_empty() && named.contains(path) {
                    match holds(&content) {
                        Some(true) => {}
                        Some(false) => {
                            out.add_at(about, &format!("no {sought} in {name}"), name, None);
                        }
                        None => out.add_at(about, &repo::gave_up(name), name, None),
                    }
                }
            }
            if !seen {
                let aside = if left_out.is_empty() {
                    ""
                } else {
                    ", outside test, build and hidden files,"
                };
                out.skipped(
                    about,
                    &format!("no route ({quoted}) found{aside} in {place}"),
                );
            }
            continue;
        }
        if asked.handlers.is_some() {
            for (name, path) in &found {
                match py::read_text(path).map(|content| holds(&content)) {
                    Ok(Some(true)) => {}
                    Ok(Some(false)) => {
                        out.add_at(about, &format!("no {sought} in {name}"), name, None);
                    }
                    Ok(None) => out.add_at(about, &repo::gave_up(name), name, None),
                    Err(_) => out.skipped(about, &format!("cannot read {name}")),
                }
            }
            continue;
        }
        let mut held = false;
        for (name, path) in &found {
            match py::read_text(path).map(|content| holds(&content)) {
                Ok(Some(true)) => {
                    held = true;
                    break;
                }
                Ok(Some(false)) => {}
                Ok(None) => out.add_at(about, &repo::gave_up(name), name, None),
                Err(_) => {
                    let base = path.file_name().unwrap_or_default().to_string_lossy();
                    out.skipped(about, &format!("cannot read {base}"));
                }
            }
        }
        if !held {
            out.add(about, &format!("no {sought} in {place}"));
        }
    }
    Ok(())
}
