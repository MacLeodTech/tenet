//! Accepted findings (`accepted.mjs`): a design may accept a line that a check reports. Only a repository check
//! applies them; every run says which entries it cannot use.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use serde_json::{Value, json};

use super::waivers::{dated, filled, finding};
use crate::design::yaml::{self, Document, Step};
use crate::design::{js, resolve, truthy};
use crate::draw::shapes::is_space;
use crate::py;

const FIELDS: [&str; 6] = [
    "file",
    "control",
    "quote",
    "reason",
    "approved-by",
    "expires",
];

/// Where the findings and the design are.
pub struct Places<'a> {
    pub repo: &'a Path,
    pub design: &'a Path,
    /// The design as it is written.
    pub text: &'a str,
}

/// Why an accepted entry cannot be used, or nothing.
fn unusable(entry: &Value) -> Option<String> {
    let Some(map) = entry.as_object() else {
        return Some("an accepted entry is a map".into());
    };
    if let Some(extra) = map.keys().find(|key| !FIELDS.contains(&key.as_str())) {
        return Some(format!("an accepted entry has no key called '{extra}'"));
    }
    if let Some(missing) = FIELDS.iter().find(|key| !filled(map, key)) {
        return Some(format!("an accepted entry needs \"{missing}\""));
    }
    dated(map)
}

/// What is said about a list, so a bad entry is seen whether or not it is applied.
pub fn problems(list: &Value) -> Vec<Value> {
    let entries = list.as_array().into_iter().flatten().enumerate();
    entries
        .filter_map(|(i, entry)| {
            let why = unusable(entry)?;
            let message = format!("acceptance ignored (entry {}): {why}", i + 1);
            Some(finding(
                "warning",
                "scan",
                Value::Null,
                Value::Null,
                message,
            ))
        })
        .collect()
}

/// A usable entry.
struct Entry<'a> {
    file: &'a str,
    control: &'a str,
    quote: &'a str,
    reason: &'a str,
    by: &'a str,
    expires: &'a str,
}

impl<'a> Entry<'a> {
    fn new(entry: &'a Value) -> Option<Self> {
        if unusable(entry).is_some() {
            return None;
        }
        let text = |key: &str| entry[key].as_str().unwrap_or_default();
        Some(Entry {
            file: text("file"),
            control: text("control"),
            quote: trimmed(text("quote")),
            reason: text("reason"),
            by: text("approved-by"),
            expires: text("expires"),
        })
    }
}

fn trimmed(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// A line without the dash of a list and the comma of a flow map.
fn bare(line: &str) -> &str {
    let line = trimmed(line);
    let line = match line.strip_prefix('-') {
        Some(rest) if rest.starts_with(is_space) => rest.trim_start_matches(is_space),
        _ => line,
    };
    line.strip_suffix(',').unwrap_or(line)
}

/// For each entry of the design's list: the numbers of the design's lines that hold its quote and nothing else,
/// and the quote as it is written. A list given by an alias is written nowhere, and an entry given by one has no
/// quote of its own.
fn quote_lines<'t>(
    doc: &Document,
    text: &'t str,
    entries: &[Option<Entry>],
) -> (Vec<Vec<usize>>, Vec<&'t str>) {
    if !doc.is_list(&[Step::Key("accepted")]) {
        return Default::default();
    }
    let lines: Vec<&str> = py::lines(text).collect();
    // How many lines there are up to and with the one this byte starts.
    let number = |upto: usize| {
        let before = &text[..upto];
        let ends = py::lines(&format!("{before}.")).count();
        ends.max(1)
    };
    let mut quoted = Vec::new();
    let mut written = Vec::new();
    for (i, entry) in entries.iter().enumerate() {
        let span = doc.span(&[Step::Key("accepted"), Step::Index(i), Step::Key("quote")]);
        let mut found = Vec::new();
        let slice = span.map_or("", |(start, end)| &text[start..end]);
        if let (Some((start, end)), Some(entry)) = (span, entry) {
            let alone = [entry.quote.to_string(), format!("quote: {slice}")];
            let last = text[..end].char_indices().next_back().map_or(0, |c| c.0);
            for n in number(start)..=number(last) {
                let line = n.checked_sub(1).and_then(|n| lines.get(n));
                if line.is_some_and(|line| alone.iter().any(|a| a == bare(line))) {
                    found.push(n);
                }
            }
        }
        quoted.push(found);
        written.push(slice);
    }
    (quoted, written)
}

/// The lines of a file of the repository; none for one that is not in it.
fn lines_in(root: &Path, file: &str) -> Vec<String> {
    let read = || {
        let at = resolve(root, Path::new(file)).canonicalize().ok()?;
        // Today's tool finds nothing to be in the root of a disk.
        if !at.starts_with(root) || at == root || root.parent().is_none() {
            return None;
        }
        let bytes = std::fs::read(at).ok()?;
        Some(
            py::lines(&String::from_utf8_lossy(&bytes))
                .map(str::to_string)
                .collect(),
        )
    };
    read().unwrap_or_default()
}

