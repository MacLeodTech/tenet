//! The overview's own placing (`rows.mjs`): boxes in rows that wrap, and every line in the gaps between the rows or
//! in the lanes at the left, so none crosses a box. Lines from one source share their way; others never do.

use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};
use serde_json::Value;

use super::layout::{Label, Placed, PlacedBox, PlacedLine};
use super::shapes::{Size, round, text_width};
use crate::design::{js, listed};

/// The picture adds its margins to this.
const MAX_WIDTH: f64 = 1560.0;
/// Between boxes in a row.
const GAP: f64 = 24.0;
/// Between lines that run side by side.
const LANE: f64 = 9.0;
/// Between lines that reach one side of a box: room for a protocol.
const PORT: f64 = 44.0;
const CAPTION: f64 = 18.0;

/// Parts that start a row of their own, and what the row is called.
#[derive(Debug)]
pub struct Band {
    pub caption: Option<&'static str>,
    pub ids: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Side {
    Top,
    Bottom,
}

/// What a port is for: every line out of a box's side shares one, each line in has its own.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Use {
    Out,
    In(usize),
}

struct Edge<'a> {
    relationship: &'a Value,
    source: String,
    target: String,
    leaves: Side,
    arrives: Side,
    exit_gap: usize,
    entry_gap: usize,
}

struct Box {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    row: usize,
}

struct Row {
    boxes: Vec<String>,
    width: f64,
    height: f64,
}

