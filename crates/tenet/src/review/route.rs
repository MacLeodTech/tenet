//! The grid's lines (`route.mjs`). They run only in the gaps between rows and between columns, each on a track of
//! its own, so none goes through a box and no two lie on each other.

use std::collections::HashMap;

use indexmap::IndexMap;
use serde_json::Value;

use super::grid::{Boxed, Gutters, Line, Model, Placed, place};
use crate::draw::shapes::{Size, round};

const TRACK: f64 = 12.0;
const GUTTER: f64 = 24.0;
const CLEAR: f64 = 3.0;
const EDGE: f64 = 4.0;
const APART: f64 = 10.0;

fn middle(b: &Boxed) -> f64 {
    b.x + b.width / 2.0
}

struct Route {
    n: usize,
    id: String,
    from: Boxed,
    to: Boxed,
    straight: bool,
    /// Whether the line leaves by the top, and arrives there.
    out_top: bool,
    in_top: bool,
    first: usize,
    last: usize,
    lane: Option<usize>,
    first_track: usize,
    last_track: usize,
    lane_track: usize,
    start: f64,
    end: f64,
}

/// How one connection gets from box to box: straight across, or through one or two row gutters.
fn routes_of(
    placed: &Placed,
    connections: &[(String, String, String)],
    lanes: Option<&[Option<usize>]>,
) -> Vec<Route> {
    let boxes: HashMap<&str, &Boxed> = placed.boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    let nearest = |x: f64| {
        let away = |i: usize| {
            let c = &placed.column_channels[i];
            (c.at + c.room / 2.0 - x).abs()
        };
        (1..placed.column_channels.len()).fold(0, |best, i| match away(i) < away(best) {
            true => i,
            false => best,
        })
    };
    let mut routes: Vec<Route> = Vec::new();
    for (id, from, to) in connections {
        let (Some(&from), Some(&to)) = (boxes.get(from.as_str()), boxes.get(to.as_str())) else {
            continue;
        };
        let n = routes.len();
        let straight = from.row == to.row && from.column == to.column && {
            let (left, right) = match from.x <= to.x {
                true => (from, to),
                false => (to, from),
            };
            !placed
                .boxes
                .iter()
                .any(|b| b.row == from.row && b.x > left.x && b.x < right.x)
        };
        let (down, up) = (to.row > from.row, to.row < from.row);
        let first = if up { from.row } else { from.row + 1 };
        let last = if down { to.row } else { to.row + 1 };
        let lane = (!straight && first != last).then(|| {
            lanes
                .and_then(|l| l.get(n).copied().flatten())
                .unwrap_or_else(|| nearest(middle(to)))
        });
        routes.push(Route {
            n,
            id: id.clone(),
            from: from.clone(),
            to: to.clone(),
            straight,
            out_top: up,
            in_top: down,
            first,
            last,
            lane,
            first_track: 0,
            last_track: 0,
            lane_track: 0,
            start: 0.0,
            end: 0.0,
        });
    }
    routes
}

/// Tracks in each gutter, given in the order the connections are written: how many each row and column gutter has.
fn tracks(routes: &mut [Route]) -> (Vec<usize>, Vec<usize>) {
    fn take(list: &mut Vec<usize>, i: usize) -> usize {
        if list.len() <= i {
            list.resize(i + 1, 0);
        }
        list[i] += 1;
        list[i] - 1
    }
    let (mut rows, mut columns) = (Vec::new(), Vec::new());
    for r in routes.iter_mut().filter(|r| !r.straight) {
        r.first_track = take(&mut rows, r.first);
        if let Some(lane) = r.lane {
            r.last_track = take(&mut rows, r.last);
            r.lane_track = take(&mut columns, lane);
        }
    }
    (rows, columns)
}

/// The x of each line's end on each side of each box, spread in the order of the other ends.
fn ports(routes: &mut [Route]) {
    // For each side of a box: where the other end is, the line, and whether it starts here.
    type Side = Vec<(f64, usize, bool, f64, f64)>;
    let mut sides: IndexMap<(String, bool), Side> = IndexMap::new();
    for (i, r) in routes.iter().enumerate().filter(|(_, r)| !r.straight) {
        for (own, top, other, start) in [
            (&r.from, r.out_top, &r.to, true),
            (&r.to, r.in_top, &r.from, false),
        ] {
            sides.entry((own.id.clone(), top)).or_default().push((
                middle(other),
                i,
                start,
                own.x,
                own.width,
            ));
        }
    }
    for (_, mut list) in sides {
        list.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let count = list.len() as f64;
        for (k, (_, i, start, x, width)) in list.into_iter().enumerate() {
            let at = x + width * (k + 1) as f64 / (count + 1.0);
            match start {
                true => routes[i].start = at,
                false => routes[i].end = at,
            }
        }
    }
}

