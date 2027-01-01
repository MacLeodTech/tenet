//! Findings on their way out (`report.mjs` and `text.mjs`): text from a design or a repository must stay text
//! wherever it is written.

use std::sync::LazyLock;

use fancy_regex::{Captures, Regex};
use serde_json::Value;

use crate::design::{js, truthy};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Style {
    Text,
    Json,
    Markdown,
}

fn fixed(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

/// One line that cannot move the cursor. A character that cannot be seen, such as one that reorders what follows,
/// is named, so a reader is not shown something other than what was written.
pub fn printable(text: &str) -> String {
    static CONTROL: LazyLock<Regex> =
        LazyLock::new(|| fixed(r"[\x00-\x1f\x7f-\x9f\x{2028}\x{2029}]+"));
    static UNSEEN: LazyLock<Regex> = LazyLock::new(|| fixed(r"\p{Cf}"));
    let text = CONTROL.replace_all(text, " ");
    UNSEEN
        .replace_all(&text, |found: &Captures<str>| {
            let c = found[0].chars().next().unwrap_or_default();
            let at = found.get(0).map_or(0, |m| m.start());
            // A joiner between two letters outside ASCII is how some scripts and emoji are spelled.
            let beside = [
                text[..at].chars().next_back(),
                text[at + c.len_utf8()..].chars().next(),
            ];
            if matches!(c, '\u{200C}' | '\u{200D}')
                && beside.iter().all(|n| n.is_some_and(|n| !n.is_ascii()))
            {
                c.to_string()
            } else {
                format!("[U+{:04X}]", u32::from(c))
            }
        })
        .into_owned()
}

/// A line for a terminal, which may be a build server's log: there "::" at the start and "##[" are commands.
pub fn terminal(text: &str) -> String {
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| fixed(r"^(\s*)::"));
    COMMAND
        .replace(&printable(text), "${1}: :")
        .replace("##[", "## [")
}

/// A message of several lines for a terminal.
pub fn lines(text: &str) -> String {
    static BREAK: LazyLock<Regex> = LazyLock::new(|| fixed(r"\r\n|\r|\n"));
    let parts: Vec<String> = BREAK
        .split(text)
        .map(|part| terminal(part.expect("a fixed pattern")))
        .collect();
    parts.join("\n")
}

/// Text for Markdown: no link, image, HTML, entity or styling of its own. An underscore inside a word is not
/// emphasis, and file names are full of them.
pub fn markdown(text: &str) -> String {
    static MARK: LazyLock<Regex> = LazyLock::new(|| fixed(r"[\\`*_\[\]<>|~&]"));
    let escaped = MARK.replace_all(&printable(text), r"\${0}").into_owned();
    // Not a pattern that looks behind: one gives up, and stops the program, on a long enough name.
    let word = |c: Option<&u8>| c.is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_');
    let bytes = escaped.as_bytes();
    let mut out = String::with_capacity(escaped.len());
    let mut from = 0;
    for (at, _) in escaped.match_indices("\\_") {
        if at > 0 && word(bytes.get(at - 1)) && word(bytes.get(at + 2)) {
            out.push_str(&escaped[from..at]);
            from = at + 1;
        }
    }
    out.push_str(&escaped[from..]);
    out
}

/// `String(value ?? '')`.
fn shown(value: &Value) -> String {
    if value.is_null() {
        String::new()
    } else {
        js::text(value)
    }
}

fn place(finding: &Value) -> String {
    let file = &finding["file"];
    if !truthy(file) {
        return String::new();
    }
    match &finding["line"] {
        line if truthy(line) => format!("{}:{}", shown(file), shown(line)),
        _ => shown(file),
    }
}

pub fn format(findings: &[Value], style: Style) -> String {
    if style == Style::Json {
        return js::pretty(&Value::Array(findings.to_vec()));
    }
    if findings.is_empty() {
        return "No problems found".into();
    }
    if style == Style::Markdown {
        let mut out = vec![
            "| Severity | Element | Control | Finding | Where |".to_string(),
            "|---|---|---|---|---|".to_string(),
        ];
        out.extend(findings.iter().map(|f| {
            let cells = [
                shown(&f["severity"]),
                shown(&f["element"]),
                shown(&f["control"]),
                shown(&f["message"]),
                place(f),
            ];
            let cells: Vec<String> = cells.iter().map(|c| markdown(c)).collect();
            format!("| {} |", cells.join(" | "))
        }));
        return out.join("\n");
    }
    let rows: Vec<String> = findings
        .iter()
        .map(|f| {
            let severity = shown(&f["severity"]).to_uppercase();
            let place = place(f);
            let cells = [
                Some(format!("{severity:<7}")),
                Some(&f["element"]).filter(|v| truthy(v)).map(shown),
                Some(&f["control"]).filter(|v| truthy(v)).map(shown),
                Some(&f["message"]).filter(|v| truthy(v)).map(shown),
                (!place.is_empty()).then(|| format!("({place})")),
            ];
            let cells: Vec<String> = cells.into_iter().flatten().map(|c| terminal(&c)).collect();
            cells.join("  ")
        })
        .collect();
    rows.join("\n")
}
