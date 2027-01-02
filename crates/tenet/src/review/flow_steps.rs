//! A journey read down the page (`flow-steps.mjs`): its parts stand across the top, grouped by zone, with a line
//! down the page where a firewall stands, and each step is an arrow of its own with its words above it.

use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use super::context::Boxed;
use super::context_draw::{
    AMBER, GREY, INK, Placed, RED, Rect, box_svg, circle, contents, lines_of, status_look, text,
};
use super::journeys::{Flows, Journey, Step, boxes_of, detail, marks_of};
use crate::design::{js, listed, truthy, zones};
use crate::draw::shapes::{n, round, text_width};

const BOX: f64 = 210.0;
const GAP: f64 = 32.0;
const TRACK: f64 = 14.0;
const MARGIN: f64 = 24.0;
const WORDS: f64 = 300.0;
const LINE: &str = "#6B7280";
const WALL: &str = "#374151";
/// Text that a dashed line or a firewall may pass behind.
const HALO: &str = r##"stroke="#FFFFFF" stroke-width="4" paint-order="stroke""##;

struct Look {
    colour: &'static str,
    width: f64,
    dash: &'static str,
    marker: &'static str,
}

fn look_of(result: Option<&str>) -> Option<Look> {
    let (colour, width, dash, marker) = match result {
        Some("failed") => (RED, 2.4, "", "failed"),
        Some("to validate") => (AMBER, 1.8, "4 3", "to-validate"),
        _ => return None,
    };
    Some(Look {
        colour,
        width,
        dash,
        marker,
    })
}

struct Group {
    name: Option<String>,
    boxes: Vec<Boxed>,
}

/// The groups of the columns: by environment and zone, in the order the design declares them, outside first.
fn groups_of(arch: &Value, mut boxes: Vec<Boxed>) -> Vec<Group> {
    let Some(model) = zones::zones_of(arch).filter(|m| truthy(m)) else {
        return vec![Group { name: None, boxes }];
    };
    let ids = |name: &str| -> Vec<&Value> {
        let all = listed(model.get(name));
        all.into_iter().map(|one| &one["id"]).collect()
    };
    let (zone_ids, environment_ids) = (ids("zones"), ids("environments"));
    let name_of = |list: &str, id: &Value| {
        listed(model.get(list))
            .into_iter()
            .find(|one| one["id"] == *id)
            .and_then(|one| one.get("name"))
            .filter(|name| !name.is_null())
            .cloned()
    };
    let at = |b: &Boxed| {
        let place = &model["places"][b.id.as_str()];
        (place["zone"].clone(), place["environment"].clone())
    };
    let index = |list: &[&Value], id: &Value| {
        list.iter()
            .position(|one| *one == id)
            .map_or(-1.0, |i| i as f64)
    };
    // People first and third parties last, whichever environments stand between them.
    let order = |b: &Boxed| {
        let (zone, environment) = at(b);
        if zone == "internet" {
            -1.0
        } else if zone == "external" {
            f64::INFINITY
        } else {
            index(&environment_ids, &environment) * zone_ids.len() as f64 + index(&zone_ids, &zone)
        }
    };
    let several = boxes
        .iter()
        .map(|b| at(b).1)
        .filter(|e| !e.is_null())
        .map(|e| e.to_string())
        .collect::<IndexSet<_>>()
        .len()
        > 1;
    boxes.sort_by(|a, b| order(a).total_cmp(&order(b)));
    let mut groups: IndexMap<String, Group> = IndexMap::new();
    for boxed in boxes {
        let (zone, environment) = at(&boxed);
        let zone_name = name_of("zones", &zone).unwrap_or_else(|| zone.clone());
        let env = name_of("environments", &environment).filter(truthy);
        let key = format!("{environment} {zone}");
        groups
            .entry(key)
            .or_insert_with(|| Group {
                name: match env {
                    Some(env) if several => {
                        Some(format!("{} · {}", js::text(&env), js::text(&zone_name)))
                    }
                    _ => (!zone_name.is_null()).then(|| js::text(&zone_name)),
                },
                boxes: Vec::new(),
            })
            .boxes
            .push(boxed);
    }
    groups.into_values().collect()
}

struct Arrow<'a> {
    /// Which step of the journey it is.
    step: usize,
    names: &'a [String],
    a: usize,
    b: usize,
}

struct Wall {
    name: String,
    /// The column it comes before.
    edge: usize,
    x: f64,
    top: f64,
}

