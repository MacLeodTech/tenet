//! Where each part of a zoned design goes (`grid.mjs`): environments are columns, zones are rows, and a firewall
//! is a bar on the border it guards. Nothing is solved for: a part's place in the design decides its place.

use indexmap::IndexMap;
use serde_json::Value;

use crate::design::{js, listed, truthy, zones};
use crate::draw::shapes::{Size, text_width};

const LEFT: f64 = 130.0;
const HEADER: f64 = 34.0;
const PAD: f64 = 16.0;
const GAP: f64 = 48.0;
const GUTTER: f64 = 24.0;
const BAR: f64 = 14.0;
const LEVEL: f64 = 18.0;
const MIN_COLUMN: f64 = 200.0;

#[derive(Clone)]
pub struct Environment {
    pub id: String,
    pub name: String,
    pub production: bool,
}

#[derive(Clone)]
pub struct Zone {
    pub id: String,
    pub name: String,
    pub cloud: Option<String>,
}

#[derive(Clone)]
pub struct Wall {
    pub id: String,
    pub guards: [String; 2],
    pub environment: Option<String>,
}

#[derive(Clone)]
pub struct Spot {
    pub zone: String,
    pub environment: Option<String>,
}

/// The zones of a design, and where each part stands in them.
#[derive(Clone, Default)]
pub struct Model {
    pub environments: Vec<Environment>,
    pub zones: Vec<Zone>,
    pub firewalls: Vec<Wall>,
    pub places: IndexMap<String, Spot>,
}

fn maybe(value: &Value) -> Option<String> {
    (!value.is_null()).then(|| js::text(value))
}

impl Model {
    /// The model tenet wrote into a zoned design, or nothing.
    pub fn of(arch: &Value) -> Option<Model> {
        let model = zones::zones_of(arch)?;
        let text = |v: &Value| js::text(v);
        let list = |name: &str| listed(model.get(name));
        let places = model.get("places").and_then(Value::as_object);
        Some(Model {
            environments: list("environments")
                .into_iter()
                .map(|e| Environment {
                    id: text(&e["id"]),
                    name: text(&e["name"]),
                    production: truthy(&e["production"]),
                })
                .collect(),
            zones: list("zones")
                .into_iter()
                .map(|z| Zone {
                    id: text(&z["id"]),
                    name: text(&z["name"]),
                    cloud: maybe(&z["cloud"]),
                })
                .collect(),
            firewalls: list("firewalls")
                .into_iter()
                .map(|f| Wall {
                    id: text(&f["id"]),
                    guards: [text(&f["guards"][0]), text(&f["guards"][1])],
                    environment: maybe(&f["environment"]),
                })
                .collect(),
            places: places
                .into_iter()
                .flatten()
                .map(|(id, spot)| {
                    let spot = Spot {
                        zone: text(&spot["zone"]),
                        environment: maybe(&spot["environment"]),
                    };
                    (id.clone(), spot)
                })
                .collect(),
        })
    }
}

/// `Math.round`.
pub(super) fn round_half_up(value: f64) -> f64 {
    let down = value.floor();
    if value - down >= 0.5 {
        down + 1.0
    } else {
        down
    }
}

#[derive(Clone)]
pub struct Boxed {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub row: usize,
    pub column: Option<String>,
}

#[derive(Clone)]
pub struct Bar {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub vertical: bool,
    /// How far a bar across the page reaches over the gutters: its start and width.
    pub reach: Option<(f64, f64)>,
}

#[derive(Clone)]
pub struct Column {
    pub id: String,
    pub name: String,
    pub x: f64,
    pub width: f64,
}

#[derive(Clone)]
pub struct Row {
    pub name: String,
    pub cloud: Option<String>,
    pub y: f64,
    pub height: f64,
}

/// A gap between columns or rows: where it starts for lines, and how much room it has for them.
#[derive(Clone, Copy)]
pub struct Channel {
    pub at: f64,
    pub room: f64,
    start: f64,
}

#[derive(Clone)]
pub struct Line {
    pub points: Vec<(f64, f64)>,
    pub id: String,
}

pub struct Placed {
    pub width: f64,
    pub height: f64,
    pub columns: Vec<Column>,
    pub rows: Vec<Row>,
    pub boxes: Vec<Boxed>,
    pub bars: Vec<Bar>,
    pub column_channels: Vec<Channel>,
    pub row_channels: Vec<Channel>,
    pub lines: Vec<Line>,
}