/// `path.relative`, with `/` between its parts.
fn relative(root: &Path, file: &Path) -> String {
    let root: Vec<Component> = root.components().collect();
    let file: Vec<Component> = file.components().collect();
    let shared = root.iter().zip(&file).take_while(|(a, b)| a == b).count();
    let up = root[shared..].iter().map(|_| PathBuf::from(".."));
    let down = file[shared..].iter().map(|c| PathBuf::from(c.as_os_str()));
    let parts: Vec<String> = up
        .chain(down)
        .map(|part| part.to_string_lossy().into_owned())
        .collect();
    parts.join("/")
}

/// A finding that an entry can accept: an error of a check, on a line.
fn eligible(f: &Value) -> bool {
    f["source"] == "enforce" && f["severity"] == "error" && truthy(&f["file"]) && truthy(&f["line"])
}

fn noted(mut f: Value, entry: &Entry) -> Value {
    let message = format!(
        "{} (accepted by {} until {}: {})",
        js::text(&f["message"]),
        entry.by,
        entry.expires,
        entry.reason
    );
    f["severity"] = "info".into();
    f["message"] = message.into();
    f
}

fn added(mut f: Value, said: &str) -> Value {
    f["message"] = format!("{} ({said})", js::text(&f["message"])).into();
    f
}

/// Turns into a note each check finding on a line the design accepts: the same file, control and whole line, not
/// expired. One entry accepts one line, so a second identical line is still an error. An entry's quote in the design
/// file is that same line, so it is accepted with it, but only when the entry accepted a line elsewhere.
pub fn apply(
    findings: Vec<Value>,
    accepted: &Value,
    today: &str,
    places: &Places,
) -> Result<Vec<Value>, String> {
    let entries: Vec<Option<Entry>> = accepted
        .as_array()
        .into_iter()
        .flatten()
        .map(Entry::new)
        .collect();
    if entries.iter().all(Option::is_none) {
        return Ok(findings);
    }
    let real = |path: &Path| {
        path.canonicalize()
            .map_err(|e| format!("{}: {e}", path.display()))
    };
    let root = real(places.repo)?;
    let own = relative(&root, &real(places.design)?);
    let doc = yaml::parse(places.text).map_err(|e| e.message)?;
    let (quoted, written) = quote_lines(&doc, places.text, &entries);

    let mut read: HashMap<String, Vec<String>> = HashMap::new();
    let mut line_of = |f: &Value| -> Option<String> {
        let file = f["file"].as_str()?;
        let at = f["line"].as_u64().and_then(|n| n.checked_sub(1))?;
        let lines = read
            .entry(file.to_string())
            .or_insert_with(|| lines_in(&root, file));
        let line = lines.get(usize::try_from(at).ok()?)?;
        Some(trimmed(line).to_string())
    };
    // "file:line:control" to its entry, as one line may be reported for several parts.
    let mut claimed: HashMap<String, usize> = HashMap::new();
    let mut used: Vec<usize> = Vec::new();
    let mut taken = HashSet::new();

    let first: Vec<Value> = findings
        .into_iter()
        .map(|f| {
            if !eligible(&f) || f["file"] == own.as_str() {
                return f;
            }
            let place = json!([f["file"], f["line"], f["control"]]).to_string();
            let line = line_of(&f);
            let covers = |e: &Entry| {
                f["file"] == e.file && f["control"] == e.control && line.as_deref() == Some(e.quote)
            };
            let free = |(i, e): (usize, &Option<Entry>)| {
                let e = e.as_ref()?;
                (!taken.contains(&i) && covers(e) && e.expires >= today).then_some(i)
            };
            let at = claimed
                .get(&place)
                .copied()
                .or_else(|| entries.iter().enumerate().find_map(free));
            let Some((at, entry)) = at.and_then(|at| Some((at, entries[at].as_ref()?))) else {
                let old = entries
                    .iter()
                    .flatten()
                    .find(|e| covers(e) && e.expires < today);
                return match old {
                    Some(old) => added(f, &format!("acceptance expired on {}", old.expires)),
                    None => f,
                };
            };
            if taken.insert(at) {
                used.push(at);
            }
            claimed.insert(place, at);
            noted(f, entry)
        })
        .collect();

    let design: Vec<&str> = py::lines(places.text).collect();
    Ok(first
        .into_iter()
        .map(|f| {
            if !eligible(&f) || f["file"] != own.as_str() {
                return f;
            }
            let line = f["line"].as_u64().and_then(|n| usize::try_from(n).ok());
            let Some(line) = line else { return f };
            let same: Vec<(usize, &Entry)> = used
                .iter()
                .filter_map(|&i| Some((i, entries[i].as_ref()?)))
                .filter(|(_, e)| f["control"] == e.control)
                .collect();
            let holds = |quote: &str| {
                entries.iter().zip(&quoted).any(|(e, lines)| {
                    lines.contains(&line)
                        && e.as_ref()
                            .is_some_and(|e| f["control"] == e.control && e.quote == quote)
                })
            };
            if let Some((_, entry)) = same.iter().find(|(_, e)| holds(e.quote)) {
                return noted(f, entry);
            }
            let text = line.checked_sub(1).and_then(|n| design.get(n));
            let near = same.iter().any(|(i, _)| {
                let quote = written.get(*i);
                text.zip(quote).is_some_and(|(t, q)| t.contains(q))
            });
            if near {
                added(f, "to accept a quote here, give `quote:` a line of its own")
            } else {
                f
            }
        })
        .collect())
}