/// Where each firewall's line stands. A step passing it has columns on both sides; the lines are as few as can be,
/// and each is where the fewest arrows cross it without passing it.
fn place_walls(arrows: &[Arrow], edges: &[usize], side: impl Fn(&str) -> i32) -> Vec<Wall> {
    struct Span<'a> {
        low: usize,
        high: usize,
        names: &'a [String],
    }
    let spans: Vec<Span> = arrows
        .iter()
        .map(|a| Span {
            low: a.a.min(a.b),
            high: a.a.max(a.b),
            names: a.names,
        })
        .collect();
    let mut walls = Vec::new();
    let names: IndexSet<&String> = spans.iter().flat_map(|s| s.names).collect();
    for name in names {
        let mut left: Vec<&Span> = spans
            .iter()
            .filter(|s| s.names.contains(name) && s.low != s.high)
            .collect();
        while !left.is_empty() {
            let across = |s: &Span, edge: usize| s.low < edge && edge <= s.high;
            let covers = |edge: usize| left.iter().filter(|s| across(s, edge)).count();
            let strays = |edge: usize| {
                spans
                    .iter()
                    .filter(|s| !s.names.contains(name) && across(s, edge))
                    .count()
            };
            // Next to the outside party it guards against: further in, it would draw protected parts as exposed.
            let towards = side(name);
            let best = edges
                .iter()
                .copied()
                .filter(|&e| covers(e) > 0)
                .min_by(|&p, &q| {
                    let nearer = match towards {
                        1 => p.cmp(&q),
                        -1 => q.cmp(&p),
                        _ => std::cmp::Ordering::Equal,
                    };
                    covers(q)
                        .cmp(&covers(p))
                        .then(nearer)
                        .then(strays(p).cmp(&strays(q)))
                        .then(q.cmp(&p))
                });
            let Some(edge) = best else {
                break;
            };
            walls.push(Wall {
                name: name.clone(),
                edge,
                x: 0.0,
                top: 0.0,
            });
            left.retain(|s| !across(s, edge));
        }
    }
    walls.sort_by_key(|w| w.edge);
    walls
}

fn wide(rows: &[String], size: f64) -> f64 {
    rows.iter().map(|r| text_width(r, size)).fold(0.0, f64::max)
}

/// A line that wraps as it is put on the page, moving down it.
fn put(
    parts: &mut Vec<String>,
    y: &mut f64,
    content: &str,
    x: f64,
    size: f64,
    attrs: &str,
    (step, room): (f64, f64),
) {
    for row in lines_of(content, size, room) {
        parts.push(text(x, *y, &row, size, attrs));
        *y += step;
    }
}

