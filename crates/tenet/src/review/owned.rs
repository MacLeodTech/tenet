//! Which of the files beside a design tenet wrote itself. Each carries a marker, so that somebody else's file of
//! the same name is never written over or removed.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

use crate::draw::with_banner;
use crate::write;

/// The name of a design's picture without `.svg`: what every file beside it starts with.
pub(super) fn stem(file: &Path) -> String {
    let picture = write::beside(file, ".svg");
    let name = picture.file_name().unwrap_or_default().to_string_lossy();
    name.strip_suffix(".svg").unwrap_or(&name).to_string()
}

/// Whether a list may be written over: one that is not there, a link, or one that starts with our marker.
pub(super) fn ours(path: &Path, marker: &str) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(_) => true,
        Ok(found) if found.file_type().is_symlink() => true,
        Ok(_) => std::fs::read(path).is_ok_and(|bytes| bytes.starts_with(marker.as_bytes())),
    }
}

/// A list of ours that is there, and no link.
pub(super) fn there(path: &Path, marker: &str) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|found| !found.file_type().is_symlink())
        && ours(path, marker)
}

pub(super) fn left_alone(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    format!("{name} was not written by tenet, so it was left alone; rename it")
}

pub(super) fn remove(path: &Path) -> Result<(), String> {
    std::fs::remove_file(path).map_err(|e| format!("cannot remove {}: {e}", path.display()))
}

/// One kind of picture a design has a set of, one for each thing it shows.
pub(super) struct Kind {
    /// What follows the design's name in the file's.
    pub infix: &'static str,
    /// What stands between that and the thing's own key.
    pub separator: char,
    /// What the marker in the file is called.
    pub tag: &'static str,
}

/// What `encodeURIComponent` leaves as it is, less `-`, which could end the comment the marker stands in.
const MARKED: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// A name as a marker writes it.
pub(super) fn encoded(text: &str) -> String {
    utf8_percent_encode(text, MARKED).to_string()
}

/// Written into each picture: whose it is, so a copy or another design's is never taken for it.
fn marker(file: &Path, key: &str, kind: &Kind) -> String {
    format!(
        "<!--{} {} {}-->",
        kind.tag,
        encoded(&stem(file)),
        encoded(key)
    )
}

fn path_of(file: &Path, key: &str, kind: &Kind) -> PathBuf {
    let key = match key {
        "" => String::new(),
        key => format!("{}{key}", kind.separator),
    };
    write::beside(file, &format!("{}{key}.svg", kind.infix))
}

/// The pictures of a kind that tenet wrote itself: each with its key and what it holds.
fn owned(file: &Path, kind: &Kind) -> Result<Vec<(PathBuf, String, String)>, String> {
    let folder = file
        .parent()
        .filter(|f| !f.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let prefix = format!("{}{}", stem(file), kind.infix);
    let whole = format!("{prefix}.svg");
    let cannot = |e| format!("cannot read {}: {e}", folder.display());
    let mut found = Vec::new();
    for entry in std::fs::read_dir(folder).map_err(cannot)? {
        let entry = entry.map_err(cannot)?;
        // A link is no file here: it is replaced when written over, and never read.
        if !entry.file_type().map_err(cannot)?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(rest) = name.strip_prefix(&prefix) else {
            continue;
        };
        let Some(inner) = rest.strip_suffix(".svg") else {
            continue;
        };
        if name != whole && !inner.starts_with(kind.separator) {
            continue;
        }
        let mut letters = inner.chars();
        letters.next();
        let key = letters.as_str().to_string();
        let path = file.with_file_name(name);
        // Unreadable, so not shown to be ours.
        let Ok(text) = std::fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&text).into_owned();
        if text.contains(&marker(file, &key, kind)) {
            found.push((path, key, text));
        }
    }
    Ok(found)
}

/// The marker goes last in the picture.
pub(super) fn marked(svg: &str, marker: &str) -> String {
    let body = svg.trim_end_matches(crate::draw::shapes::is_space);
    match body.strip_suffix("</svg>") {
        Some(body) => format!("{body}{marker}\n</svg>\n"),
        None => svg.to_string(),
    }
}

/// Write the pictures wanted of one kind, and remove those of ours no longer wanted.
pub(super) fn write_set(
    file: &Path,
    kind: &Kind,
    wanted: Vec<(String, String)>,
) -> Result<(), String> {
    let mine = owned(file, kind)?;
    for (path, key, _) in &mine {
        if !wanted.iter().any(|(k, _)| k == key) {
            remove(path)?;
        }
    }
    let mut failed = Ok(());
    for (key, svg) in wanted {
        let path = path_of(file, &key, kind);
        let found = std::fs::symlink_metadata(&path);
        let theirs = found.is_ok_and(|found| !found.file_type().is_symlink())
            && !mine.iter().any(|(own, ..)| *own == path);
        let written = if theirs {
            Err(left_alone(&path))
        } else {
            let marked = marked(&svg, &marker(file, &key, kind));
            write::named(&path, marked.as_bytes())
        };
        failed = failed.and(written);
    }
    failed
}

/// Say on the existing pictures of a kind that they are out of date.
pub(super) fn stale_set(file: &Path, kind: &Kind, lines: &[String]) -> Result<(), String> {
    for (path, key, text) in owned(file, kind)? {
        let marker = marker(file, &key, kind);
        let clean = text.replacen(&format!("{marker}\n"), "", 1);
        let bannered = with_banner(Some(&clean), lines);
        write::named(&path, marked(&bannered, &marker).as_bytes())?;
    }
    Ok(())
}

/// A file name ending for each thing: two never share one, even where only case would tell them apart.
pub(super) fn keys(names: Vec<String>) -> Vec<String> {
    let mut taken = HashSet::new();
    names
        .into_iter()
        .map(|base| {
            let mut key = base.clone();
            let mut number = 2;
            while taken.contains(&key.to_lowercase()) {
                key = format!("{base}-{number}");
                number += 1;
            }
            taken.insert(key.to_lowercase());
            key
        })
        .collect()
}
