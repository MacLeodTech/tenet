//! Finding and matching files as Python 3.13 and later do: `Path.glob`, `PurePath.match`,
//! `fnmatch.fnmatchcase` and `os.walk`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Windows matches names whatever their case.
const ANY_CASE: bool = cfg!(windows);

/// `fnmatch.fnmatchcase`: `*`, `?` and `[...]`, over one name.
pub fn fnmatch(name: &str, pattern: &str) -> bool {
    let name: Vec<char> = name.chars().collect();
    let pattern: Vec<char> = pattern.chars().collect();
    let (mut n, mut p) = (0, 0);
    // Where to go on from when what follows the last `*` does not fit.
    let mut star = None;
    loop {
        let step = match pattern.get(p) {
            Some('*') => {
                p += 1;
                star = Some((n, p));
                continue;
            }
            Some(_) if n == name.len() => None,
            Some('?') => Some(p + 1),
            Some('[') => match class(&pattern, p + 1) {
                Some((holds, after)) => holds(name[n]).then_some(after),
                None => (name[n] == '[').then_some(p + 1),
            },
            Some(&c) => (name[n] == c).then_some(p + 1),
            None if n == name.len() => return true,
            None => None,
        };
        match (step, star) {
            (Some(next), _) => {
                n += 1;
                p = next;
            }
            (None, Some((from, after))) if from < name.len() => {
                star = Some((from + 1, after));
                n = from + 1;
                p = after;
            }
            _ => return false,
        }
    }
}

/// The class that opens before `at`: what it holds, and where the pattern goes on. None if it is
/// never closed, so the `[` is itself.
#[allow(clippy::type_complexity)]
fn class(pattern: &[char], at: usize) -> Option<(impl Fn(char) -> bool + '_, usize)> {
    let negated = pattern.get(at) == Some(&'!');
    let start = at + usize::from(negated);
    let first = start + usize::from(pattern.get(start) == Some(&']'));
    let end = first + pattern.get(first..)?.iter().position(|c| *c == ']')?;
    let body = &pattern[start..end];
    let holds = move |c: char| {
        let mut i = 0;
        let mut inside = false;
        while i < body.len() {
            if i + 2 < body.len() && body[i + 1] == '-' {
                inside |= (body[i]..=body[i + 2]).contains(&c);
                i += 3;
            } else {
                inside |= body[i] == c;
                i += 1;
            }
        }
        inside != negated
    };
    Some((holds, end + 1))
}

fn fits(name: &str, pattern: &str) -> bool {
    if ANY_CASE {
        fnmatch(&name.to_lowercase(), &pattern.to_lowercase())
    } else {
        fnmatch(name, pattern)
    }
}

fn parts(path: &str) -> Vec<&str> {
    path.split(|c| c == '/' || (cfg!(windows) && c == '\\'))
        .filter(|part| !part.is_empty() && *part != ".")
        .collect()
}

fn anchored(pattern: &str) -> bool {
    pattern.starts_with('/')
        || Path::new(pattern).has_root()
        || (cfg!(windows) && pattern.contains(':'))
}

/// `PurePath(rel).match(pattern)`, for a relative path: from the right, and `**` is as `*`.
pub fn matches(rel: &str, pattern: &str) -> Result<bool, String> {
    if anchored(pattern) {
        return Ok(false);
    }
    let (rel, wanted) = (parts(rel), parts(pattern));
    if wanted.is_empty() {
        return Err("empty pattern".into());
    }
    Ok(rel.len() >= wanted.len()
        && rel
            .iter()
            .rev()
            .zip(wanted.iter().rev())
            .all(|(name, pattern)| fits(name, pattern)))
}

/// The entries of a folder by name. An entry that cannot be read is left out.
fn entries(dir: &Path) -> std::io::Result<Vec<(OsString, std::fs::FileType)>> {
    let mut found: Vec<_> = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter_map(|e| Some((e.file_name(), e.file_type().ok()?)))
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(found)
}