/// Move line ends that would lie on a lane, or on another end in the same gutter.
fn separate(routes: &mut [Route], lanes: &[f64]) {
    let mut used: HashMap<usize, Vec<f64>> = HashMap::new();
    for r in routes.iter_mut().filter(|r| !r.straight) {
        for (start, gutter) in [(true, r.first), (false, r.last)] {
            let own = if start { &r.from } else { &r.to };
            let (low, high) = (own.x + EDGE, own.x + own.width - EDGE);
            let taken = used.entry(gutter).or_default();
            let mut x = if start { r.start } else { r.end };
            let mut tried = 0.0;
            while tried < high - low
                && lanes
                    .iter()
                    .chain(taken.iter())
                    .any(|o| (o - x).abs() < CLEAR)
            {
                x = if x + 1.0 > high { low } else { x + 1.0 };
                tried += 1.0;
            }
            taken.push(x);
            match start {
                true => r.start = x,
                false => r.end = x,
            }
        }
    }
}

/// The grid placed with room in its gaps for the lines, and the lines. A connection is its id and its two ends.
pub fn layout_grid(
    model: &Model,
    parts: &[Value],
    connections: &[(String, String, String)],
    size_of: &dyn Fn(&Value) -> Size,
    gap: Option<f64>,
    rise: f64,
) -> Placed {
    let first = Gutters {
        gap,
        ..Gutters::default()
    };
    let mut rough = routes_of(&place(model, parts, size_of, &first), connections, None);
    let (rows, columns) = tracks(&mut rough);
    let room = |n: &usize| GUTTER.max(TRACK * (*n + 1) as f64);
    let gutters = Gutters {
        gap,
        rows: rows.iter().map(|n| room(n).max(rise)).collect(),
        columns: columns.iter().map(room).collect(),
    };
    let mut placed = place(model, parts, size_of, &gutters);
    let lanes: Vec<Option<usize>> = rough.iter().map(|r| r.lane).collect();
    let mut routes = routes_of(&placed, connections, Some(&lanes));
    let (rows, columns) = tracks(&mut routes);

    let y = |gutter: usize, track: usize| {
        let c = &placed.row_channels[gutter];
        let count = rows.get(gutter).copied().unwrap_or(0);
        round(c.at + c.room * (track + 1) as f64 / (count + 1) as f64)
    };
    let x = |gutter: usize, track: usize| {
        let c = &placed.column_channels[gutter];
        let count = columns.get(gutter).copied().unwrap_or(0);
        round(c.at + c.room * (track + 1) as f64 / (count + 1) as f64)
    };
    ports(&mut routes);
    let lanes: Vec<f64> = routes
        .iter()
        .filter_map(|r| Some(x(r.lane?, r.lane_track)))
        .collect();
    separate(&mut routes, &lanes);

    // Lines both ways between neighbours lie side by side.
    let pair = |r: &Route| {
        let mut ends = [r.from.id.clone(), r.to.id.clone()];
        ends.sort();
        ends
    };
    let mut pairs: HashMap<[String; 2], Vec<usize>> = HashMap::new();
    for r in routes.iter().filter(|r| r.straight) {
        pairs.entry(pair(r)).or_default().push(r.n);
    }
    let lines = routes
        .iter()
        .map(|r| {
            let id = r.id.clone();
            if r.straight {
                let list = &pairs[&pair(r)];
                let index = list.iter().position(|&n| n == r.n).unwrap_or(0);
                let off = index as f64 - (list.len() - 1) as f64 / 2.0;
                let height = round(r.from.y + r.from.height / 2.0 + off * APART);
                let (a, b) = match r.from.x < r.to.x {
                    true => (r.from.x + r.from.width, r.to.x),
                    false => (r.from.x, r.to.x + r.to.width),
                };
                return Line {
                    id,
                    points: vec![(a, height), (b, height)],
                };
            }
            let edge = |b: &Boxed, top: bool| if top { b.y } else { b.y + b.height };
            let start = (round(r.start), edge(&r.from, r.out_top));
            let end = (round(r.end), edge(&r.to, r.in_top));
            let first = y(r.first, r.first_track);
            let mut points = vec![start, (start.0, first)];
            match r.lane {
                Some(lane) => {
                    let (across, last) = (x(lane, r.lane_track), y(r.last, r.last_track));
                    points.extend([(across, first), (across, last), (end.0, last)]);
                }
                None => points.push((end.0, first)),
            }
            points.push(end);
            Line { id, points }
        })
        .collect();
    placed.lines = lines;
    placed
}
