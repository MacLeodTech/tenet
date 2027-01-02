//! One box of a picture (`shapes.mjs`): its shape, icon and words, and the size that holds them.

use serde_json::Value;

use super::icons;
use super::kinds::{Shape, Style, kind_of, style};
use crate::design::js;

const INK: &str = "#1C1C1C";
const GREY: &str = "#555555";
const PLAIN: Style = Style {
    kind: "",
    word: "",
    shape: Shape::Box,
    edge: "#4B5563",
    fill: "#F3F4F6",
};
const MIN_WIDTH: f64 = 180.0;
const MIN_HEIGHT: f64 = 60.0;
const MAX_WIDTH: f64 = 260.0;
/// Room for the icon, from the shape's own edge to the words.
const ICON: f64 = 44.0;
const HEADING_ROOM: f64 = 420.0;
const HEADING_SIDE: f64 = 14.0;
const HALO: &str =
    r##"stroke="#F7F8FA" stroke-width="4" stroke-linejoin="round" paint-order="stroke""##;

/// What each shape takes for itself: top, bottom, left, right.
fn insets(shape: Shape) -> [f64; 4] {
    match shape {
        Shape::Pill => [0.0, 0.0, 14.0, 14.0],
        Shape::Window => [12.0, 0.0, 0.0, 0.0],
        Shape::Box => [0.0, 0.0, 0.0, 0.0],
        Shape::Cylinder => [14.0, 6.0, 0.0, 0.0],
        Shape::Pipe => [0.0, 0.0, 10.0, 20.0],
        Shape::Folder => [8.0, 0.0, 0.0, 0.0],
        Shape::Hexagon => [0.0, 0.0, 14.0, 14.0],
        Shape::Page => [0.0, 0.0, 0.0, 14.0],
    }
}

/// What XML 1.0 can hold.
fn is_xml(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..)
}