/// The room asked for in the gaps.
#[derive(Default)]
pub struct Gutters {
    pub gap: Option<f64>,
    pub rows: Vec<f64>,
    pub columns: Vec<f64>,
}

struct Standing {
    id: String,
    rows: bool,
    gap: usize,
    column: Option<String>,
    level: usize,
}

/// The gap each firewall stands in: next to the first of the two names, on the side of the second.
fn bars_of(model: &Model, rows: &[Zone]) -> Vec<Standing> {
    let environment = |name: &str| model.environments.iter().position(|e| e.id == name);
    // The rows a name stands for: a zone's own, or all of a cloud's.
    let rows_of = |name: &str| -> Vec<usize> {
        rows.iter()
            .enumerate()
            .filter(|(_, r)| r.id == name || r.cloud.as_deref() == Some(name))
            .map(|(i, _)| i)
            .collect()
    };
    let mut bars = Vec::new();
    for wall in &model.firewalls {
        let [a, b] = &wall.guards;
        let standing = |rows, gap, column| Standing {
            id: wall.id.clone(),
            rows,
            gap,
            column,
            level: 0,
        };
        if let Some(i) = environment(a) {
            let j = environment(b);
            let gap = if j.is_some_and(|j| j > i) { i + 1 } else { i };
            bars.push(standing(false, gap, None));
            continue;
        }
        let (first, second) = (rows_of(a), rows_of(b));
        if first.is_empty() || second.is_empty() {
            continue;
        }
        // Two clouds meet wherever rows of one give way to rows of the other; two zones meet beside the first named.
        let cloud = !rows.iter().any(|r| r.id == *a);
        let mut ordered: Vec<usize> = first.iter().chain(&second).copied().collect();
        ordered.sort_unstable();
        let gaps: Vec<usize> = if cloud {
            (1..ordered.len())
                .filter(|&k| first.contains(&ordered[k]) != first.contains(&ordered[k - 1]))
                .map(|k| ordered[k])
                .collect()
        } else {
            vec![if second[0] > first[0] {
                first[0] + 1
            } else {
                first[0]
            }]
        };
        for gap in gaps {
            bars.push(standing(true, gap, wall.environment.clone()));
        }
    }
    bars
}