fn select(dir: PathBuf, wanted: &[&str], dirs_only: bool, out: &mut Vec<PathBuf>) {
    let Some((&part, rest)) = wanted.split_first() else {
        out.push(dir);
        return;
    };
    if part == "**" {
        let rest = &rest[rest.iter().take_while(|p| **p == "**").count()..];
        recurse(dir, rest, dirs_only, out);
    } else if part != ".." && part.contains(['*', '?', '[']) {
        for (name, _) in entries(&dir).unwrap_or_default() {
            if part == "*" || fits(&name.to_string_lossy(), part) {
                let path = dir.join(name);
                if rest.is_empty() && !dirs_only {
                    out.push(path);
                } else if path.is_dir() {
                    select(path, rest, dirs_only, out);
                }
            }
        }
    } else {
        // Taken as written; whether it is there is asked at the end.
        let path = dir.join(part);
        if !rest.is_empty() {
            select(path, rest, dirs_only, out);
        } else if (dirs_only && path.is_dir()) || (!dirs_only && path.symlink_metadata().is_ok()) {
            out.push(path);
        }
    }
}

/// `**`: this folder and every folder in it, never through a link. Without anything after it, the
/// files too.
fn recurse(dir: PathBuf, rest: &[&str], dirs_only: bool, out: &mut Vec<PathBuf>) {
    let everything = rest.is_empty() && !dirs_only;
    let mut stack = vec![dir.clone()];
    if !rest.is_empty() {
        select(dir, rest, dirs_only, out);
    } else if dir.is_dir() {
        out.push(dir);
    }
    while let Some(folder) = stack.pop() {
        for (name, kind) in entries(&folder).unwrap_or_default() {
            let path = folder.join(name);
            if everything {
                out.push(path.clone());
            } else if kind.is_dir() {
                select(path.clone(), rest, dirs_only, out);
            }
            if kind.is_dir() {
                stack.push(path);
            }
        }
    }
}

/// `sorted(root.glob(pattern))`.
pub fn glob(root: &Path, pattern: &str) -> Result<Vec<PathBuf>, String> {
    if anchored(pattern) {
        return Err("Non-relative patterns are unsupported".into());
    }
    let wanted = parts(pattern);
    if wanted.is_empty() {
        return Err(format!(
            "Unacceptable pattern: {}",
            super::repr_str(pattern)
        ));
    }
    let mut out = Vec::new();
    let dirs_only = pattern.ends_with('/') || (cfg!(windows) && pattern.ends_with('\\'));
    select(root.to_path_buf(), &wanted, dirs_only, &mut out);
    out.sort_by_cached_key(|path| {
        path.components()
            .map(|c| {
                let name = c.as_os_str().to_string_lossy();
                if ANY_CASE {
                    name.to_lowercase()
                } else {
                    name.into_owned()
                }
            })
            .collect::<Vec<_>>()
    });
    out.dedup();
    Ok(out)
}

/// What `walk` gives for each folder.
pub type Visit<'a> = dyn FnMut(&Path, &mut Vec<OsString>, Vec<OsString>) + 'a;

/// `os.walk(top)`, names in order: `visit` gets each folder, its folders (a link to one among
/// them) and its other entries, and may take folders out to leave them alone. Links are not gone
/// into. `failed` gets each folder that cannot be listed.
pub fn walk(top: &Path, visit: &mut Visit, failed: &mut dyn FnMut(&Path)) {
    let mut stack = vec![top.to_path_buf()];
    while let Some(folder) = stack.pop() {
        let Ok(found) = entries(&folder) else {
            failed(&folder);
            continue;
        };
        let (mut dirs, mut names) = (Vec::new(), Vec::new());
        for (name, kind) in found {
            if kind.is_dir() || (kind.is_symlink() && folder.join(&name).is_dir()) {
                dirs.push(name);
            } else {
                names.push(name);
            }
        }
        visit(&folder, &mut dirs, names);
        stack.extend(
            dirs.iter()
                .rev()
                .map(|name| folder.join(name))
                .filter(|path| !path.is_symlink()),
        );
    }
}
