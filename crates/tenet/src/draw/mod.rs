//! A design as a picture (`diagram.mjs`, `layout.mjs`, `shapes.mjs`, `kinds.mjs`). The marks, bands and notes of
//! `diagram.mjs` belong to the views and to `diff`'s pictures, which this build does not draw yet.

pub mod containment;
pub mod icons;
pub mod kinds;
pub mod layout;
pub mod rows;
pub mod shapes;

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use fancy_regex::{Captures, Regex};
use indexmap::IndexMap;
use serde_json::Value;

use crate::design::{js, truthy};
use kinds::{KINDS, kind_of};
use layout::{LayoutError, PlacedBox, PlacedLine, layout};
use shapes::{At, box_of, escape_xml, group, heading_of, n, sample, size_of, text_width};

const RED: &str = "#C0392B";
const GREEN: &str = "#1E7B34";
const LINE: &str = "#6B7280";
const AMBER: &str = "#8a6d00";
const MARGIN: f64 = 20.0;
const WRAP: usize = 110;
/// The rough width of an 11px sans-serif character.
const CHAR: f64 = 6.6;

#[derive(Debug, Clone, Copy, Default)]
pub struct Picture<'a> {
    /// Whether the checks ran.
    pub checked: bool,
    /// What the picture says when they found no error. `Some("")` says nothing.
    pub passed: Option<&'a str>,
    pub subtitle: Option<&'a str>,
    /// Parts outlined as failing besides those a finding names.
    pub failed: Option<&'a HashSet<String>>,
    /// The design that says what a finding's connection is called, where it is not the one drawn.
    pub labels: Option<&'a Value>,
    /// The design whose connections the list of controls counts.
    pub counted: Option<&'a Value>,
    /// Said where the pass would be.
    pub note: Option<&'a str>,
    /// Rows to place the parts in, in place of the layout engine. Such a picture has no groups.
    pub bands: Option<&'a [rows::Band]>,
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// A value as text, if it is one JavaScript would call true.
fn said(value: Option<&Value>) -> Option<String> {
    value.filter(|v| truthy(v)).map(js::text)
}

fn id_of(value: &Value) -> String {
    value.get("unique-id").map_or_else(String::new, js::text)
}

pub fn control_ids(element: &Value) -> Vec<String> {
    let domains = element.get("controls").and_then(Value::as_object);
    domains
        .into_iter()
        .flat_map(|domains| domains.values())
        .flat_map(|domain| match domain.get("requirements") {
            Some(Value::Array(items)) => items.iter().collect(),
            Some(other) => vec![other],
            None => Vec::new(),
        })
        .filter_map(|r| said(r.get("config").and_then(|c| c.get("control-id"))))
        .collect()
}

/// A line of the list under the picture, cut into rows of at most 110 UTF-16 units, at a space where there is one.
pub fn wrap_row(line: &str) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let space = |c: char| c.is_whitespace() && c != '\u{85}' || c == '\u{feff}';
    let breaks = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let mut rows = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        if breaks(chars[start]) {
            start += 1;
            continue;
        }
        let (mut end, mut units) = (start, 0);
        while end < chars.len() && !breaks(chars[end]) && units + chars[end].len_utf16() <= WRAP {
            units += chars[end].len_utf16();
            end += 1;
        }
        // The longest run followed by a space, which the row takes too, or by the end.
        let cut = (start + 1..=end)
            .rev()
            .find_map(|i| match chars.get(i) {
                None => Some(i),
                Some(&c) => space(c).then_some(i + 1),
            })
            .unwrap_or(end);
        rows.push(chars[start..cut].iter().collect());
        start = cut;
    }
    rows
}

pub(crate) fn svg_text(x: f64, y: f64, content: &str, attrs: &str, size: f64) -> String {
    text(x, y, content, attrs, size)
}

fn text(x: f64, y: f64, content: &str, attrs: &str, size: f64) -> String {
    format!(
        r#"<text x="{}" y="{}" font-family="sans-serif" font-size="{}" {attrs}>{}</text>"#,
        n(x),
        n(y),
        n(size),
        escape_xml(content)
    )
}