pub fn place(
    model: &Model,
    parts: &[Value],
    size_of: &dyn Fn(&Value) -> Size,
    gutters: &Gutters,
) -> Placed {
    let id_of = |n: &Value| js::text(&n["unique-id"]);
    let sizes: IndexMap<String, Size> = parts.iter().map(|n| (id_of(n), size_of(n))).collect();
    let spot = |id: &str| model.places.get(id);
    let in_zone = |zone: &str| -> Vec<String> {
        parts
            .iter()
            .map(id_of)
            .filter(|id| spot(id).is_some_and(|s| s.zone == zone))
            .collect()
    };
    let guarded = |name: &str| {
        model
            .firewalls
            .iter()
            .any(|f| f.guards.iter().any(|g| g == name))
    };
    let outside = |id: &str, name: &str| Zone {
        id: id.into(),
        name: name.into(),
        cloud: None,
    };
    let zones: Vec<Zone> = std::iter::once(outside("internet", "Internet"))
        .chain(model.zones.iter().cloned())
        .chain([outside("external", "Third parties")])
        .filter(|z| {
            !in_zone(&z.id).is_empty()
                || guarded(&z.id)
                || z.cloud
                    .as_deref()
                    .is_some_and(|c| !c.is_empty() && guarded(c))
        })
        .collect();
    let mut bars = bars_of(model, &zones);
    // Bars that would cover each other are stacked.
    let mut levels: IndexMap<(bool, usize), usize> = IndexMap::new();
    for bar in &mut bars {
        let taken = levels.entry((bar.rows, bar.gap)).or_default();
        bar.level = *taken;
        *taken += 1;
    }
    let reserved = |rows: bool, gap: usize| *levels.get(&(rows, gap)).unwrap_or(&0) as f64 * LEVEL;

    let between = gutters.gap.unwrap_or(GAP);
    let line_width = |ids: &[String]| {
        ids.iter().fold(0.0, |sum, id| sum + sizes[id].width)
            + between * ids.len().saturating_sub(1) as f64
    };
    let cell = |zone: &str, environment: &str| -> Vec<String> {
        in_zone(zone)
            .into_iter()
            .filter(|id| spot(id).is_some_and(|s| s.environment.as_deref() == Some(environment)))
            .collect()
    };
    let mut columns: Vec<Column> = model
        .environments
        .iter()
        .map(|e| Column {
            id: e.id.clone(),
            name: e.name.clone(),
            x: 0.0,
            width: zones
                .iter()
                .map(|r| line_width(&cell(&r.id, &e.id)) + 2.0 * PAD)
                .fold(MIN_COLUMN, f64::max),
        })
        .collect();
    // A long line of third parties widens the grid under it.
    let wide = zones::OUTSIDE
        .iter()
        .map(|z| line_width(&in_zone(z)) + 2.0 * PAD)
        .fold(0.0, f64::max);
    let short = wide - columns.iter().fold(0.0, |sum, c| sum + c.width);
    if short > 0.0 {
        let each = (short / columns.len() as f64).ceil();
        columns.iter_mut().for_each(|c| c.width += each);
    }

    let left = zones
        .iter()
        .map(|r| text_width(&r.name, 13.0).ceil() + GUTTER)
        .fold(LEFT, f64::max);
    let mut column_channels = Vec::new();
    let mut x = left;
    for i in 0..=columns.len() {
        let room = gutters.columns.get(i).copied().unwrap_or(GUTTER);
        let taken = reserved(false, i);
        column_channels.push(Channel {
            at: x + taken,
            room,
            start: x,
        });
        x += room + taken;
        if let Some(column) = columns.get_mut(i) {
            column.x = x;
            x += column.width;
        }
    }
    let mut row_channels = Vec::new();
    let mut rows = Vec::new();
    let mut y = HEADER;
    for i in 0..=zones.len() {
        let room = gutters.rows.get(i).copied().unwrap_or(GUTTER);
        let taken = reserved(true, i);
        row_channels.push(Channel {
            at: y + taken,
            room,
            start: y,
        });
        y += room + taken;
        if let Some(zone) = zones.get(i) {
            let height = in_zone(&zone.id)
                .iter()
                .map(|id| sizes[id].height)
                .fold(36.0, f64::max)
                + 2.0 * PAD;
            rows.push(Row {
                name: zone.name.clone(),
                cloud: zone.cloud.clone(),
                y,
                height,
            });
            y += height;
        }
    }

    let (first, last) = (columns.first(), columns.last());
    let span_x = first.map_or(0.0, |c| c.x);
    let span_width = last.map_or(0.0, |c| c.x + c.width) - span_x;
    let mut boxes = Vec::new();
    for (i, (zone, row)) in zones.iter().zip(&rows).enumerate() {
        let cells: Vec<(Option<String>, f64, f64, Vec<String>)> =
            if zones::OUTSIDE.contains(&zone.id.as_str()) {
                vec![(None, span_x, span_width, in_zone(&zone.id))]
            } else {
                columns
                    .iter()
                    .map(|c| (Some(c.id.clone()), c.x, c.width, cell(&zone.id, &c.id)))
                    .collect()
            };
        for (column, left, width, ids) in cells {
            let mut at = left + round_half_up((width - line_width(&ids)) / 2.0);
            for id in ids {
                let width = sizes[&id].width;
                boxes.push(Boxed {
                    id,
                    x: at,
                    y: row.y + PAD,
                    width,
                    height: row.height - 2.0 * PAD,
                    row: i,
                    column: column.clone(),
                });
                at += width + between;
            }
        }
    }

    let bars = bars
        .into_iter()
        .map(|b| {
            let level = b.level as f64 * LEVEL + 2.0;
            if !b.rows {
                return Bar {
                    id: b.id,
                    x: column_channels[b.gap].start + level,
                    y: HEADER,
                    width: BAR,
                    height: y - HEADER,
                    vertical: true,
                    reach: None,
                };
            }
            // A firewall for every environment reaches over the outer gutters too, so no line can seem to go
            // round it.
            let reach = (column_channels[0].start, x - column_channels[0].start);
            let (over_x, over_width) = columns
                .iter()
                .find(|c| Some(&c.id) == b.column.as_ref())
                .map_or(reach, |c| (c.x, c.width));
            Bar {
                id: b.id,
                x: over_x,
                y: row_channels[b.gap].start + level,
                width: over_width,
                height: BAR,
                vertical: false,
                reach: Some(reach),
            }
        })
        .collect();
    Placed {
        width: x,
        height: y,
        columns,
        rows,
        boxes,
        bars,
        column_channels,
        row_channels,
        lines: Vec::new(),
    }
}
