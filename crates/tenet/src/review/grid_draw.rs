//! The grid of a zoned design as SVG, and the grid files a design gets (`grid-draw.mjs`). The grids of what
//! changed from an approved design belong to `diff`, which this build does not have yet.

use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};

use super::context::status_of;
use super::context_draw::{
    Rect, badge, circle, label_of as label_of_numbers, lines_of, place_labels,
};
use super::crossings;
use super::grid::{Bar, Model, Placed};
use super::journeys::{self, Flows};
use super::route::layout_grid;
use super::{Checked, owned};
use crate::design::{js, listed, truthy, zones};
use crate::draw::shapes::{At, box_of, escape_xml, n, size_of, text_width};
use crate::draw::{control_ids, svg_text, wrap_row};

const MARGIN: f64 = 20.0;
const INK: &str = "#111111";
const GREY: &str = "#555555";
const AMBER: &str = "#8A6D00";
const RED: &str = "#C0392B";
const OWN_WALL: &str = "A firewall of one environment is solid there and dashed beyond, where connections from outside pass it.";
const HOP: f64 = 5.0;

/// How a connection looks by its result: the dashes and the sign tell them apart without the colour.
struct Style {
    name: &'static str,
    colour: &'static str,
    width: f64,
    dash: &'static str,
    sign: &'static str,
}

const fn style(
    name: &'static str,
    colour: &'static str,
    width: f64,
    dash: &'static str,
    sign: &'static str,
) -> Style {
    Style {
        name,
        colour,
        width,
        dash,
        sign,
    }
}

const STYLES: [Style; 4] = [
    style("failed", RED, 2.4, "", "✖ "),
    style("to validate", AMBER, 1.8, "4 3", "? "),
    style("waived", "#6B7280", 1.6, "9 3", "waived: "),
    style("plain", "#6B7280", 1.4, "", ""),
];

fn style_of(result: &str) -> &'static Style {
    STYLES
        .iter()
        .find(|s| s.name == result)
        .unwrap_or(&STYLES[3])
}

fn worse(a: &'static str, b: &'static str) -> &'static str {
    let rank = |r: &str| match r {
        "failed" => 3,
        "to validate" => 2,
        "waived" => 1,
        _ => 0,
    };
    if rank(b) > rank(a) { b } else { a }
}

/// One hop of a connection, and how it fares.
#[derive(Clone)]
pub(super) struct Connection {
    pub id: String,
    pub from: String,
    pub to: String,
    pub firewalls: Vec<String>,
    pub protocol: String,
    pub result: &'static str,
    /// Whether a reply also uses the line, which then has a head at each end.
    pub back: bool,
}