fn relationship_label(relationship: &Value) -> String {
    let connects = relationship
        .get("relationship-type")
        .and_then(|t| t.get("connects"))
        .filter(|c| truthy(c));
    let end = |c: &Value, name| {
        let node = c.get(name).and_then(|e| e.get("node"));
        node.map_or_else(|| "undefined".into(), js::text)
    };
    match connects {
        Some(c) => format!("{} → {}", end(c, "source"), end(c, "destination")),
        None => id_of(relationship),
    }
}

/// One line for each control on connections, naming whichever is fewer: those that have it or those that do not.
pub fn control_lines(arch: &Value) -> Vec<String> {
    let relationships = list(arch, "relationships");
    let connections: Vec<&Value> = relationships
        .iter()
        .filter(|r| {
            let kind = r.get("relationship-type");
            ["connects", "interacts"]
                .iter()
                .any(|name| kind.and_then(|k| k.get(name)).is_some_and(truthy))
        })
        .collect();
    let mut having: IndexMap<String, Vec<usize>> = IndexMap::new();
    for (i, r) in connections.iter().enumerate() {
        for id in control_ids(r) {
            let has = having.entry(id).or_default();
            if has.last() != Some(&i) {
                has.push(i);
            }
        }
    }
    // Two connections between the same parts are told apart by their protocol.
    let mut uses: HashMap<String, usize> = HashMap::new();
    for r in &connections {
        *uses.entry(relationship_label(r)).or_default() += 1;
    }
    let names = |which: &[usize]| {
        which
            .iter()
            .map(|&i| {
                let r = connections[i];
                let label = relationship_label(r);
                match said(r.get("protocol")) {
                    Some(protocol) if uses[&label] > 1 => format!("{label} ({protocol})"),
                    _ => label,
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let total = connections.len();
    let mut lines: Vec<String> = having
        .iter()
        .map(|(id, has)| {
            if has.len() == 1 {
                format!("{id}: {}", names(has))
            } else if has.len() == total {
                format!("{id}: all {total} connections")
            } else {
                let lacks: Vec<usize> = (0..total)
                    .filter(|i| has.binary_search(i).is_err())
                    .collect();
                let rest = if lacks.len() <= has.len() {
                    format!(", not {}", names(&lacks))
                } else {
                    format!(": {}", names(has))
                };
                format!("{id}: {} of {total} connections{rest}", has.len())
            }
        })
        .collect();
    lines.extend(
        relationships
            .iter()
            .filter(|r| containment::is_nested(r))
            .map(|r| (r, control_ids(r)))
            .filter(|(_, ids)| !ids.is_empty())
            .map(|(r, ids)| format!("{}: {}", relationship_label(r), ids.join(", "))),
    );
    lines
}

/// The box round a part that fails, a little outside its own edge.
fn outline(
    name: &str,
    id: &str,
    (x, y, width, height): (f64, f64, f64, f64),
    colour: &str,
) -> String {
    format!(
        r#"<rect class="tenet-{name}" data-for="{}" x="{}" y="{}" width="{}" height="{}" rx="9" fill="none" stroke="{colour}" stroke-width="3"/>"#,
        escape_xml(id),
        n(x - 3.0),
        n(y - 3.0),
        n(width + 6.0),
        n(height + 6.0)
    )
}

fn arrows() -> String {
    let markers: String = [("", LINE), ("-added", GREEN), ("-removed", RED)]
        .iter()
        .map(|(name, colour)| {
            format!(
                r#"<marker id="tenet-arrow{name}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L9 4.5L0 9z" fill="{colour}"/></marker>"#
            )
        })
        .collect();
    format!("<defs>{markers}</defs>")
}

fn line(placed: &PlacedLine) -> String {
    // The dashes upstream gives each sort of relationship.
    let dash = match placed.variant.as_str() {
        "interacts" => r#" stroke-dasharray="6 3""#,
        "deployed-in" => r#" stroke-dasharray="2 3""#,
        "composed-of" => r#" stroke-dasharray="8 2 2 2""#,
        _ => "",
    };
    let points: Vec<String> = placed
        .points
        .iter()
        .map(|&(x, y)| format!("{},{}", n(x), n(y)))
        .collect();
    let mut out = format!(
        r#"<polyline points="{}" fill="none" stroke="{LINE}" stroke-width="1.4"{dash} marker-end="url(#tenet-arrow)"/>"#,
        points.join(" ")
    );
    if let Some(label) = &placed.label {
        out.push_str(&format!(
            r##"<rect x="{}" y="{}" width="{}" height="{}" fill="#fff" fill-opacity="0.9"/>"##,
            n(label.x),
            n(label.y),
            n(label.width),
            n(label.height)
        ));
        out.push_str(&text(
            label.x + 3.0,
            label.y + 9.5,
            &label.text,
            r##"fill="#444444""##,
            9.5,
        ));
    }
    out
}

/// One thing the key explains.
enum Entry {
    Kind(&'static str, &'static str),
    Outside,
    Fails,
}

impl Entry {
    fn word(&self) -> &'static str {
        match self {
            Entry::Kind(_, word) => word,
            Entry::Outside => "Outside system",
            Entry::Fails => "Fails a check",
        }
    }

    fn draw(&self, x: f64, y: f64) -> String {
        match self {
            Entry::Kind(kind, _) => sample(Some(kind), false, x, y),
            Entry::Outside => sample(Some("system"), true, x, y),
            Entry::Fails => format!(
                r#"<rect x="{}" y="{}" width="34" height="22" rx="9" fill="none" stroke="{RED}" stroke-width="3"/>"#,
                n(x + 3.0 - 3.0),
                n(y + 3.0 - 3.0)
            ),
        }
    }
}

/// Samples and words for only what this picture uses.
fn key_entries(nodes: &[&Value], outlined: bool) -> Vec<Entry> {
    let picked: Vec<_> = nodes.iter().map(|node| kind_of(node)).collect();
    let mut entries: Vec<Entry> = KINDS
        .iter()
        .filter(|style| {
            picked
                .iter()
                .any(|p| p.kind == Some(style.kind) && !p.external)
        })
        .map(|style| Entry::Kind(style.kind, style.word))
        .collect();
    if picked.iter().any(|p| p.external) {
        entries.push(Entry::Outside);
    }
    if outlined {
        entries.push(Entry::Fails);
    }
    entries
}

/// The key, in rows no wider than `room`, and its height.
fn key_of(entries: &[Entry], top: f64, room: f64) -> (String, f64) {
    let (mut x, mut y) = (MARGIN, top);
    let mut parts = String::new();
    for entry in entries {
        let width = 42.0 + text_width(entry.word(), 11.0).ceil() + 22.0;
        if x > MARGIN && x + width > room {
            (x, y) = (MARGIN, y + 34.0);
        }
        parts.push_str(&entry.draw(x, y));
        parts.push_str(&text(
            x + 42.0,
            y + 15.0,
            entry.word(),
            r##"fill="#333333""##,
            11.0,
        ));
        x += width;
    }
    (
        format!(r#"<g class="tenet-key">{parts}</g><!--/key-->"#),
        y - top + 22.0,
    )
}

/// The architecture as SVG, with controls labelled, failures marked and results listed underneath.
pub fn picture(arch: &Value, findings: &[Value], options: &Picture) -> Result<String, LayoutError> {
    let nodes: HashMap<String, &Value> = list(arch, "nodes")
        .iter()
        .map(|node| (id_of(node), node))
        .collect();
    let errors: Vec<&Value> = findings
        .iter()
        .filter(|f| f["severity"] == "error")
        .collect();
    let mut failing: HashSet<&str> = errors
        .iter()
        .filter_map(|f| f["element"].as_str())
        .collect();
    failing.extend(options.failed.into_iter().flatten().map(String::as_str));
    let size = |node: &Value, is_group: bool| {
        let ids = control_ids(node);
        if is_group {
            heading_of(node, &ids)
        } else {
            size_of(node, &ids)
        }
    };
    let protocol = |r: &Value| {
        r.get("protocol")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let placed = match options.bands {
        Some(bands) => rows::place(arch, &|node| size(node, false), bands),
        None => layout(arch, &size, &protocol)?,
    };

    let (mut frames, mut titles, mut parts, mut outlines) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut any_failed = false;
    let node_of = |at: &PlacedBox| nodes.get(&at.id).copied().unwrap_or(&Value::Null);
    for at in &placed.boxes {
        let node = node_of(at);
        let failed = failing.contains(at.id.as_str());
        let ids = control_ids(node);
        let place = At {
            x: at.x,
            y: at.y,
            width: at.width,
            height: at.height,
            failed,
        };
        if at.group {
            let (frame, title) = group(node, &ids, place);
            frames.push(frame);
            titles.push(title);
        } else {
            parts.push(box_of(node, &ids, place));
        }
        if failed {
            any_failed = true;
            outlines.push(outline(
                "fail",
                &at.id,
                (at.x, at.y, at.width, at.height),
                RED,
            ));
        }
    }
    let lines: Vec<String> = placed.lines.iter().map(line).collect();

    let captions = placed.captions.iter().map(|(words, x, y)| {
        let attrs = r##"class="tenet-caption" font-weight="bold" fill="#555555" stroke="#fff" stroke-width="3" paint-order="stroke""##;
        text(*x, *y, words, attrs, 12.0)
    });
    let captions: Vec<String> = captions.collect();

    let mut rows: Vec<(String, &str, Option<&str>)> =
        control_lines(options.counted.unwrap_or(arch))
            .into_iter()
            .map(|row| (row, "#222222", None))
            .collect();
    let relationships: HashMap<String, &Value> =
        list(options.labels.unwrap_or(arch), "relationships")
            .iter()
            .map(|r| (id_of(r), r))
            .collect();
    for f in findings {
        let error = f["severity"] == "error";
        let element = said(f.get("element"));
        let place = f["element"]
            .as_str()
            .and_then(|id| relationships.get(id))
            .map(|r| relationship_label(r))
            .or(element);
        let words: Vec<String> = [
            Some(if error { "✖" } else { "⚠" }.to_string()),
            place.filter(|w| !w.is_empty()).map(|w| format!("{w}:")),
            said(f.get("control")),
            said(f.get("message")),
        ]
        .into_iter()
        .flatten()
        .collect();
        rows.push((words.join(" "), if error { RED } else { AMBER }, None));
    }
    let passed = options.passed.unwrap_or("All design checks pass");
    if !options.checked {
        rows.push(("Design not checked".into(), AMBER, None));
    } else if let Some(note) = options.note.filter(|note| !note.is_empty()) {
        rows.push((note.into(), RED, None));
    } else if errors.is_empty() && !passed.is_empty() {
        rows.push((format!("✔ {passed}"), GREEN, Some("tenet-pass")));
    }
    let wrapped: Vec<(String, &str, Option<&str>)> = rows
        .iter()
        .flat_map(|(row, colour, name)| {
            wrap_row(row)
                .into_iter()
                .map(move |part| (part, *colour, *name))
        })
        .collect();

    let title = arch
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty());
    let mut heading = Vec::new();
    let mut top = 16.0;
    if let Some(title) = title {
        let attrs = r##"class="tenet-title" font-weight="bold" fill="#111111""##;
        heading.push(text(MARGIN, top + 14.0, title, attrs, 19.0));
        top += 26.0;
    }
    if let Some(subtitle) = options.subtitle.filter(|s| !s.is_empty()) {
        let attrs = r##"class="tenet-subtitle" fill="#555555""##;
        heading.push(text(MARGIN, top + 10.0, subtitle, attrs, 12.0));
        top += 20.0;
    }
    if !heading.is_empty() {
        top += 14.0;
    }

    let titled = title.map_or(0.0, |t| text_width(t, 19.0 * 1.08) + 2.0 * MARGIN);
    let width = wrapped
        .iter()
        .map(|(part, ..)| part.encode_utf16().count() as f64 * CHAR + 24.0)
        .fold(
            400f64.max(placed.width + 2.0 * MARGIN).max(titled),
            f64::max,
        )
        .ceil();
    let drawn: Vec<&Value> = placed
        .boxes
        .iter()
        .filter(|b| !b.group)
        .map(node_of)
        .collect();
    let entries = key_entries(&drawn, any_failed);
    let mut bottom = top + placed.height + 20.0;
    let key = (!entries.is_empty()).then(|| key_of(&entries, bottom, width - MARGIN));
    if let Some((_, height)) = &key {
        bottom += height + 12.0;
    }
    let height = bottom + wrapped.len() as f64 * 16.0 + 12.0;

    let (width, height) = (n(width), n(height));
    let mut out = vec![
        format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">"#
        ),
        arrows(),
        r##"<rect width="100%" height="100%" fill="#fff"/>"##.into(),
    ];
    out.extend(heading);
    out.push(format!(
        r#"<g transform="translate({} {})">"#,
        n(MARGIN),
        n(top)
    ));
    // Frames under the lines, titles over them, so no line crosses a title.
    for layer in [frames, lines, parts, titles, outlines, captions] {
        out.extend(layer);
    }
    out.push("</g>".into());
    out.extend(key.map(|(svg, _)| svg));
    out.extend(wrapped.iter().enumerate().map(|(i, (part, colour, name))| {
        let class = name.map_or_else(String::new, |name| format!(r#" class="{name}""#));
        let attrs = format!(r#"fill="{colour}"{class}"#);
        text(MARGIN, bottom + 12.0 + i as f64 * 16.0, part, &attrs, 11.0)
    }));
    out.push("</svg>".into());
    Ok(out.join("\n"))
}

fn fixed(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

/// Lay an error banner over the last good picture, or make a picture of the banner alone.
pub fn with_banner(svg: Option<&str>, lines: &[String]) -> String {
    static BANNER: LazyLock<Regex> =
        LazyLock::new(|| fixed(r"<!--tenet-banner-->[\s\S]*?<!--/tenet-banner-->\n?"));
    static PASS: LazyLock<Regex> =
        LazyLock::new(|| fixed(r#"<text [^>]*class="tenet-pass"[^>]*>[^<]*</text>\n?"#));
    static SIZE: LazyLock<Regex> = LazyLock::new(|| {
        fixed(r#"^<svg[^>]*? width="([\d.]+)" height="([\d.]+)"(?: viewBox="[^"]*")?"#)
    });
    static END: LazyLock<Regex> = LazyLock::new(|| fixed(r"</svg>\s*\z"));

    let rows: Vec<String> = lines.iter().flat_map(|line| wrap_row(line)).collect();
    let height = rows.len() as f64 * 16.0 + 12.0;
    let width = rows
        .iter()
        .map(|r| r.encode_utf16().count() as f64 * CHAR + 24.0)
        .fold(400.0, f64::max);
    let base = match svg {
        Some(svg) => PASS.replace_all(&BANNER.replace(svg, ""), "").into_owned(),
        None => format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\">\n</svg>",
            n(width),
            n(height)
        ),
    };
    // An existing picture may be too small to show the message.
    let base = SIZE.replace(&base, |found: &Captures<str>| {
        let number = |i: usize| found[i].parse::<f64>().unwrap_or(0.0);
        let (wide, tall) = (n(width.max(number(1))), n(height.max(number(2))));
        let root = &found[0];
        let kept = root.find(" width=\"").map_or(root, |at| &root[..at]);
        format!(r#"{kept} width="{wide}" height="{tall}" viewBox="0 0 {wide} {tall}""#)
    });
    let texts: String = rows
        .iter()
        .enumerate()
        .map(|(i, row)| text(12.0, 18.0 + i as f64 * 16.0, row, r##"fill="#fff""##, 11.0))
        .collect();
    let banner = format!(
        r#"<!--tenet-banner--><g class="tenet-banner"><rect width="100%" height="{}" fill="{RED}"/>{texts}</g><!--/tenet-banner-->"#,
        n(height)
    );
    END.replace(&base, |_: &Captures<str>| format!("{banner}\n</svg>"))
        .into_owned()
}