pub(super) fn place(arch: &Value, size_of: &dyn Fn(&Value) -> Size, bands: &[Band]) -> Placed {
    let id_of = |node: &Value| js::text(&node["unique-id"]);
    let nodes: HashMap<String, &Value> = listed(arch.get("nodes"))
        .into_iter()
        .map(|n| (id_of(n), n))
        .collect();
    let mut edges: Vec<Edge> = listed(arch.get("relationships"))
        .into_iter()
        .filter_map(|relationship| {
            let c = relationship.get("relationship-type")?.get("connects")?;
            let end = |name: &str| js::text(&c[name]["node"]);
            let (source, target) = (end("source"), end("destination"));
            (nodes.contains_key(&source) && nodes.contains_key(&target)).then_some(Edge {
                relationship,
                source,
                target,
                leaves: Side::Bottom,
                arrives: Side::Top,
                exit_gap: 0,
                entry_gap: 0,
            })
        })
        .collect();
    let sources: IndexSet<String> = edges.iter().map(|e| e.source.clone()).collect();
    let mut into: HashMap<&str, usize> = HashMap::new();
    for e in &edges {
        *into.entry(&e.target).or_default() += 1;
    }

    // Rows, leaving room at the left for a lane for every source.
    let room = 600f64.max(MAX_WIDTH - sources.len() as f64 * LANE - 24.0);
    let mut boxes: IndexMap<String, Box> = IndexMap::new();
    let mut grid: Vec<Row> = Vec::new();
    let mut captions: Vec<(&str, usize)> = Vec::new();
    for band in bands {
        let mut open = false;
        if let Some(caption) = band.caption
            && !band.ids.is_empty()
        {
            captions.push((caption, grid.len()));
        }
        for id in &band.ids {
            let size = size_of(nodes.get(id).copied().unwrap_or(&Value::Null));
            let count = into.get(id.as_str()).copied().unwrap_or(0);
            let width = size.width.max(room.min((count + 2) as f64 * PORT));
            if !open || grid.last().is_none_or(|r| r.width + GAP + width > room) {
                grid.push(Row {
                    boxes: Vec::new(),
                    width: -GAP,
                    height: 0.0,
                });
                open = true;
            }
            let at = grid.len() - 1;
            let row = &mut grid[at];
            row.boxes.push(id.clone());
            row.width += GAP + width;
            row.height = row.height.max(size.height);
            boxes.insert(
                id.clone(),
                Box {
                    x: 0.0,
                    y: 0.0,
                    width,
                    height: size.height,
                    row: at,
                },
            );
        }
    }
    edges.retain(|e| boxes.contains_key(&e.source) && boxes.contains_key(&e.target));

    // Gap g is above row g. A line leaves its source downwards unless its target is higher up, and arrives from above
    // only when its target is lower down.
    for e in &mut edges {
        let (from, to) = (boxes[&e.source].row, boxes[&e.target].row);
        e.leaves = if to < from { Side::Top } else { Side::Bottom };
        e.arrives = if to > from { Side::Top } else { Side::Bottom };
        e.exit_gap = if e.leaves == Side::Top {
            from
        } else {
            from + 1
        };
        e.entry_gap = if e.arrives == Side::Top { to } else { to + 1 };
    }
    let trunks: Vec<&String> = sources
        .iter()
        .filter(|s| {
            edges
                .iter()
                .any(|e| e.source == **s && e.exit_gap != e.entry_gap)
        })
        .collect();
    let left = match trunks.len() {
        0 => 0.0,
        count => 16.0 + count as f64 * LANE,
    };
    let across = grid
        .iter()
        .map(|r| r.width)
        .chain(captions.iter().map(|(text, _)| text_width(text, 12.0)))
        .fold(0.0, f64::max);
    for row in &grid {
        let mut x = left + (across - row.width) / 2.0;
        for id in &row.boxes {
            boxes[id].x = x;
            x += boxes[id].width + GAP;
        }
    }

    // Where on a box each line leaves and arrives: spread along the side, in the order of where they come from.
    let mut ports: IndexMap<(String, Side), IndexMap<Use, f64>> = IndexMap::new();
    let middle = |id: &str| boxes[id].x + boxes[id].width / 2.0;
    for (i, e) in edges.iter().enumerate() {
        ports
            .entry((e.source.clone(), e.leaves))
            .or_default()
            .insert(Use::Out, middle(&e.target));
        let towards = match e.exit_gap == e.entry_gap {
            true => middle(&e.source),
            false => 0.0,
        };
        ports
            .entry((e.target.clone(), e.arrives))
            .or_default()
            .insert(Use::In(i), towards);
    }
    let mut used: Vec<Vec<f64>> = vec![Vec::new(); grid.len() + 1];
    for ((id, side), wanted) in &mut ports {
        let own = &boxes[id];
        let gap = &mut used[if *side == Side::Top {
            own.row
        } else {
            own.row + 1
        }];
        let mut order: Vec<(Use, f64)> = wanted.iter().map(|(k, v)| (*k, *v)).collect();
        order.sort_by(|a, b| a.1.total_cmp(&b.1));
        let count = order.len() as f64;
        for (i, (key, _)) in order.into_iter().enumerate() {
            let mut x = own.x + own.width * (i + 1) as f64 / (count + 1.0);
            // Not on the line of a box in the other row.
            for _ in 0..20 {
                if !gap.iter().any(|other| (other - x).abs() < 6.0) {
                    break;
                }
                x += 6.0;
            }
            gap.push(x);
            wanted.insert(key, round(x));
        }
    }

    // The gaps: a caption, the protocols of lines arriving from below, the lanes, and those of lines from above.
    let lanes: Vec<Vec<&String>> = (0..used.len())
        .map(|g| {
            sources
                .iter()
                .filter(|s| {
                    edges
                        .iter()
                        .any(|e| e.source == **s && (e.exit_gap == g || e.entry_gap == g))
                })
                .collect()
        })
        .collect();
    let mut top = 0.0;
    let mut lane_top = vec![0.0; grid.len() + 1];
    let mut said = Vec::new();
    for g in 0..=grid.len() {
        let caption = captions.iter().find(|(_, row)| *row == g);
        let arrives = |side| edges.iter().any(|e| e.entry_gap == g && e.arrives == side);
        let (under, over) = (arrives(Side::Bottom), arrives(Side::Top));
        let mut above = if caption.is_some() { CAPTION } else { 0.0 };
        above += if under {
            30.0
        } else if g > 0 && !lanes[g].is_empty() {
            12.0
        } else {
            0.0
        };
        if let Some((text, _)) = caption {
            said.push((text.to_string(), round(left), round(top + 12.0)));
        }
        lane_top[g] = top + above;
        let wide = match lanes[g].len() {
            0 => 0.0,
            count => (count - 1) as f64 * LANE + if over { 30.0 } else { 12.0 },
        };
        let least = if g > 0 && g < grid.len() { 24.0 } else { 0.0 };
        top += f64::max(above + wide, least);
        let Some(row) = grid.get(g) else {
            break;
        };
        for id in &row.boxes {
            boxes[id].y = top;
        }
        top += row.height;
    }

    let lines = edges
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let (source, target) = (&boxes[&e.source], &boxes[&e.target]);
            let from = ports[&(e.source.clone(), e.leaves)][&Use::Out];
            let to = ports[&(e.target.clone(), e.arrives)][&Use::In(i)];
            let lane = |g: usize| {
                let at = lanes[g].iter().position(|s| **s == e.source).unwrap_or(0);
                lane_top[g] + at as f64 * LANE
            };
            let edge = |b: &Box, side| match side {
                Side::Top => b.y,
                Side::Bottom => b.y + b.height,
            };
            let trunk = trunks.iter().position(|s| **s == e.source).unwrap_or(0);
            let trunk = 8.0 + trunk as f64 * LANE;
            let mut way = vec![(from, edge(source, e.leaves)), (from, lane(e.exit_gap))];
            if e.exit_gap != e.entry_gap {
                way.extend([(trunk, lane(e.exit_gap)), (trunk, lane(e.entry_gap))]);
            }
            way.extend([(to, lane(e.entry_gap)), (to, edge(target, e.arrives))]);
            let label = e.relationship["protocol"]
                .as_str()
                .filter(|p| !p.is_empty())
                .map(|text| {
                    let width = text_width(text, 9.5).ceil() + 8.0;
                    let y = match e.arrives {
                        Side::Top => target.y - 24.0,
                        Side::Bottom => target.y + target.height + 11.0,
                    };
                    Label {
                        text: text.to_string(),
                        x: round(to - width / 2.0),
                        y: round(y),
                        width,
                        height: 12.0,
                    }
                });
            PlacedLine {
                relationship: e.relationship.clone(),
                variant: "connects".into(),
                points: way.into_iter().map(|(x, y)| (round(x), round(y))).collect(),
                label,
            }
        })
        .collect();

    Placed {
        width: (left + across).ceil(),
        height: top.ceil(),
        boxes: boxes
            .into_iter()
            .map(|(id, b)| PlacedBox {
                id,
                x: round(b.x),
                y: round(b.y),
                width: b.width,
                height: b.height,
                depth: 0,
                group: false,
            })
            .collect(),
        lines,
        captions: said,
        limited: false,
    }
}