pub(super) fn draw(arch: &Value, flows: &Flows, journey: &Journey) -> String {
    let found = boxes_of(arch, journey, flows);
    let shown: HashSet<String> = found.iter().map(|b| b.id.clone()).collect();
    let groups = groups_of(arch, found);
    let names: Vec<(Option<String>, usize)> = groups
        .iter()
        .map(|g| (g.name.clone(), g.boxes.len()))
        .collect();
    let mut boxes: Vec<Boxed> = groups.into_iter().flat_map(|g| g.boxes).collect();
    let column: HashMap<String, usize> = boxes
        .iter()
        .enumerate()
        .map(|(i, b)| (b.id.clone(), i))
        .collect();
    let marks = marks_of(flows, journey, &shown);
    let at = |end: &Option<String>| end.as_ref().and_then(|id| column.get(id)).copied();

    let arrows: Vec<Arrow> = journey
        .steps
        .iter()
        .enumerate()
        .filter_map(|(i, step)| {
            Some(Arrow {
                step: i,
                names: &step.firewalls,
                a: at(&step.from)?,
                b: at(&step.to)?,
            })
        })
        .collect();
    // A firewall stands between two groups, never inside one.
    let edges: Vec<usize> = names
        .iter()
        .take(names.len().saturating_sub(1))
        .scan(0, |sum, (_, count)| {
            *sum += count;
            Some(*sum)
        })
        .collect();
    let model = zones::zones_of(arch);
    let sides: HashMap<String, i32> = listed(model.and_then(|m| m.get("firewalls")))
        .into_iter()
        .map(|f| {
            let guards = listed(f.get("guards"));
            let guards = |zone: &str| guards.iter().any(|g| *g == zone);
            let side = if guards("internet") {
                1
            } else if guards("external") {
                -1
            } else {
                0
            };
            (flows.label(&js::text(&f["id"])).to_string(), side)
        })
        .collect();
    let mut walls = place_walls(&arrows, &edges, |name| {
        sides.get(name).copied().unwrap_or(0)
    });

    // Columns, with more room where lines stand between them.
    let mut x = MARGIN;
    let mut columns = Vec::new();
    let mut heights: f64 = 0.0;
    for (i, boxed) in boxes.iter_mut().enumerate() {
        let count = walls.iter().filter(|w| w.edge == i).count();
        if i > 0 {
            x += match count {
                0 => GAP,
                count => GAP.max(TRACK * (count + 1) as f64),
            };
        }
        for (k, wall) in walls.iter_mut().filter(|w| w.edge == i).enumerate() {
            wall.x = round(x - TRACK * (count - k) as f64);
        }
        boxed.failed = marks.failed.contains(&boxed.id);
        let (rows, height) = contents(boxed, boxed.failed);
        heights = heights.max(height);
        columns.push((x, rows, height));
        x += BOX;
    }
    let width = walls
        .iter()
        .map(|w| w.x + 8.0 + WORDS.min(text_width(&w.name, 11.0)) + MARGIN)
        .fold(640f64.max(x + MARGIN), f64::max);
    let width = (width + 0.5).floor();

    let marker = |name: &str, colour: &str| {
        format!(
            r#"<marker id="flow-arrow-{name}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L9 4.5L0 9z" fill="{colour}"/></marker>"#
        )
    };
    let mut parts = vec![
        format!(
            "<defs>{}{}{}</defs>",
            marker("plain", LINE),
            marker("failed", RED),
            marker("to-validate", AMBER)
        ),
        r##"<rect width="100%" height="100%" fill="#FFFFFF"/>"##.to_string(),
    ];
    let mut y = 30.0;
    let bold = |colour: &str| format!(r#"font-weight="bold" fill="{colour}""#);
    let room = width - MARGIN - MARGIN;
    put(
        &mut parts,
        &mut y,
        &journey.name,
        MARGIN,
        19.0,
        &bold(INK),
        (22.0, room),
    );
    for (content, colour) in &marks.warnings {
        put(
            &mut parts,
            &mut y,
            content,
            MARGIN,
            12.0,
            &bold(colour),
            (18.0, room),
        );
    }

    // Each firewall's name has a row of its own and starts at its line, so no other line passes through it.
    for wall in &mut walls {
        let rows = lines_of(&wall.name, 11.0, WORDS.min(width - wall.x - 8.0 - MARGIN));
        wall.top = y - 11.0;
        for (i, row) in rows.iter().enumerate() {
            let at = y + i as f64 * 14.0;
            parts.push(text(wall.x + 6.0, at, row, 11.0, &bold(WALL)));
        }
        y += rows.len() as f64 * 14.0 + 4.0;
    }

    let mut first = 0;
    let mut named = Vec::new();
    for (name, count) in &names {
        if *count > 0 {
            let last = first + count - 1;
            if let Some(name) = name {
                let (left, right) = (columns[first].0, columns[last].0);
                named.push((name, left, right + BOX - left));
            }
        }
        first += count;
    }
    let headers: Vec<Vec<String>> = named
        .iter()
        .map(|(name, _, wide)| lines_of(name, 12.0, wide - 12.0))
        .collect();
    let band = headers
        .iter()
        .map(Vec::len)
        .max()
        .map_or(0.0, |rows| rows as f64 * 15.0 + 8.0);
    for ((_, left, wide), header) in named.iter().zip(&headers) {
        parts.push(format!(
            r##"<rect x="{}" y="{}" width="{}" height="{}" rx="6" fill="#EEF1F5"/>"##,
            n(round(*left)),
            n(y - 6.0),
            n(*wide),
            n(band)
        ));
        for (k, row) in header.iter().enumerate() {
            let at = y + 9.0 + k as f64 * 15.0;
            parts.push(text(left + 6.0, at, row, 12.0, &bold(GREY)));
        }
    }
    y += if band > 0.0 { band + 4.0 } else { 0.0 };

    let top = y;
    let under = top + heights.max(0.0);
    let centre = |i: usize| round(columns[i].0 + BOX / 2.0);

    // The steps, one block under another.
    y = under + 18.0;
    let mut words = Vec::new();
    for (i, step) in journey.steps.iter().enumerate() {
        let arrow = arrows.iter().find(|a| a.step == i);
        let (from, to) = arrow.map_or((MARGIN, MARGIN), |a| (centre(a.a), centre(a.b)));
        let room = (width - 2.0 * MARGIN - 24.0).min(WORDS.max((to - from).abs() - 40.0));
        let said = match arrow {
            Some(_) => lines_of(&step.says, 11.5, room),
            None => lines_of(&unshown(flows, step), 11.5, room),
        };
        let mut more = detail(step, |status| status_look(status).word.to_lowercase());
        if arrow.is_none() {
            more.extend(step.why.iter().cloned());
        }
        let more = lines_of(&more.join(" · "), 10.5, room);
        let block = wide(&said, 11.5).max(wide(&more, 10.5)).ceil() + 24.0;
        let left = round(MARGIN.max((width - MARGIN - block).min((from + to) / 2.0 - block / 2.0)));
        let look = look_of(step.result);
        let tint = look.as_ref().map_or(INK, |l| l.colour);
        words.push(circle(left + 9.0, y + 8.0, &js::number_text(step.n), tint));
        for row in &said {
            let attrs = format!(r#"fill="{INK}" {HALO}"#);
            words.push(text(left + 24.0, y + 12.0, row, 11.5, &attrs));
            y += 15.0;
        }
        if let Some(arrow) = arrow {
            let line = y + 8.0;
            // A firewall drawn as two lines is still passed once.
            let mut passed = IndexMap::new();
            for wall in &walls {
                if step.firewalls.contains(&wall.name)
                    && wall.x > from.min(to)
                    && wall.x < from.max(to)
                {
                    passed.entry(&wall.name).or_insert(wall.x);
                }
            }
            // A part that calls itself gets a small loop.
            let path = match arrow.a == arrow.b {
                true => format!("M{} {}h34v12h-34", n(from), n(line - 6.0)),
                false => format!("M{} {}L{} {}", n(from), n(line), n(to), n(line)),
            };
            let (colour, thick, dash, marker) =
                look.as_ref().map_or((LINE, 1.6, "", "plain"), |l| {
                    (l.colour, l.width, l.dash, l.marker)
                });
            let dash = match dash {
                "" => String::new(),
                dash => format!(r#" stroke-dasharray="{dash}""#),
            };
            parts.push(format!(
                r#"<path class="tenet-line" d="{path}" fill="none" stroke="{colour}" stroke-width="{}"{dash} marker-end="url(#flow-arrow-{marker})"/>"#,
                n(thick)
            ));
            words.extend(passed.into_values().map(|at| {
                format!(
                    r#"<circle cx="{}" cy="{}" r="4.5" fill="{WALL}"/>"#,
                    n(at),
                    n(line)
                )
            }));
            y += 20.0;
        }
        let colour = look.as_ref().map_or(GREY, |l| l.colour);
        for row in &more {
            let attrs = format!(r#"fill="{colour}" {HALO}"#);
            words.push(text(left + 24.0, y + 9.0, row, 10.5, &attrs));
            y += 14.0;
        }
        y += 14.0;
    }
    let bottom = y;

    // Lines down the page go behind the arrows and words.
    let mut behind: Vec<String> = columns
        .iter()
        .enumerate()
        .map(|(i, (_, _, height))| {
            format!(
                r##"<line x1="{x}" y1="{}" x2="{x}" y2="{}" stroke="#9AA4B2" stroke-dasharray="3 5"/>"##,
                n(round(top + height)),
                n(bottom),
                x = n(centre(i))
            )
        })
        .collect();
    behind.extend(walls.iter().map(|w| {
        format!(
            r#"<line class="tenet-wall" x1="{x}" y1="{}" x2="{x}" y2="{}" stroke="{WALL}" stroke-width="3"/>"#,
            n(w.top),
            n(bottom),
            x = n(w.x)
        )
    }));
    parts.splice(2..2, behind);
    for (boxed, (left, rows, height)) in boxes.iter().zip(columns) {
        let rect = Rect {
            x: left,
            y: top,
            width: BOX,
            height,
        };
        parts.push(box_svg(boxed, &Placed::new(rect, rows), boxed.failed));
    }
    parts.extend(words);
    if !walls.is_empty() {
        y = bottom + 8.0;
        let content = "A thick line is a firewall. A dot is where a step passes it; an arrow without a dot only crosses it on the page.";
        let grey = format!(r#"fill="{GREY}""#);
        put(
            &mut parts,
            &mut y,
            content,
            MARGIN,
            11.0,
            &grey,
            (15.0, room),
        );
    }
    let (width, height) = (n(width), n((y + 16.0).ceil()));
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\">\n{}\n</svg>\n",
        parts.join("\n")
    )
}

/// The words of a step that has no arrow, which must say which parts it is about.
fn unshown(flows: &Flows, step: &Step) -> String {
    match (&step.from, &step.to) {
        (Some(from), Some(to)) => {
            format!("{} → {}: {}", flows.label(from), flows.label(to), step.says)
        }
        _ => step.says.clone(),
    }
}