/// Each connection of the design, hop by hop, with its result.
fn connections_of(arch: &Value, findings: &[Value], ran: bool) -> Vec<Connection> {
    let mut crossed: HashMap<(String, String, String), &'static str> = HashMap::new();
    for row in crossings::rows(arch, findings, ran) {
        let [from, to] = row.ends;
        crossed.insert((row.id, from, to), row.result);
    }
    let mut connections = Vec::new();
    for relationship in listed(arch.get("relationships")) {
        for hop in zones::hops_of(relationship) {
            let id = relationship
                .get("unique-id")
                .map_or_else(String::new, js::text);
            let here = crossings::findings_of(relationship, hop, findings);
            let own = if here.iter().any(|f| f["severity"] == "error") {
                "failed"
            } else if here.iter().any(|f| truthy(&f["unverified"])) {
                "to validate"
            } else if here.iter().any(|f| {
                f["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("(waived by "))
            }) {
                "waived"
            } else {
                "met"
            };
            let (from, to) = (js::text(&hop["from"]["id"]), js::text(&hop["to"]["id"]));
            let across = crossed.get(&(id.clone(), from.clone(), to.clone()));
            connections.push(Connection {
                result: worse(across.copied().unwrap_or("met"), own),
                firewalls: listed(hop.get("firewalls"))
                    .into_iter()
                    .map(js::text)
                    .collect(),
                protocol: relationship["protocol"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                back: false,
                id,
                from,
                to,
            });
        }
    }
    connections
}

fn arrows() -> String {
    let markers: String = STYLES
        .iter()
        .map(|s| {
            let name = s.name.replacen(' ', "-", 1);
            let colour = s.colour;
            format!(
                r#"<marker id="grid-{name}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L9 4.5L0 9z" fill="{colour}"/></marker>"#
            )
        })
        .collect();
    format!("<defs>{markers}</defs>")
}

/// Where a line goes through the bar of a firewall it passes. Crossing any other bar is only the page.
pub(super) fn passes(
    points: &[(f64, f64)],
    bars: &[Bar],
    firewalls: &[String],
) -> Vec<(String, f64, f64)> {
    let between = |v: f64, a: f64, b: f64| v > a.min(b) && v < a.max(b);
    let mut found: IndexMap<&str, (f64, f64)> = IndexMap::new();
    for bar in bars.iter().filter(|b| firewalls.contains(&b.id)) {
        let (reach_x, reach_width) = bar.reach.unwrap_or((bar.x, bar.width));
        let middle = match bar.vertical {
            true => bar.x + bar.width / 2.0,
            false => bar.y + bar.height / 2.0,
        };
        for segment in points.windows(2) {
            let (from, to) = (segment[0], segment[1]);
            if !bar.vertical
                && from.0 == to.0
                && between(middle, from.1, to.1)
                && between(from.0, reach_x, reach_x + reach_width)
            {
                found.insert(&bar.id, (from.0, middle));
                break;
            }
            if bar.vertical
                && from.1 == to.1
                && between(middle, from.0, to.0)
                && between(from.1, bar.y, bar.y + bar.height)
            {
                found.insert(&bar.id, (middle, from.1));
                break;
            }
        }
    }
    found
        .into_iter()
        .map(|(id, (x, y))| (id.to_string(), x, y))
        .collect()
}

/// The protocol stands beside the arrowhead; arrows that end near each other take turns at two heights.
fn label_of(points: &[(f64, f64)], words: &str, colour: &str, turn: usize) -> String {
    let (before, end) = (points[points.len() - 2], points[points.len() - 1]);
    let stagger = 11.0 * (turn % 2) as f64;
    let (x, y, anchor) = if points.len() == 2 {
        ((before.0 + end.0) / 2.0, end.1 - 4.0, "middle")
    } else if end.1 > before.1 {
        (end.0 + 4.0, end.1 + (-5.0 - stagger), "start")
    } else {
        (end.0 + 4.0, end.1 + (12.0 + stagger), "start")
    };
    let attrs = format!(
        r##"text-anchor="{anchor}" fill="{colour}" stroke="#fff" stroke-width="3" paint-order="stroke""##
    );
    svg_text(x, y, words, &attrs, 9.5)
}

/// A line's path, with a small hop wherever its level run crosses another line's upright one.
fn path_of(points: &[(f64, f64)], uprights: &[(f64, f64, f64)]) -> String {
    let mut d = format!("M{} {}", n(points[0].0), n(points[0].1));
    for segment in points.windows(2) {
        let (from, to) = (segment[0], segment[1]);
        if from.1 == to.1 {
            let way: f64 = if to.0 > from.0 { 1.0 } else { -1.0 };
            let (low, high) = (from.0.min(to.0) + HOP, from.0.max(to.0) - HOP);
            let mut crossed: Vec<f64> = uprights
                .iter()
                .filter(|(x, top, bottom)| {
                    *x > low && *x < high && from.1 > *top && from.1 < *bottom
                })
                .map(|u| u.0)
                .collect();
            crossed.sort_by(|a, b| (way * (a - b)).total_cmp(&0.0));
            let mut last: Option<f64> = None;
            for x in crossed {
                if last.is_some_and(|l| (x - l).abs() < 2.0 * HOP) {
                    continue;
                }
                d += &format!(
                    " L{} {} a{} {} 0 0 {} {} 0",
                    n(x - way * HOP),
                    n(from.1),
                    n(HOP),
                    n(HOP),
                    u8::from(way > 0.0),
                    n(way * 2.0 * HOP)
                );
                last = Some(x);
            }
        }
        d += &format!(" L{} {}", n(to.0), n(to.1));
    }
    d
}

fn draw_lines(
    placed: &Placed,
    connections: &[Connection],
    names: &HashMap<String, String>,
) -> Vec<String> {
    let mut turns: HashMap<&str, usize> = HashMap::new();
    let uprights: Vec<Vec<(f64, f64, f64)>> = placed
        .lines
        .iter()
        .map(|line| {
            line.points
                .windows(2)
                .filter(|s| s[0].0 == s[1].0)
                .map(|s| (s[0].0, s[0].1.min(s[1].1), s[0].1.max(s[1].1)))
                .collect()
        })
        .collect();
    let mut drawn = Vec::new();
    for (i, (line, c)) in placed.lines.iter().zip(connections).enumerate() {
        let style = style_of(c.result);
        let dots: String = passes(&line.points, &placed.bars, &c.firewalls)
            .iter()
            .map(|(id, x, y)| {
                format!(
                    r##"<circle class="tenet-pass" data-for="{}" cx="{}" cy="{}" r="4" fill="{}" stroke="#fff" stroke-width="1.5"/>"##,
                    escape_xml(id),
                    n(*x),
                    n(*y),
                    style.colour
                )
            })
            .collect();
        let turn = turns.entry(&c.to).or_default();
        let here = *turn;
        *turn += 1;
        let name = style.name.replacen(' ', "-", 1);
        let words = format!("{}{}", style.sign, c.protocol);
        let words = words.trim();
        let others: Vec<(f64, f64, f64)> = uprights
            .iter()
            .enumerate()
            .filter(|(k, _)| *k != i)
            .flat_map(|(_, u)| u.iter().copied())
            .collect();
        let d = path_of(&line.points, &others);
        let called = |id: &str| names.get(id).map_or(id, String::as_str).to_string();
        let protocol = match c.protocol.is_empty() {
            true => String::new(),
            false => format!(" ({})", c.protocol),
        };
        let title = format!("{} → {}{protocol}", called(&c.from), called(&c.to));
        let dash = match style.dash {
            "" => String::new(),
            dash => format!(r#" stroke-dasharray="{dash}""#),
        };
        let back = match c.back {
            true => format!(r#" marker-start="url(#grid-{name})""#),
            false => String::new(),
        };
        let label = match words {
            "" => String::new(),
            words => label_of(&line.points, words, style.colour, here),
        };
        drawn.push(format!(
            r#"<g class="tenet-line" data-for="{}" data-result="{}"><title>{}</title><path d="{d}" fill="none" stroke="transparent" stroke-width="9"/><path class="tenet-run" d="{d}" fill="none" stroke="{}" stroke-width="{}"{dash} marker-end="url(#grid-{name})"{back}/>{dots}{label}</g>"#,
            escape_xml(&line.id),
            escape_xml(c.result),
            escape_xml(&title),
            style.colour,
            n(style.width),
        ));
    }
    drawn
}

fn reach(b: &Bar) -> Option<String> {
    let (x, width) = b.reach.filter(|(_, width)| *width > b.width)?;
    let y = n(b.y + b.height / 2.0);
    Some(format!(
        r##"<line class="tenet-reach" data-for="{}" x1="{}" x2="{}" y1="{y}" y2="{y}" stroke="#B4453B" stroke-dasharray="3 4"/>"##,
        escape_xml(&b.id),
        n(x),
        n(x + width)
    ))
}

fn bar(b: &Bar, label: &str) -> String {
    let name = if b.vertical {
        let attrs = format!(
            r##"transform="translate({} {}) rotate(90)" fill="#8A2F27" font-weight="bold""##,
            n(b.x + 11.0),
            n(b.y + 8.0)
        );
        svg_text(0.0, 0.0, label, &attrs, 10.0)
    } else {
        let attrs = r##"text-anchor="end" fill="#8A2F27" font-weight="bold""##;
        svg_text(b.x + b.width - 8.0, b.y + 11.0, label, attrs, 10.0)
    };
    format!(
        r##"<g class="tenet-bar" data-for="{}"><rect x="{}" y="{}" width="{}" height="{}" rx="3" fill="#FDE8E8" stroke="#B4453B"/>{name}</g>"##,
        escape_xml(&b.id),
        n(b.x),
        n(b.y),
        n(b.width),
        n(b.height)
    )
}

/// What a journey adds under a grid, and beside its lines.
pub(super) struct Under {
    pub height: f64,
    pub badges: Vec<String>,
    pub text: Vec<String>,
}

/// A journey drawn on the grid.
pub(super) struct Journey<'a> {
    pub failed: &'a dyn Fn(&str) -> bool,
    pub gap: Option<f64>,
    pub rise: Option<f64>,
    /// What stands under the grid, given the placing, the picture's width and where to start.
    pub under: &'a mut dyn FnMut(&Placed, f64, f64) -> Under,
}

/// One grid: the parts and connections given, placed by the model.
#[derive(Clone)]
pub(super) struct Grid {
    pub model: Model,
    pub parts: Vec<Value>,
    pub connections: Vec<Connection>,
    pub names: HashMap<String, String>,
    pub title: String,
    pub subtitle: String,
    pub findings: Vec<Value>,
    pub ran: bool,
    /// Which box of a summary holds a part.
    pub holds: HashMap<String, String>,
    pub legend: Option<Vec<(String, &'static str)>>,
    pub used: Vec<String>,
    blocks: HashMap<String, String>,
}

fn id_of(node: &Value) -> String {
    js::text(&node["unique-id"])
}

pub(super) fn picture(grid: &Grid, mut journey: Option<Journey>) -> String {
    let size = |node: &Value| size_of(node, &control_ids(node));
    let ends: Vec<(String, String, String)> = grid
        .connections
        .iter()
        .map(|c| (c.id.clone(), c.from.clone(), c.to.clone()))
        .collect();
    let (gap, rise) = journey.as_ref().map_or((None, None), |j| (j.gap, j.rise));
    let placed = layout_grid(
        &grid.model,
        &grid.parts,
        &ends,
        &size,
        gap,
        rise.unwrap_or(0.0),
    );
    let by_id: HashMap<String, &Value> = grid.parts.iter().map(|p| (id_of(p), p)).collect();
    let failing: HashSet<String> = match &journey {
        Some(j) => by_id.keys().filter(|id| (j.failed)(id)).cloned().collect(),
        None => grid
            .findings
            .iter()
            .filter(|f| f["severity"] == "error")
            .filter_map(|f| f["element"].as_str())
            .map(|e| grid.holds.get(e).cloned().unwrap_or_else(|| e.to_string()))
            .collect(),
    };

    let mut frames = Vec::new();
    for c in &placed.columns {
        let production = grid
            .model
            .environments
            .iter()
            .any(|e| e.id == c.id && e.production);
        let fill = if production { "#EEF2FF" } else { "#F7F8FA" };
        let title = format!(r#"text-anchor="middle" font-weight="bold" fill="{INK}""#);
        frames.push(format!(
            r##"<rect x="{}" y="0" width="{}" height="{}" rx="10" fill="{fill}" stroke="#D1D5DB"/>{}"##,
            n(c.x),
            n(c.width),
            n(placed.height),
            svg_text(c.x + c.width / 2.0, 20.0, &c.name, &title, 14.0)
        ));
    }
    for r in &placed.rows {
        let y = r.y + r.height / 2.0;
        let mut name = svg_text(
            0.0,
            y,
            &r.name,
            &format!(r#"font-weight="bold" fill="{INK}""#),
            12.0,
        );
        if let Some(cloud) = r.cloud.as_deref().filter(|c| !c.is_empty()) {
            name += &svg_text(0.0, y + 14.0, cloud, &format!(r#"fill="{GREY}""#), 10.5);
        }
        frames.push(name);
    }
    let mut boxes = Vec::new();
    for at in &placed.boxes {
        let Some(node) = by_id.get(&at.id) else {
            continue;
        };
        let failed = failing.contains(&at.id);
        let place = At {
            x: at.x,
            y: at.y,
            width: at.width,
            height: at.height,
            failed,
        };
        let mut out = box_of(node, &control_ids(node), place);
        if failed {
            out += &format!(
                r##"<rect class="tenet-fail" data-for="{}" x="{}" y="{}" width="{}" height="{}" rx="9" fill="none" stroke="#C0392B" stroke-width="3"/>"##,
                escape_xml(&at.id),
                n(at.x - 3.0),
                n(at.y - 3.0),
                n(at.width + 6.0),
                n(at.height + 6.0)
            );
        }
        boxes.push(out);
    }
    let bars: Vec<String> = placed
        .bars
        .iter()
        .map(|b| bar(b, grid.names.get(&b.id).unwrap_or(&b.id)))
        .collect();

    let mut rows: Vec<(String, &str)> = match &grid.legend {
        Some(legend) => legend.iter().map(|(row, c)| (row.clone(), *c)).collect(),
        None => [
            "Red ✖ breaks a rule. Amber dashed ? is for a person to validate. A firewall's own rules are not read.",
            "A dot is where a connection passes a firewall. A line without one only crosses that firewall on the page.",
            OWN_WALL,
        ]
        .map(|row| (row.to_string(), GREY))
        .into(),
    };
    // A journey says what is wrong above and in its key, not as a list of the design's findings.
    if journey.is_none() {
        for f in &grid.findings {
            let error = f["severity"] == "error";
            let element = f
                .get("element")
                .filter(|e| truthy(e))
                .map(|e| format!("{}:", js::text(e)));
            let said = |key| f.get(key).filter(|v| truthy(v)).map(js::text);
            let words: Vec<String> = [
                Some(if error { "✖" } else { "⚠" }.to_string()),
                element,
                said("control"),
                said("message"),
            ]
            .into_iter()
            .flatten()
            .collect();
            rows.push((words.join(" "), if error { RED } else { AMBER }));
        }
        if !grid.ran {
            rows.push(("Design not checked".into(), AMBER));
        }
    }
    let wrapped: Vec<(String, &str)> = rows
        .iter()
        .flat_map(|(row, colour)| wrap_row(row).into_iter().map(move |part| (part, *colour)))
        .collect();

    let top = 62.0;
    let width = wrapped
        .iter()
        .map(|(part, _)| text_width(part, 11.0) + 2.0 * MARGIN)
        .fold(
            (placed.width + 2.0 * MARGIN)
                .max(text_width(&grid.title, 21.0) + 2.0 * MARGIN)
                .max(if journey.is_some() { 640.0 } else { 0.0 }),
            f64::max,
        )
        .ceil();
    let bottom = top + placed.height + 20.0;
    let foot = bottom + wrapped.len() as f64 * 16.0 + 12.0;
    let journeyed = journey.is_some();
    let under = journey.as_mut().map(|j| (j.under)(&placed, width, foot));
    let height = under.as_ref().map_or(foot, |u| u.height);
    // A line a reply also uses has a head at each end.
    let heads = match journeyed {
        true => arrows().replace(r#"orient="auto""#, r#"orient="auto-start-reverse""#),
        false => arrows(),
    };
    let (badges, said) = under.map_or_else(Default::default, |u| (u.badges, u.text));
    let (w, h) = (n(width), n(height));
    let mut out = vec![
        format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">"#
        ),
        heads,
        "<style>.tenet-line:hover .tenet-run{stroke-width:4}.tenet-line:hover text{font-weight:bold}</style>".into(),
        r##"<rect width="100%" height="100%" fill="#fff"/>"##.into(),
        svg_text(
            MARGIN,
            30.0,
            &grid.title,
            &format!(r#"class="tenet-title" font-weight="bold" fill="{INK}""#),
            19.0,
        ),
        svg_text(
            MARGIN,
            48.0,
            &grid.subtitle,
            &format!(r#"class="tenet-subtitle" fill="{GREY}""#),
            12.0,
        ),
        format!(r#"<g transform="translate({} {})">"#, n(MARGIN), n(top)),
    ];
    out.extend(frames);
    // A line for each bar, empty where it reaches no further than itself.
    out.extend(placed.bars.iter().map(|b| reach(b).unwrap_or_default()));
    out.extend(bars);
    out.extend(draw_lines(&placed, &grid.connections, &grid.names));
    out.extend(boxes);
    out.extend(badges);
    out.push("</g>".into());
    out.extend(wrapped.iter().enumerate().map(|(i, (part, colour))| {
        let attrs = format!(r#"fill="{colour}""#);
        svg_text(MARGIN, bottom + 12.0 + i as f64 * 16.0, part, &attrs, 11.0)
    }));
    out.extend(said);
    out.push("</svg>".into());
    out.join("\n")
}

/// The design as parts and connections, and the block each part came from.
fn whole(arch: &Value, findings: &[Value], blocks: &[(String, String)], ran: bool) -> Option<Grid> {
    let model = Model::of(arch)?;
    let nodes = listed(arch.get("nodes"));
    let parts: Vec<&Value> = nodes
        .iter()
        .copied()
        .filter(|n| model.places.contains_key(&id_of(n)))
        .collect();
    let name_of = |n: &Value| n.get("name").map_or_else(|| "undefined".into(), js::text);
    let names: HashMap<String, String> = nodes.iter().map(|n| (id_of(n), name_of(n))).collect();
    let blocks: HashMap<String, String> = blocks.iter().cloned().collect();
    let short = |n: &Value| {
        let id = id_of(n);
        match blocks.contains_key(&id) && n["name"] == id.as_str() {
            true => id[id.rfind('.').map_or(0, |dot| dot + 1)..].to_string(),
            false => name_of(n),
        }
    };
    let reads = |n: &Value| {
        let spot = &model.places[&id_of(n)];
        let environment = spot.environment.as_deref().unwrap_or("null");
        format!("{environment} {}", short(n))
    };
    let mut count: HashMap<String, usize> = HashMap::new();
    for part in &parts {
        *count.entry(reads(part)).or_default() += 1;
    }
    let labelled: Vec<Value> = parts
        .iter()
        .map(|&part| {
            let mut own = part.clone();
            if count[&reads(part)] == 1 {
                own["name"] = short(part).into();
            }
            own
        })
        .collect();
    let mut used: Vec<String> = Vec::new();
    for block in parts.iter().filter_map(|p| blocks.get(&id_of(p))) {
        if !block.is_empty() && !used.contains(block) {
            used.push(block.clone());
        }
    }
    let title = arch
        .get("title")
        .filter(|t| !t.is_null())
        .map_or_else(|| "Design".into(), js::text);
    Some(Grid {
        connections: connections_of(arch, findings, ran),
        model,
        parts: labelled,
        names,
        title,
        subtitle: "Environments and zones".into(),
        findings: findings.to_vec(),
        ran,
        holds: HashMap::new(),
        legend: None,
        used,
        blocks,
    })
}

/// A journey on the zone grid: its own parts, one line for each pair a step joins, numbered, and the steps said
/// below.
pub(super) fn flow_zones(
    arch: &Value,
    flows: &Flows,
    journey: &journeys::Journey,
) -> Option<String> {
    let all = whole(arch, &[], &[], flows.ran)?;
    let named: HashSet<&String> = journey
        .steps
        .iter()
        .flat_map(|s| [&s.from, &s.to])
        .flatten()
        .collect();
    let status: HashMap<String, &'static str> = listed(arch.get("nodes"))
        .into_iter()
        .filter_map(|n| Some((id_of(n), status_of(n.get("status"))?)))
        .collect();
    let parts: Vec<Value> = all
        .parts
        .iter()
        .filter(|p| named.contains(&id_of(p)))
        .map(|p| {
            let mut part = p.clone();
            if let Some(status) = status.get(&id_of(p)) {
                let name = p.get("name").map_or_else(|| "undefined".into(), js::text);
                part["name"] = format!("{name} ({})", status.replace('-', " ")).into();
            }
            part
        })
        .collect();
    let shown: HashSet<String> = parts.iter().map(id_of).collect();
    let relationships: HashMap<String, &Value> = listed(arch.get("relationships"))
        .into_iter()
        .filter_map(|r| Some((js::text(r.get("unique-id")?), r)))
        .collect();

    type Pair<'a> = (Connection, Vec<&'a journeys::Step>, IndexSet<String>);
    let mut pairs: IndexMap<[&String; 2], Pair> = IndexMap::new();
    for step in &journey.steps {
        let (Some(from), Some(to), Some(id)) = (&step.from, &step.to, &step.id) else {
            continue;
        };
        if from == to || !shown.contains(from) || !shown.contains(to) {
            continue;
        }
        let mut pair = [from, to];
        pair.sort();
        let (line, steps, walls) = pairs.entry(pair).or_insert_with(|| {
            let line = Connection {
                id: id.clone(),
                from: from.clone(),
                to: to.clone(),
                firewalls: Vec::new(),
                protocol: String::new(),
                result: "plain",
                back: false,
            };
            (line, Vec::new(), IndexSet::new())
        });
        line.back |= *from != line.from;
        steps.push(step);
        for hop in relationships.get(id).map_or(&[][..], |r| zones::hops_of(r)) {
            let mut ends = [js::text(&hop["from"]["id"]), js::text(&hop["to"]["id"])];
            if !shown.contains(&ends[0]) {
                continue;
            }
            ends.sort();
            if ends[0] == *pair[0] && ends[1] == *pair[1] {
                walls.extend(listed(hop.get("firewalls")).into_iter().map(js::text));
            }
        }
    }
    let mut connections = Vec::new();
    let mut numbers = Vec::new();
    for (mut line, steps, walls) in pairs.into_values() {
        line.firewalls = walls.into_iter().collect();
        line.result = match journeys::worst(steps.iter().copied()) {
            Some("failed") => "failed",
            Some(_) => "to validate",
            None => "plain",
        };
        numbers.push(journeys::ranges(steps.iter().map(|s| s.n)));
        connections.push(line);
    }

    let mut marks = journeys::marks_of(flows, journey, &shown);
    let own = journey
        .steps
        .iter()
        .filter(|s| s.from.as_ref().is_some_and(|f| shown.contains(f)) && s.from == s.to)
        .count();
    if own > 0 {
        let (s, have) = if own > 1 { ("s", "have") } else { ("", "has") };
        let said = format!("? {own} step{s} from a part to itself {have} no number on the grid");
        let last = marks.warnings.len().saturating_sub(1);
        marks.warnings.insert(last, (said, AMBER));
    }
    // Parts side by side stand far enough apart for the numbers between them and their arrowheads.
    let sizes: Vec<_> = numbers
        .iter()
        .map(|label| label_of_numbers(label))
        .collect();
    let widest = sizes.iter().map(|s| s.width).fold(0.0, f64::max);
    let tallest = sizes.iter().map(|s| s.height).fold(0.0, f64::max);

    let mut under = |placed: &Placed, width: f64, from: f64| {
        let dots = placed.lines.iter().zip(&connections).flat_map(|(line, c)| {
            passes(&line.points, &placed.bars, &c.firewalls)
                .into_iter()
                .map(|(_, x, y)| Rect {
                    x: x - 4.0,
                    y: y - 4.0,
                    width: 8.0,
                    height: 8.0,
                })
        });
        let parts = placed.boxes.iter().map(|b| Rect {
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
        });
        let walls = placed.bars.iter().map(|b| Rect {
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
        });
        let taken: Vec<Rect> = parts.chain(walls).chain(dots).collect();
        let lines: Vec<(&[(f64, f64)], String)> = placed
            .lines
            .iter()
            .zip(&numbers)
            .map(|(line, label)| (line.points.as_slice(), label.clone()))
            .collect();
        let badges = place_labels(&lines, &taken)
            .iter()
            .zip(&connections)
            .map(|(label, c)| {
                let colour = match c.result {
                    "plain" => INK,
                    result => style_of(result).colour,
                };
                badge(label, colour)
            })
            .collect();
        let mut said = Vec::new();
        let mut y = from + 4.0;
        let put = |said: &mut Vec<String>, y: &mut f64, content: &str, x, attrs: &str, size| {
            for row in lines_of(content, size, width - x - MARGIN) {
                said.push(svg_text(x, *y, &row, attrs, size));
                *y += 16.0;
            }
        };
        for (content, colour) in &marks.warnings {
            let attrs = format!(r#"font-weight="bold" fill="{colour}""#);
            put(&mut said, &mut y, content, MARGIN, &attrs, 12.0);
        }
        y += 8.0;
        for item in journeys::key_of(flows, journey) {
            let colour = item.colour.unwrap_or("#1C1C1C");
            said.push(circle(MARGIN + 9.0, y - 4.0, &item.n, colour));
            for (row, colour) in &item.rows {
                let attrs = format!(r#"fill="{}""#, colour.unwrap_or(INK));
                put(&mut said, &mut y, row, MARGIN + 26.0, &attrs, 11.5);
            }
            y += 4.0;
        }
        Under {
            height: (y + 12.0).ceil(),
            badges,
            text: said,
        }
    };

    let mut legend = vec![(
        "A dot is where a step passes a firewall. A line without one only crosses that firewall on the page.".to_string(),
        GREY,
    )];
    if all.model.firewalls.iter().any(|f| f.environment.is_some()) {
        legend.push((OWN_WALL.to_string(), GREY));
    }
    let grid = Grid {
        parts,
        connections: connections.clone(),
        title: journey.name.clone(),
        subtitle: "Environments and zones: this journey".into(),
        findings: Vec::new(),
        legend: Some(legend),
        ..all
    };
    let failed = |id: &str| marks.failed.contains(id);
    let drawn = picture(
        &grid,
        Some(Journey {
            failed: &failed,
            gap: (widest > 18.0).then(|| (widest + 28.0).max(48.0)),
            rise: (tallest > 18.0).then_some(tallest + 8.0),
            under: &mut under,
        }),
    );
    Some(format!("{drawn}\n"))
}

/// One block's parts, what they connect to, and every firewall.
fn of_block(all: &Grid, block: &str) -> Grid {
    let own: HashSet<String> = all
        .parts
        .iter()
        .map(id_of)
        .filter(|id| all.blocks.get(id).is_some_and(|b| b == block))
        .collect();
    let direct: Vec<usize> = (0..all.connections.len())
        .filter(|&i| own.contains(&all.connections[i].from) || own.contains(&all.connections[i].to))
        .collect();
    let mut path: HashSet<usize> = direct.iter().copied().collect();
    // Upstream stays upstream and downstream downstream, so a shared part does not pull in the whole design.
    for up in [false, true] {
        let near = |c: &Connection| if up { c.from.clone() } else { c.to.clone() };
        let far = |c: &Connection| if up { c.to.clone() } else { c.from.clone() };
        let mut queue: Vec<String> = direct
            .iter()
            .map(|&i| &all.connections[i])
            .filter(|c| own.contains(&near(c)))
            .map(far)
            .collect();
        let mut seen = HashSet::new();
        while let Some(id) = queue.pop() {
            if all.blocks.contains_key(&id) || !seen.insert(id.clone()) {
                continue;
            }
            for (i, c) in all.connections.iter().enumerate() {
                if near(c) == id {
                    path.insert(i);
                    queue.push(far(c));
                }
            }
        }
    }
    let connections: Vec<Connection> = all
        .connections
        .iter()
        .enumerate()
        .filter(|(i, _)| path.contains(i))
        .map(|(_, c)| c.clone())
        .collect();
    let mut shown = own;
    for c in &connections {
        shown.extend([c.from.clone(), c.to.clone()]);
    }
    let mut about = shown.clone();
    about.extend(connections.iter().map(|c| c.id.clone()));
    let mut one = all.clone();
    one.parts.retain(|p| shown.contains(&id_of(p)));
    one.connections = connections;
    one.findings.retain(|f| {
        f.get("element")
            .filter(|e| truthy(e))
            .is_none_or(|e| about.contains(&js::text(e)))
    });
    one.subtitle = format!("Environments and zones: {block}");
    one
}

/// Each block as one box for each environment and zone it is in.
fn summary(all: &Grid) -> Grid {
    let mut places = all.model.places.clone();
    let mut merged: IndexMap<String, Value> = IndexMap::new();
    let mut stands: HashMap<String, String> = HashMap::new();
    for node in &all.parts {
        let id = id_of(node);
        let Some(block) = all.blocks.get(&id).filter(|b| !b.is_empty()) else {
            continue;
        };
        let spot = places[&id].clone();
        // A use is named for its block's title unless the design names it.
        let end = id
            .rfind('.')
            .unwrap_or_else(|| id.char_indices().next_back().map_or(0, |(at, _)| at));
        let used = &id[..end];
        let environment = spot.environment.as_deref().unwrap_or("null");
        let stand = format!("summary {used} {} {environment}", spot.zone);
        stands.insert(id.clone(), stand.clone());
        places.insert(stand.clone(), spot);
        merged.entry(stand.clone()).or_insert_with(|| {
            let name = all.names.get(used).unwrap_or(block);
            json!({"unique-id": stand, "node-type": "system", "name": name})
        });
    }
    let mut links: IndexMap<(String, String), Connection> = IndexMap::new();
    for c in &all.connections {
        let stand = |id: &String| stands.get(id).unwrap_or(id).clone();
        let (from, to) = (stand(&c.from), stand(&c.to));
        if from == to {
            continue;
        }
        match links.get_mut(&(from.clone(), to.clone())) {
            Some(held) => {
                held.result = worse(held.result, c.result);
                if held.protocol != c.protocol {
                    held.protocol.clear();
                }
                held.firewalls.retain(|f| c.firewalls.contains(f));
            }
            None => {
                let mut link = c.clone();
                (link.from, link.to) = (from.clone(), to.clone());
                links.insert((from, to), link);
            }
        }
    }
    let mut one = all.clone();
    one.model.places = places;
    one.parts.retain(|p| !stands.contains_key(&id_of(p)));
    one.parts.extend(merged.into_values());
    one.connections = links.into_values().collect();
    one.holds = stands;
    one.subtitle = "Environments and zones: every app".into();
    one
}

const GRID: owned::Kind = owned::Kind {
    infix: ".zones",
    separator: '-',
    tag: "tenet-grid",
};

/// Draw the grids beside the design, and remove those no longer wanted.
pub(super) fn write(file: &std::path::Path, checked: &Checked) -> Result<(), String> {
    let mut wanted = Vec::new();
    if let Some(all) = whole(checked.arch, checked.findings, checked.blocks, checked.ran) {
        if all.used.len() < 2 {
            wanted.push((String::new(), picture(&all, None)));
        } else {
            wanted.push((String::new(), picture(&summary(&all), None)));
            let mut blocks = all.used.clone();
            blocks.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            // A block in a folder is named for the folder and itself.
            let keys = owned::keys(blocks.iter().map(|b| b.replace('/', "-")).collect());
            for (key, block) in keys.into_iter().zip(&blocks) {
                wanted.push((key, picture(&of_block(&all, block), None)));
            }
        }
    }
    owned::write_set(file, &GRID, wanted)
}

pub(super) fn stale(file: &std::path::Path, message: &str) -> Result<(), String> {
    owned::stale_set(file, &GRID, &[message.to_string()])
}