/// JavaScript's `\s`.
pub(crate) fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}'
        | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn escape_xml(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars().filter(|&c| is_xml(c)) {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// A number as JavaScript writes it.
pub(crate) fn n(value: f64) -> String {
    js::number_text(value)
}

/// `Math.round(value * 10) / 10`.
pub(crate) fn round(value: f64) -> f64 {
    let tenfold = value * 10.0;
    let down = tenfold.floor();
    (if tenfold - down >= 0.5 {
        down + 1.0
    } else {
        down
    }) / 10.0
}

fn clean(text: &str) -> String {
    let kept: String = text.chars().filter(|&c| is_xml(c)).collect();
    kept.split(is_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_wide(c: char) -> bool {
    matches!(c, '\u{1100}'..='\u{115F}' | '\u{2E80}'..='\u{A4CF}' | '\u{AC00}'..='\u{D7A3}' | '\u{F900}'..='\u{FAFF}'
        | '\u{FE30}'..='\u{FE4F}' | '\u{FF00}'..='\u{FF60}' | '\u{FFE0}'..='\u{FFE6}' | '\u{1F300}'..='\u{1FAFF}'
        | '\u{20000}'..='\u{3FFFD}')
}

fn ems(c: char) -> f64 {
    if is_wide(c) {
        1.0
    } else if "MW@%".contains(c) {
        0.92
    } else if c.is_ascii_uppercase() || c == 'm' || c == 'w' {
        0.7
    } else if " il.,:;|!'()[]".contains(c) {
        0.33
    } else {
        0.57
    }
}

fn width_of(chars: &[char], size: f64) -> f64 {
    chars.iter().fold(0.0, |sum, &c| sum + ems(c)) * size
}

/// A generous width in a sans-serif font: there is no font to measure with.
pub fn text_width(text: &str, size: f64) -> f64 {
    text.chars().fold(0.0, |sum, c| sum + ems(c)) * size
}

/// `text` on at most `count` lines of `width`; what does not fit ends in "…".
pub fn wrap(text: &str, size: f64, width: f64, count: usize) -> Vec<String> {
    let chars: Vec<char> = clean(text).chars().collect();
    let mut rest = chars.as_slice();
    let mut lines: Vec<String> = Vec::new();
    while !rest.is_empty() && lines.len() < count {
        let mut end = 0;
        while end < rest.len() && width_of(&rest[..end + 1], size) <= width {
            end += 1;
        }
        end = end.max(1);
        if end < rest.len() {
            if lines.len() == count - 1 {
                while end > 1 && width_of(&rest[..end], size) + ems('…') * size > width {
                    end -= 1;
                }
                let kept: String = rest[..end].iter().collect();
                lines.push(format!("{}…", kept.trim_end_matches(is_space)));
                break;
            }
            if let Some(space) = rest[..end + 1].iter().rposition(|&c| c == ' ')
                && space > 0
            {
                end = space;
            }
        }
        let line: String = rest[..end].iter().collect();
        lines.push(line.trim_matches(is_space).to_string());
        rest = &rest[end..];
        while rest.first() == Some(&' ') {
            rest = &rest[1..];
        }
    }
    lines
}

/// Control ids, as many to a line as fit.
fn packed(controls: &[String], width: f64) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for id in controls.iter().map(|id| clean(id)) {
        if let Some(last) = lines.last_mut() {
            let joined = format!("{last} · {id}");
            if text_width(&joined, 9.5) <= width {
                *last = joined;
                continue;
            }
        }
        lines.push(id);
    }
    lines
}

/// `String(node.name ?? node['unique-id'])`.
pub(crate) fn name_of(node: &Value) -> String {
    let held = |key| node.get(key).filter(|v: &&Value| !v.is_null());
    match held("name").or_else(|| held("unique-id")) {
        Some(value) => js::text(value),
        None => node.get("unique-id").map_or("undefined".into(), js::text),
    }
}

pub(crate) fn id_of(node: &Value) -> String {
    node.get("unique-id").map_or("undefined".into(), js::text)
}

struct Measured {
    style: Style,
    kind: Option<&'static str>,
    name: Vec<String>,
    word: String,
    ids: Vec<String>,
    external: bool,
    room: f64,
    lines: f64,
    inset: [f64; 4],
    width: f64,
    height: f64,
}

/// The style of a kind, and of a part that is not ours: white, dashed and grey.
fn drawn_as(kind: Option<&str>, external: bool) -> Style {
    let mut drawn = kind.and_then(style).copied().unwrap_or(PLAIN);
    if external {
        drawn.fill = "#FFFFFF";
        drawn.edge = "#666666";
    }
    drawn
}

fn measure(node: &Value, controls: &[String]) -> Measured {
    let picked = kind_of(node);
    let style = drawn_as(picked.kind, picked.external);
    let inset = insets(style.shape);
    let [top, bottom, left, right] = inset;
    let room = MAX_WIDTH - left - right - ICON - 10.0;
    let name = wrap(&name_of(node), 12.5 * 1.08, room, 2);
    let word = wrap(&picked.word, 10.5, room, 1).into_iter().next();
    let ids = packed(controls, room);
    let word = word.unwrap_or_default();
    let content = name
        .iter()
        .map(|line| text_width(line, 12.5 * 1.08))
        .chain([text_width(&word, 10.5)])
        .chain(ids.iter().map(|line| text_width(line, 9.5)))
        .fold(0.0, f64::max);
    let lines = name.len() as f64 * 15.0 + 13.0 + ids.len() as f64 * 12.0;
    Measured {
        style,
        kind: picked.kind,
        external: picked.external,
        name,
        word,
        ids,
        room,
        lines,
        inset,
        width: (left + ICON + content + 10.0 + right)
            .clamp(MIN_WIDTH, MAX_WIDTH)
            .ceil(),
        height: (top + bottom + lines + 18.0).max(MIN_HEIGHT).ceil(),
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

pub fn size_of(node: &Value, controls: &[String]) -> Size {
    let m = measure(node, controls);
    Size {
        width: m.width,
        height: m.height,
    }
}

/// The key-vault, queue, log and cluster drawings come from the packs.
fn pack_type(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "secrets" => "azure:key-vault",
        "queue" => "messaging:message-queue",
        "logs" => "ai:observability",
        "cluster" => "azure:aks",
        _ => return None,
    })
}

pub(crate) fn icon(node: &Value, kind: Option<&str>, x: f64, y: f64, colour: &str) -> String {
    // A type from the icon packs that is not one of ours keeps its own drawing.
    let drawing = match kind {
        Some(kind) => match pack_type(kind) {
            Some(pack) => icons::pack(pack),
            None => icons::own(kind),
        },
        None => node
            .get("node-type")
            .and_then(|t| icons::pack(&js::text(t))),
    };
    let drawing = drawing.or_else(|| icons::own("system")).unwrap_or_default();
    format!(
        r#"<g transform="translate({} {}) scale(1.5)" fill="none" stroke="{colour}" color="{colour}" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" class="tenet-icon">{drawing}</g>"#,
        n(round(x)),
        n(round(y))
    )
}

/// The outline, and what a shape draws on itself.
fn outline(shape: Shape, x: f64, y: f64, w: f64, h: f64) -> String {
    let rect = |rx: f64| {
        format!(
            r#"<rect x="{}" y="{}" width="{}" height="{}" rx="{}"/>"#,
            n(x),
            n(y),
            n(w),
            n(h),
            n(rx)
        )
    };
    let at = |dx: f64, dy: f64| format!("{} {}", n(round(x + dx)), n(round(y + dy)));
    match shape {
        Shape::Pill => rect(round((h / 2.0).min(30.0))),
        Shape::Window => {
            let small = w < 60.0;
            let (bar, dot, gap) = if small {
                (7.0, 2.0, 4.5)
            } else {
                (12.0, 3.5, 7.0)
            };
            let dots: String = [1.0, 2.0, 3.0]
                .iter()
                .map(|i| format!("M{}h.1", at(i * gap + 1.0, bar / 2.0)))
                .collect();
            format!(
                r#"{}<path d="M{}h{}" fill="none"/><path d="{dots}" stroke-width="{}" stroke-linecap="round"/>"#,
                rect(if small { 3.0 } else { 5.0 }),
                at(0.0, bar),
                n(w),
                n(dot)
            )
        }
        Shape::Cylinder => format!(
            r#"<path d="M{}v{}a{} 8 0 0 0 {} 0v{}"/><ellipse cx="{}" cy="{}" rx="{}" ry="8"/>"#,
            at(0.0, 8.0),
            n(h - 16.0),
            n(w / 2.0),
            n(w),
            n(16.0 - h),
            n(round(x + w / 2.0)),
            n(y + 8.0),
            n(w / 2.0)
        ),
        Shape::Pipe => format!(
            r#"<path d="M{}h{}a9 {} 0 0 0 0 {}h{}"/><ellipse cx="{}" cy="{}" rx="9" ry="{}"/>"#,
            at(w - 9.0, 0.0),
            n(18.0 - w),
            n(h / 2.0),
            n(h),
            n(w - 18.0),
            n(x + w - 9.0),
            n(round(y + h / 2.0)),
            n(h / 2.0)
        ),
        Shape::Folder => {
            let (tab, slope, step) = if w < 60.0 {
                (12.0, 4.0, 5.0)
            } else {
                (44.0, 9.0, 8.0)
            };
            format!(
                r#"<path d="M{}a4 4 0 0 1 4 -4h{}l{} {}h{}a4 4 0 0 1 4 4v{}a4 4 0 0 1 -4 4h{}a4 4 0 0 1 -4 -4z"/>"#,
                at(0.0, 4.0),
                n(tab),
                n(slope),
                n(step),
                n(w - tab - slope - 8.0),
                n(h - step - 8.0),
                n(8.0 - w)
            )
        }
        Shape::Hexagon => format!(
            r#"<path d="M{}h{}l14 {}l-14 {}h{}l-14 {}z"/>"#,
            at(14.0, 0.0),
            n(w - 28.0),
            n(h / 2.0),
            n(h / 2.0),
            n(28.0 - w),
            n(-h / 2.0)
        ),
        Shape::Page => format!(
            r#"<path d="M{}h{}l14 14v{}h{}z"/><path d="M{}v14h14" fill="none"/>"#,
            at(0.0, 0.0),
            n(w - 14.0),
            n(h - 14.0),
            n(-w),
            at(w - 14.0, 0.0)
        ),
        Shape::Box => rect(6.0),
    }
}

fn text(x: f64, y: f64, size: f64, content: &str, attrs: &str) -> String {
    format!(
        r#"<text x="{}" y="{}" font-family="sans-serif" font-size="{}" {attrs}>{}</text>"#,
        n(round(x)),
        n(round(y)),
        n(size),
        escape_xml(content)
    )
}

/// A line of control ids; one too long for its room is squeezed rather than cut.
fn badge(node: &Value, line: &str, x: f64, y: f64, room: f64, colour: &str, extra: &str) -> String {
    let squeeze = if text_width(line, 9.5) > room {
        format!(
            r#" textLength="{}" lengthAdjust="spacingAndGlyphs""#,
            n(room)
        )
    } else {
        String::new()
    };
    let attrs = format!(
        r#"class="tenet-badge" data-for="{}" fill="{colour}"{extra}{squeeze}"#,
        escape_xml(&id_of(node))
    );
    text(x, y, 9.5, line, &attrs)
}

/// Where a box or a group goes, and whether a control it carries has failed.
#[derive(Debug, Clone, Copy)]
pub struct At {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub failed: bool,
}

pub fn box_of(node: &Value, controls: &[String], at: At) -> String {
    let m = measure(node, controls);
    let [top, bottom, left, _] = m.inset;
    let At {
        x,
        y,
        width,
        height,
        failed,
    } = at;
    let text_x = x + left + ICON;
    let mut line = y + top + (height - top - bottom - m.lines) / 2.0;
    let mut next = |step: f64, baseline: f64| {
        let here = line + baseline;
        line += step;
        here
    };
    let dash = if m.external {
        r#" stroke-dasharray="6 4""#
    } else {
        ""
    };
    let mut out = format!(
        r#"<g class="calm-node" data-node-id="{}"><title>{}</title><g class="tenet-shape" fill="{}" stroke="{}" stroke-width="1.6" stroke-linejoin="round"{dash}>{}</g>"#,
        escape_xml(&id_of(node)),
        escape_xml(&name_of(node)),
        m.style.fill,
        m.style.edge,
        outline(m.style.shape, x, y, width, height)
    );
    out.push_str(&icon(
        node,
        m.kind,
        x + left + 12.0,
        y + top + (height - top - bottom) / 2.0 - 12.0,
        m.style.edge,
    ));
    for name in &m.name {
        let attrs = format!(r#"font-weight="bold" fill="{INK}""#);
        out.push_str(&text(text_x, next(15.0, 11.0), 12.5, name, &attrs));
    }
    let attrs = format!(r#"fill="{GREY}""#);
    out.push_str(&text(text_x, next(13.0, 10.0), 10.5, &m.word, &attrs));
    let colour = if failed { "#A93226" } else { m.style.edge };
    for ids in &m.ids {
        let y = next(12.0, 10.0);
        out.push_str(&badge(node, ids, text_x, y, m.room, colour, ""));
    }
    out.push_str("</g>");
    out
}

/// What a group is, after its title. Most are systems, which goes without saying.
fn group_word(node: &Value) -> String {
    let picked = kind_of(node);
    if picked.kind == Some("system") && !picked.external {
        return String::new();
    }
    wrap(&picked.word, 10.5, 160.0, 1)
        .into_iter()
        .next()
        .unwrap_or_default()
}

fn group_name(node: &Value) -> String {
    wrap(&name_of(node), 13.0 * 1.08, HEADING_ROOM, 1)
        .into_iter()
        .next()
        .unwrap_or_default()
}

pub fn heading_of(node: &Value, controls: &[String]) -> Size {
    let word = group_word(node);
    let ids = packed(controls, HEADING_ROOM);
    let beside = if word.is_empty() {
        0.0
    } else {
        text_width(&word, 10.5) + 12.0
    };
    let content = ids.iter().map(|line| text_width(line, 9.5)).fold(
        text_width(&group_name(node), 13.0 * 1.08) + beside,
        f64::max,
    );
    Size {
        width: (content + 2.0 * HEADING_SIDE).ceil(),
        height: 40.0 + ids.len() as f64 * 12.0,
    }
}

/// A group in two parts: its frame goes under the lines, its title over them.
pub fn group(node: &Value, controls: &[String], at: At) -> (String, String) {
    let At {
        x,
        y,
        width,
        height,
        failed,
    } = at;
    let name = group_name(node);
    let dash = if kind_of(node).external {
        r#" stroke-dasharray="6 4""#
    } else {
        ""
    };
    let frame = format!(
        r##"<g class="calm-container" data-node-id="{}"><title>{}</title><rect x="{}" y="{}" width="{}" height="{}" rx="10" fill="#F7F8FA" stroke="#B8C0CC"{dash}/></g>"##,
        escape_xml(&id_of(node)),
        escape_xml(&name_of(node)),
        n(x),
        n(y),
        n(width),
        n(height)
    );
    let attrs = format!(r##"font-weight="bold" fill="#333333" {HALO}"##);
    let mut title = text(x + HEADING_SIDE, y + 24.0, 13.0, &name, &attrs);
    let word = group_word(node);
    if !word.is_empty() {
        let after = x + HEADING_SIDE + text_width(&name, 13.0 * 1.08) + 12.0;
        let attrs = format!(r#"fill="{GREY}" {HALO}"#);
        title.push_str(&text(after, y + 24.0, 10.5, &word, &attrs));
    }
    let colour = if failed { "#A93226" } else { "#4B5563" };
    let extra = format!(" {HALO}");
    for (i, ids) in packed(controls, HEADING_ROOM).iter().enumerate() {
        let below = y + 40.0 + i as f64 * 12.0;
        title.push_str(&badge(
            node,
            ids,
            x + HEADING_SIDE,
            below,
            HEADING_ROOM,
            colour,
            &extra,
        ));
    }
    (frame, title)
}

/// A small shape for the key.
pub fn sample(kind: Option<&str>, external: bool, x: f64, y: f64) -> String {
    let style = drawn_as(kind, external);
    let dash = if external {
        r#" stroke-dasharray="4 3""#
    } else {
        ""
    };
    format!(
        r#"<g class="tenet-shape" fill="{}" stroke="{}" stroke-width="1.2" stroke-linejoin="round"{dash}>{}</g>"#,
        style.fill,
        style.edge,
        outline(style.shape, x, y, 34.0, 22.0)
    )
}
