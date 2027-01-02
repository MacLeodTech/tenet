//! The context view as a picture (`context-draw.mjs`). Each area has its place: people on top, outside systems
//! that call in on the left, the solution in the middle, those it calls on the right, and what supports it below.
//! Boxes stand in a grid of cells, and lines run only in the gaps between cells, so none goes through a box.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use indexmap::IndexMap;

use super::context::{Boxed, Counted, Item, Line, Model};
use super::{Checked, context, owned};
use crate::design::context::STATUSES;
use crate::design::{truthy, zones};
use crate::draw::kinds::kind_of;
use crate::draw::shapes::{escape_xml, icon, n, round, text_width, wrap};
use crate::write;

const BOX: f64 = 210.0;
const GAP: f64 = 48.0;
const TRACK: f64 = 14.0;
const MARGIN: f64 = 24.0;
const TOP: f64 = 56.0;
const SIDE_ROWS: usize = 6;
const MID: usize = 4;
pub(super) const INK: &str = "#1C1C1C";
pub(super) const GREY: &str = "#555555";
const LINE: &str = "#6B7280";
pub(super) const RED: &str = "#C0392B";
pub(super) const AMBER: &str = "#8A6D00";

/// Told apart by dashes and by the word, so that none depends on colour. Red is for what is broken.
pub(super) struct Look {
    pub word: &'static str,
    pub colour: &'static str,
    pub width: f64,
    pub dash: &'static str,
}

const fn look(word: &'static str, colour: &'static str, width: f64, dash: &'static str) -> Look {
    Look {
        word,
        colour,
        width,
        dash,
    }
}

const PLAIN: Look = look("", LINE, 1.4, "");
/// How a line looks when what is on it is broken, or for a person to check.
const FAILED: Look = look("", RED, 2.4, "");
const UNSURE: Look = look("", AMBER, 1.8, "4 3");

pub(super) fn status_look(status: &str) -> &'static Look {
    const NEW: Look = look("New", "#1E7B34", 3.0, "");
    const RETAINED: Look = look("Retained", "#1D4ED8", 2.0, "");
    const RETIRING: Look = look("Retiring", "#B45309", 2.4, "10 5");
    const PLANNED: Look = look("Planned", "#6D28D9", 2.4, "2 4");
    const TRANSITIONAL: Look = look("Transitional", "#0F766E", 2.4, "10 4 2 4");
    const OUT: Look = look("Out of scope", "#9CA3AF", 1.4, "5 4");
    match status {
        "new" => &NEW,
        "retained" => &RETAINED,
        "retiring" => &RETIRING,
        "planned" => &PLANNED,
        "transitional" => &TRANSITIONAL,
        _ => &OUT,
    }
}

pub(super) fn text(x: f64, y: f64, content: &str, size: f64, attrs: &str) -> String {
    format!(
        r#"<text x="{}" y="{}" font-family="sans-serif" font-size="{}" {attrs}>{}</text>"#,
        n(round(x)),
        n(round(y)),
        n(size),
        escape_xml(content)
    )
}

pub(super) fn lines_of(value: &str, size: f64, width: f64) -> Vec<String> {
    wrap(value, size, width, usize::MAX)
}

/// One row of what a box says.
#[derive(Clone)]
pub(super) struct Row {
    text: String,
    size: f64,
    x: f64,
    attrs: String,
}

/// What a box says, a row at a time, and the height that takes.
pub(super) fn contents(b: &Boxed, failed: bool) -> (Vec<Row>, f64) {
    let mut rows = Vec::new();
    let mut put = |texts: Vec<String>, size: f64, x: f64, attrs: String| {
        rows.extend(texts.into_iter().map(|text| Row {
            text,
            size,
            x,
            attrs: attrs.clone(),
        }));
    };
    let bold = format!(r#"font-weight="bold" fill="{INK}""#);
    let grey = format!(r#"fill="{GREY}""#);
    let ink = format!(r#"fill="{INK}""#);
    put(
        lines_of(&b.name, 13.5, BOX - 56.0),
        12.5,
        46.0,
        bold.clone(),
    );
    let word = kind_of(&b.node).word;
    put(lines_of(&word, 10.5, BOX - 56.0), 10.5, 46.0, grey.clone());
    if let Some(group) = b.group.as_ref().filter(|g| !g.is_empty()) {
        put(
            lines_of(&format!("in {group}"), 10.5, BOX - 56.0),
            10.5,
            46.0,
            grey,
        );
    }
    if let Some(status) = b.status {
        put(
            vec![status_look(status).word.to_uppercase()],
            10.5,
            46.0,
            bold,
        );
    }
    for note in &b.notes {
        let texts = lines_of(note, 10.5, BOX - 28.0)
            .into_iter()
            .enumerate()
            .map(|(i, t)| format!("{}{t}", if i > 0 { "  " } else { "• " }))
            .collect();
        put(texts, 10.5, 12.0, ink.clone());
    }
    if let Some(inside) = &b.inside {
        let said: Vec<String> = inside
            .iter()
            .map(|(status, count)| format!("{count} {}", status_look(status).word.to_lowercase()))
            .collect();
        let texts = lines_of(&format!("inside: {}", said.join(", ")), 10.5, BOX - 28.0);
        put(
            texts,
            10.5,
            12.0,
            format!(r#"font-style="italic" fill="{GREY}""#),
        );
    }
    if failed {
        let attrs = format!(r#"font-weight="bold" fill="{RED}""#);
        put(vec!["✖ Fails a check".into()], 10.5, 12.0, attrs);
    }
    let height = (rows.len() as f64 * 15.0 + 18.0).max(60.0);
    (rows, height)
}

#[derive(Clone, Copy)]
struct Cell {
    column: usize,
    row: usize,
}

struct Cells {
    at: HashMap<String, Cell>,
    columns: usize,
    rows: usize,
    /// The cells of the solution: its first column and row, and how many of each.
    solution: Option<(usize, usize, usize, usize)>,
}

/// The cell of each box.
fn cells(boxes: &[Boxed]) -> Cells {
    let of = |area: &str| boxes.iter().filter(|b| b.area == area).collect::<Vec<_>>();
    let [people, inbound, solution, outbound, supporting] =
        ["people", "inbound", "solution", "outbound", "supporting"].map(of);
    let root = (solution.len() as f64).sqrt().ceil() as usize;
    let mid = people.len().max(supporting.len()).max(root).clamp(1, MID);
    let [left, right] = [&inbound, &outbound].map(|list| list.len().div_ceil(SIDE_ROWS).min(2));
    let tall = |list: &[&Boxed], across: usize| match across {
        0 => 0,
        across => list.len().div_ceil(across),
    };
    let top = tall(&people, mid);
    let middle = tall(&solution, mid)
        .max(tall(&inbound, left))
        .max(tall(&outbound, right));
    let mut at = HashMap::new();
    let mut fill = |list: &[&Boxed], across: usize, column: usize, row: usize, centred: bool| {
        for (i, b) in list.iter().enumerate() {
            let across = across.max(1);
            let in_row = across.min(list.len() - i / across * across);
            let shift = if centred { (across - in_row) / 2 } else { 0 };
            let cell = Cell {
                column: column + i % across + shift,
                row: row + i / across,
            };
            at.insert(b.id.clone(), cell);
        }
    };
    fill(&people, mid, left, 0, true);
    fill(&inbound, left, 0, top, false);
    fill(&solution, mid, left, top, false);
    fill(&outbound, right, left + mid, top, false);
    fill(&supporting, mid, left, top + middle, true);
    Cells {
        at,
        columns: left + mid + right,
        rows: top + middle + tall(&supporting, mid),
        solution: (!solution.is_empty())
            .then(|| (left, top, mid.min(solution.len()), tall(&solution, mid))),
    }
}

#[derive(Default)]
struct Route {
    n: usize,
    a: String,
    b: String,
    straight: bool,
    out_top: bool,
    into_top: bool,
    first: usize,
    last: usize,
    lane: Option<usize>,
    first_track: usize,
    last_track: usize,
    lane_track: usize,
    start: f64,
    end: f64,
}

/// Which gaps a line uses. Neighbours in a row are joined straight across.
fn plan(a: Cell, b: Cell) -> Route {
    if a.row == b.row && a.column.abs_diff(b.column) == 1 {
        return Route {
            straight: true,
            ..Route::default()
        };
    }
    let (out_top, into_top) = (b.row < a.row, b.row > a.row);
    let first = if out_top { a.row } else { a.row + 1 };
    let last = if into_top { b.row } else { b.row + 1 };
    let lane = (first != last).then(|| match b.column < a.column {
        true => b.column + 1,
        false => b.column,
    });
    Route {
        out_top,
        into_top,
        first,
        last,
        lane,
        ..Route::default()
    }
}

#[derive(Clone, Copy)]
pub(super) struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// `Math.hypot` as V8 computes it: labels are placed by comparing it with exact limits.
fn hypot(a: f64, b: f64) -> f64 {
    let max = a.abs().max(b.abs());
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut lost) = (0.0f64, 0.0f64);
    for value in [a, b] {
        let scaled = value.abs() / max;
        let summand = scaled * scaled - lost;
        let next = sum + summand;
        lost = (next - sum) - summand;
        sum = next;
    }
    sum.sqrt() * max
}

/// How far a point is from a box.
fn away(p: (f64, f64), r: &Rect) -> f64 {
    let x = p.0 - r.x.max(p.0.min(r.x + r.width));
    let y = p.1 - r.y.max(p.1.min(r.y + r.height));
    hypot(x, y)
}

/// A piece of a line: its ends and its length.
type Piece = ((f64, f64), (f64, f64), f64);

/// Places along a line, the likeliest first: the middles of its longest pieces, then every few units of them.
fn along(points: &[(f64, f64)]) -> impl Iterator<Item = (f64, f64)> {
    let mut pieces: Vec<Piece> = points
        .windows(2)
        .map(|s| (s[0], s[1], hypot(s[1].0 - s[0].0, s[1].1 - s[0].1)))
        .collect();
    pieces.sort_by(|a, b| b.2.total_cmp(&a.2));
    fn at(piece: &Piece, f: f64) -> (f64, f64) {
        let (a, b, _) = piece;
        (round(a.0 + (b.0 - a.0) * f), round(a.1 + (b.1 - a.1) * f))
    }
    let middles = pieces.clone();
    let likely = [0.5, 0.35, 0.65, 0.2, 0.8]
        .into_iter()
        .flat_map(move |f| middles.clone().into_iter().map(move |p| at(&p, f)));
    let rest = pieces.into_iter().flat_map(|piece| {
        std::iter::successors(Some(3.0), |d| Some(d + 6.0))
            .take_while(move |d| *d < piece.2)
            .map(move |d| at(&piece, d / piece.2))
    });
    likely.chain(rest)
}

/// A label placed on a line.
#[derive(Clone)]
pub(super) struct Label {
    pub at: (f64, f64),
    pub rows: Vec<String>,
    pub width: f64,
    pub height: f64,
}

/// What a line carries: its number, or those of the steps that use it, and the room that takes.
pub(super) fn label_of(label: &str) -> Label {
    let number = !label.is_empty() && label.bytes().all(|b| b.is_ascii_digit());
    let (rows, width, height) = if number {
        (vec![label.to_string()], 18.0, 18.0)
    } else {
        let rows = lines_of(label, 10.0, 90.0);
        let widest = rows.iter().map(|r| text_width(r, 10.0)).fold(0.0, f64::max);
        let height = rows.len() as f64 * 13.0 + 5.0;
        (rows, widest.ceil() + 12.0, height)
    };
    Label {
        at: (0.0, 0.0),
        rows,
        width,
        height,
    }
}

/// A place on each line for its label, on no box and no other label.
pub(super) fn place_labels(drawn: &[(&[(f64, f64)], String)], boxes: &[Rect]) -> Vec<Label> {
    const SQUARE: f64 = 20.0;
    // Labels already placed, by the square of the page they are in, so that only near ones are looked at.
    let mut taken: HashMap<(i64, i64), Vec<Label>> = HashMap::new();
    let squares = |p: (f64, f64), size: &Label| {
        let range = |at: f64, length: f64| {
            let first = ((at - length / 2.0) / SQUARE).floor() as i64 - 1;
            first..=((at + length / 2.0) / SQUARE).floor() as i64 + 1
        };
        let mut found = Vec::new();
        for i in range(p.0, size.width) {
            for j in range(p.1, size.height) {
                found.push((i, j));
            }
        }
        found
    };
    let circle = |size: &Label| size.width == 18.0 && size.height == 18.0;
    // A label of several numbers is big enough to hide which way a line goes, so it keeps off the ends too.
    let mut ends = Vec::new();
    for (points, _) in drawn {
        let last = points.len() - 1;
        for (end, next) in [(points[0], points[1]), (points[last], points[last - 1])] {
            let length = match hypot(next.0 - end.0, next.1 - end.1) {
                0.0 => 1.0,
                length => length,
            };
            ends.push(Rect {
                x: end.0 + (next.0 - end.0) / length * 4.5 - 4.5,
                y: end.1 + (next.1 - end.1) / length * 4.5 - 4.5,
                width: 9.0,
                height: 9.0,
            });
        }
    }
    let mut placed = Vec::new();
    for (points, label) in drawn {
        let mut size = label_of(label);
        let free = |p: (f64, f64), taken: &HashMap<(i64, i64), Vec<Label>>| {
            squares(p, &size).iter().all(|key| {
                taken.get(key).into_iter().flatten().all(|o| {
                    if circle(&size) && circle(o) {
                        hypot(o.at.0 - p.0, o.at.1 - p.1) >= 19.0
                    } else {
                        (o.at.0 - p.0).abs() >= (size.width + o.width) / 2.0 + 1.0
                            || (o.at.1 - p.1).abs() >= (size.height + o.height) / 2.0 + 1.0
                    }
                })
            })
        };
        let apart = |p: (f64, f64), r: &Rect| {
            p.0 + size.width / 2.0 < r.x
                || p.0 - size.width / 2.0 > r.x + r.width
                || p.1 + size.height / 2.0 < r.y
                || p.1 - size.height / 2.0 > r.y + r.height
        };
        let clear = |p: (f64, f64)| match circle(&size) {
            true => boxes.iter().all(|r| away(p, r) >= 10.0),
            false => boxes.iter().all(|r| apart(p, r)) && ends.iter().all(|r| apart(p, r)),
        };
        let at = along(points)
            .find(|&p| free(p, &taken) && clear(p))
            .or_else(|| along(points).find(|&p| clear(p)))
            .or_else(|| along(points).next())
            .unwrap_or(points[0]);
        size.at = at;
        for key in squares(at, &size) {
            taken.entry(key).or_default().push(size.clone());
        }
        placed.push(size);
    }
    placed
}

pub(super) struct Placed {
    pub rect: Rect,
    rows: Vec<Row>,
}

impl Placed {
    pub(super) fn new(rect: Rect, rows: Vec<Row>) -> Placed {
        Placed { rect, rows }
    }
}

pub(super) struct Layout {
    pub width: f64,
    pub height: f64,
    pub boxes: Vec<Placed>,
    pub lines: Vec<(Vec<(f64, f64)>, Label)>,
    solution: Option<Rect>,
}

fn carried(line: &Line) -> String {
    line.label.clone().unwrap_or_else(|| line.n.to_string())
}

/// Where every box and line goes.
pub(super) fn layout(model: &Model) -> Layout {
    let grid = cells(&model.boxes);
    let cell = |id: &str| {
        grid.at
            .get(id)
            .copied()
            .unwrap_or(Cell { column: 0, row: 0 })
    };
    let content: Vec<(Vec<Row>, f64)> = model.boxes.iter().map(|b| contents(b, b.failed)).collect();
    let mut routes: Vec<Route> = model
        .lines
        .iter()
        .map(|l| Route {
            n: l.n,
            a: l.from.clone(),
            b: l.to.clone(),
            ..plan(cell(&l.from), cell(&l.to))
        })
        .collect();

    // Each line has a track of its own in every gap it uses.
    let mut used_rows = vec![0usize; grid.rows + 2];
    let mut used_columns = vec![0usize; grid.columns + 2];
    let track = |list: &mut Vec<usize>, i: usize| {
        list[i] += 1;
        list[i] - 1
    };
    for r in routes.iter_mut().filter(|r| !r.straight) {
        r.first_track = track(&mut used_rows, r.first);
        if let Some(lane) = r.lane {
            r.last_track = track(&mut used_rows, r.last);
            r.lane_track = track(&mut used_columns, lane);
        }
    }
    let room = |used: &[usize], count: usize| -> Vec<f64> {
        (0..=count)
            .map(|i| GAP.max(TRACK * (used[i] + 1) as f64))
            .collect()
    };
    let mut across = room(&used_columns, grid.columns);
    let mut down = room(&used_rows, grid.rows);
    // Several numbers between neighbours need room beside the arrowheads, and a tall one needs height in the gap a
    // short up-down line runs through.
    for (line, r) in model.lines.iter().zip(&routes) {
        let size = label_of(&carried(line));
        if r.straight && size.width != 18.0 {
            let gap = cell(&line.from).column.max(cell(&line.to).column);
            across[gap] = across[gap].max(size.width + 28.0);
        }
        if !r.straight && r.lane.is_none() && size.height > 18.0 {
            down[r.first] = down[r.first].max(size.height + 30.0);
        }
    }
    // A box with very many lines is wider, and its column with it, so that their ends stay apart.
    let mut ends: IndexMap<(usize, usize), usize> = IndexMap::new();
    for r in routes.iter().filter(|r| !r.straight) {
        for (id, gap) in [(&r.a, r.first), (&r.b, r.last)] {
            *ends.entry((cell(id).column, gap)).or_default() += 1;
        }
    }
    let mut widths = vec![BOX; grid.columns];
    for ((column, _), count) in ends {
        widths[column] = widths[column].max((count + 2) as f64 * 6.0);
    }
    let heights: Vec<f64> = (0..grid.rows)
        .map(|row| {
            model
                .boxes
                .iter()
                .zip(&content)
                .filter(|(b, _)| cell(&b.id).row == row)
                .map(|(_, (_, height))| *height)
                .fold(60.0, f64::max)
        })
        .collect();
    let sum = |list: &[f64], count: usize| list.iter().take(count).fold(0.0, |s, v| s + v);
    let x = |column: usize| MARGIN + sum(&widths, column) + sum(&across, column + 1);
    let y = |row: usize| TOP + sum(&heights, row) + sum(&down, row + 1);
    let gap_x = |i: usize, track: usize| {
        x(i) - across[i] + across[i] * (track + 1) as f64 / (used_columns[i] + 1) as f64
    };
    let gap_y = |i: usize, track: usize| {
        y(i) - down[i] + down[i] * (track + 1) as f64 / (used_rows[i] + 1) as f64
    };

    let boxes: Vec<Placed> = model
        .boxes
        .iter()
        .zip(content)
        .map(|(b, (rows, _))| {
            let at = cell(&b.id);
            let rect = Rect {
                x: x(at.column),
                y: y(at.row),
                width: widths[at.column],
                height: heights[at.row],
            };
            Placed { rect, rows }
        })
        .collect();
    let by_id: HashMap<&str, Rect> = model
        .boxes
        .iter()
        .zip(&boxes)
        .map(|(b, p)| (b.id.as_str(), p.rect))
        .collect();
    let rect = |id: &str| by_id[id];

    // The ends on one side of a box are spread along it, in the order of the boxes they go to.
    type Side = Vec<(f64, usize, usize, bool)>;
    let mut sides: IndexMap<(String, bool), Side> = IndexMap::new();
    for (i, r) in routes.iter().enumerate().filter(|(_, r)| !r.straight) {
        for (own, top, other, start) in [
            (&r.a, r.out_top, &r.b, true),
            (&r.b, r.into_top, &r.a, false),
        ] {
            sides
                .entry((own.clone(), top))
                .or_default()
                .push((rect(other).x, r.n, i, start));
        }
    }
    for ((id, _), mut list) in sides {
        list.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let (own, count) = (rect(&id), list.len() as f64);
        for (k, (_, _, i, start)) in list.into_iter().enumerate() {
            let at = own.x + own.width * (k + 1) as f64 / (count + 1.0);
            match start {
                true => routes[i].start = at,
                false => routes[i].end = at,
            }
        }
    }

    // The loop of a part to itself is wider than its numbers, so that both its sides show.
    for (r, line) in routes.iter_mut().zip(&model.lines) {
        let width = label_of(&carried(line)).width;
        if r.a != r.b || width == 18.0 {
            continue;
        }
        let middle = (r.start + r.end) / 2.0;
        let half = (r.end - r.start).abs().max(width + 24.0) / 2.0;
        (r.start, r.end) = match r.start < r.end {
            true => (middle - half, middle + half),
            false => (middle + half, middle - half),
        };
    }

    // A box above a gap and one below it must not put their ends on one upright line.
    let mut taken: HashMap<usize, Vec<f64>> = HashMap::new();
    for r in routes.iter_mut().filter(|r| !r.straight) {
        for (start, gap) in [(true, r.first), (false, r.last)] {
            let own = rect(if start { &r.a } else { &r.b });
            let (low, high) = (own.x + 6.0, own.x + own.width - 6.0);
            let near = taken.entry(gap).or_default();
            let mut at = if start { r.start } else { r.end };
            let places = (own.width - 12.0).max(0.0) as usize;
            // Well apart where there is room, apart at all in a crowded gap.
            let clear = [10.0, 4.0]
                .into_iter()
                .find(|gap| {
                    (0..places).any(|i| near.iter().all(|o| (o - (low + i as f64)).abs() >= *gap))
                })
                .unwrap_or(4.0);
            let mut tried = 0.0;
            while tried < high - low && near.iter().any(|o| (o - at).abs() < clear) {
                at = if at + 1.0 > high { low } else { at + 1.0 };
                tried += 1.0;
            }
            near.push(at);
            match start {
                true => r.start = at,
                false => r.end = at,
            }
        }
    }

    let drawn: Vec<Vec<(f64, f64)>> = routes
        .iter()
        .map(|r| {
            let (a, b) = (rect(&r.a), rect(&r.b));
            let points = if r.straight {
                let height = a.y + a.height / 2.0;
                match a.x < b.x {
                    true => vec![(a.x + a.width, height), (b.x, height)],
                    false => vec![(a.x, height), (b.x + b.width, height)],
                }
            } else {
                let edge = |b: Rect, top: bool| if top { b.y } else { b.y + b.height };
                let first = gap_y(r.first, r.first_track);
                let mut points = vec![(r.start, edge(a, r.out_top)), (r.start, first)];
                match r.lane {
                    Some(lane) => {
                        let (side, last) = (gap_x(lane, r.lane_track), gap_y(r.last, r.last_track));
                        points.extend([(side, first), (side, last), (r.end, last)]);
                    }
                    None => points.push((r.end, first)),
                }
                points.push((r.end, edge(b, r.into_top)));
                points
            };
            points
                .into_iter()
                .map(|(x, y)| (round(x), round(y)))
                .collect()
        })
        .collect();

    let solution = grid.solution.map(|(column, row, columns, rows)| {
        let last = (column + columns).saturating_sub(1);
        let bottom = (row + rows).saturating_sub(1);
        Rect {
            x: x(column) - 14.0,
            y: y(row) - 20.0,
            width: x(last) + widths[last] - x(column) + 28.0,
            height: y(bottom) + heights[bottom] - y(row) + 32.0,
        }
    });
    let labelled: Vec<(&[(f64, f64)], String)> = drawn
        .iter()
        .zip(&model.lines)
        .map(|(points, line)| (points.as_slice(), carried(line)))
        .collect();
    let rects: Vec<Rect> = boxes.iter().map(|b| b.rect).collect();
    let places = place_labels(&labelled, &rects);
    let last = grid.columns.saturating_sub(1);
    let bottom = grid.rows.saturating_sub(1);
    let tall = heights.get(bottom).copied().unwrap_or(0.0);
    Layout {
        width: (x(last) + widths[last] + across[grid.columns] + MARGIN).max(640.0),
        height: y(bottom) + tall + down[grid.rows],
        lines: drawn.into_iter().zip(places).collect(),
        boxes,
        solution,
    }
}

fn stroke(look: &Look) -> String {
    let dash = match look.dash {
        "" => String::new(),
        dash => format!(r#" stroke-dasharray="{dash}""#),
    };
    format!(
        r#"stroke="{}" stroke-width="{}"{dash}"#,
        look.colour,
        n(look.width)
    )
}

pub(super) fn circle(x: f64, y: f64, number: &str, colour: &str) -> String {
    let attrs = r##"text-anchor="middle" font-weight="bold" fill="#FFFFFF""##;
    format!(
        r#"<circle cx="{}" cy="{}" r="9" fill="{colour}"/>{}"#,
        n(round(x)),
        n(round(y)),
        text(x, y + 3.5, number, 10.0, attrs)
    )
}

/// The label on a line: a circle for one number, a pill for several.
pub(super) fn badge(label: &Label, colour: &str) -> String {
    let Label {
        at,
        rows,
        width,
        height,
    } = label;
    let (width, height) = (*width, *height);
    if width == 18.0 && height == 18.0 {
        return circle(at.0, at.1, &rows[0], colour);
    }
    let words: String = rows
        .iter()
        .enumerate()
        .map(|(i, row)| {
            let attrs = r##"text-anchor="middle" font-weight="bold" fill="#FFFFFF""##;
            let y = at.1 - height / 2.0 + 12.5 + i as f64 * 13.0;
            text(at.0, y, row, 10.0, attrs)
        })
        .collect();
    format!(
        r#"<rect x="{}" y="{}" width="{}" height="{}" rx="9" fill="{colour}"/>{words}"#,
        n(round(at.0 - width / 2.0)),
        n(round(at.1 - height / 2.0)),
        n(width),
        n(height)
    )
}

pub(super) fn box_svg(b: &Boxed, placed: &Placed, failed: bool) -> String {
    let look = b.status.map_or(&PLAIN, status_look);
    let picked = kind_of(&b.node);
    let fill = match b.status {
        Some("out-of-scope") => "#F3F4F6",
        _ => "#FFFFFF",
    };
    let r = placed.rect;
    let rows: String = placed
        .rows
        .iter()
        .enumerate()
        .map(|(i, row)| {
            let y = r.y + 20.0 + i as f64 * 15.0;
            text(r.x + row.x, y, &row.text, row.size, &row.attrs)
        })
        .collect();
    let fail = match failed {
        true => format!(
            r#"<rect class="tenet-fail" x="{}" y="{}" width="{}" height="{}" rx="11" fill="none" stroke="{RED}" stroke-width="3"/>"#,
            n(r.x - 4.0),
            n(r.y - 4.0),
            n(r.width + 8.0),
            n(r.height + 8.0)
        ),
        false => String::new(),
    };
    format!(
        r#"<g class="tenet-box" data-id="{}"><title>{}</title><rect x="{}" y="{}" width="{}" height="{}" rx="8" fill="{fill}" {}/>{}{rows}{fail}</g>"#,
        escape_xml(&b.id),
        escape_xml(&b.name),
        n(r.x),
        n(r.y),
        n(r.width),
        n(r.height),
        stroke(look),
        icon(&b.node, picked.kind, r.x + 12.0, r.y + 10.0, GREY)
    )
}

fn marker(name: &str, colour: &str) -> String {
    format!(
        r#"<marker id="context-arrow-{name}" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0 0L9 4.5L0 9z" fill="{colour}"/></marker>"#
    )
}

/// What the picture is told of the run it draws.
#[derive(Default)]
pub(super) struct Options {
    pub checked: bool,
    pub repo: bool,
    /// The grid's file, where there is one.
    pub zones: Option<String>,
}

/// What the page must not hide, one sentence each.
fn warnings(model: &Model, options: &Options) -> Vec<(String, &'static str)> {
    let plural = |count: usize, word: &str| {
        let s = if count > 1 { "s" } else { "" };
        format!("{count} {word}{s}")
    };
    let mut said = Vec::new();
    let see = options.zones.as_ref().map(|z| format!("; see {z}"));
    if model.errors > 0 {
        let see = see.clone().unwrap_or_default();
        let errors = plural(model.errors, "error");
        said.push((format!("✖ {errors} in the design{see}"), RED));
    }
    if model.unverified > 0 {
        let see = see.filter(|_| model.errors == 0).unwrap_or_default();
        said.push((format!("? {} to validate{see}", model.unverified), AMBER));
    }
    let counted = |list: &Option<Counted>| list.clone().unwrap_or_default();
    for (status, count) in counted(&model.walls) {
        let word = status_look(status).word.to_lowercase();
        let walls = plural(count, "firewall");
        said.push((format!("{walls} {word}, not drawn here"), INK));
    }
    for (status, count) in counted(&model.inner) {
        let word = status_look(status).word.to_lowercase();
        let connections = plural(count, "connection");
        said.push((
            format!("{connections} {word} inside a box, not drawn here"),
            INK,
        ));
    }
    if !options.checked {
        said.push(("Design not checked".into(), AMBER));
    }
    if !options.repo {
        said.push(("The repository was not checked".into(), GREY));
    }
    said
}

pub(super) fn draw(model: &Model, options: &Options) -> String {
    let layout = layout(model);
    let names: HashMap<&str, &str> = model
        .boxes
        .iter()
        .map(|b| (b.id.as_str(), b.name.as_str()))
        .collect();
    let result_look = |result: &str| if result == "failed" { &FAILED } else { &UNSURE };
    let results: Vec<&str> = ["failed", "unsure"]
        .into_iter()
        .filter(|r| model.lines.iter().any(|l| l.result == Some(*r)))
        .collect();
    let width = layout.width;
    let markers: String = std::iter::once(marker("plain", LINE))
        .chain(STATUSES.iter().map(|s| marker(s, status_look(s).colour)))
        .chain(results.iter().map(|r| marker(r, result_look(r).colour)))
        .collect();
    let mut parts = vec![
        format!("<defs>{markers}</defs>"),
        r##"<rect width="100%" height="100%" fill="#FFFFFF"/>"##.to_string(),
    ];

    let corner = (width / 2.0).min(360.0);
    let banner = model
        .banner
        .as_ref()
        .map_or_else(Vec::new, |b| lines_of(b, 13.0, corner));
    let beside = if banner.is_empty() {
        0.0
    } else {
        corner + 24.0
    };
    let title = lines_of(&model.title, 21.0, width - 2.0 * MARGIN - beside);
    // A long title or banner pushes everything else down.
    let head = (title.len() as f64 * 22.0 + 16.0).max(banner.len() as f64 * 17.0 + 22.0) - TOP;
    let shift = head.max(0.0);
    let bold = |fill: &str| format!(r#"font-weight="bold" fill="{fill}""#);
    for (i, row) in title.iter().enumerate() {
        parts.push(text(MARGIN, 30.0 + i as f64 * 22.0, row, 19.0, &bold(INK)));
    }
    if !banner.is_empty() {
        let widest = banner
            .iter()
            .map(|t| text_width(t, 13.0))
            .fold(0.0, f64::max);
        let wide = widest + 24.0;
        let left = width - MARGIN - wide;
        parts.push(format!(
            r##"<rect x="{}" y="10" width="{}" height="{}" rx="6" fill="#FFF7E0" stroke="#8A6D00"/>"##,
            n(round(left)),
            n(round(wide)),
            banner.len() * 17 + 12
        ));
        for (i, row) in banner.iter().enumerate() {
            let y = 27.0 + i as f64 * 17.0;
            parts.push(text(left + 12.0, y, row, 13.0, &bold(INK)));
        }
    }

    let mut picture = String::new();
    if let Some(s) = layout.solution {
        picture += &format!(
            r##"<rect x="{}" y="{}" width="{}" height="{}" rx="12" fill="#F7F8FA" stroke="#9AA4B2"/>"##,
            n(s.x),
            n(s.y),
            n(s.width),
            n(s.height)
        );
        picture += &text(s.x + 10.0, s.y + 14.0, "Solution", 11.0, &bold(GREY));
    }
    for ((points, _), line) in layout.lines.iter().zip(&model.lines) {
        let look = match (line.result, line.status) {
            (Some(result), _) => result_look(result),
            (None, Some(status)) => status_look(status),
            (None, None) => &PLAIN,
        };
        let name = line.result.or(line.status).unwrap_or("plain");
        let path: Vec<String> = points
            .iter()
            .map(|(x, y)| format!("{} {}", n(*x), n(*y)))
            .collect();
        let end = match line.heads.1 {
            true => format!(r#" marker-end="url(#context-arrow-{name})""#),
            false => String::new(),
        };
        let start = match line.heads.0 {
            true => format!(r#" marker-start="url(#context-arrow-{name})""#),
            false => String::new(),
        };
        picture += &format!(
            r#"<path class="tenet-line" d="M{}" fill="none" {}{end}{start}/>"#,
            path.join("L"),
            stroke(look)
        );
    }
    for (b, placed) in model.boxes.iter().zip(&layout.boxes) {
        picture += &box_svg(b, placed, b.failed);
    }
    for ((_, label), line) in layout.lines.iter().zip(&model.lines) {
        let tint = line.result.map_or(INK, |r| result_look(r).colour);
        picture += &badge(label, tint);
    }
    parts.push(format!(
        r#"<g transform="translate(0 {})">{picture}</g>"#,
        n(shift)
    ));

    let mut y = layout.height + shift + 8.0;
    let put = |parts: &mut Vec<String>,
               y: &mut f64,
               content: &str,
               x: f64,
               size: f64,
               attrs: &str,
               step: f64| {
        for row in lines_of(content, size, width - x - MARGIN) {
            parts.push(text(x, *y, &row, size, attrs));
            *y += step;
        }
    };
    let warned = match &model.warnings {
        Some(warned) => warned.clone(),
        None => warnings(model, options),
    };
    for (content, colour) in warned {
        put(
            &mut parts,
            &mut y,
            &content,
            MARGIN,
            12.0,
            &bold(colour),
            18.0,
        );
    }
    let own: Vec<Item>;
    let key = match &model.key {
        Some(key) => key,
        None => {
            let called = |id: &str| names.get(id).copied().unwrap_or("undefined");
            own = model
                .lines
                .iter()
                .map(|l| Item {
                    n: l.n.to_string(),
                    colour: None,
                    rows: l
                        .entries
                        .iter()
                        .map(|e| {
                            let status = e.status.map_or_else(String::new, |s| {
                                format!(" ({})", status_look(s).word.to_lowercase())
                            });
                            let (from, to) = (called(&e.from), called(&e.to));
                            (format!("{from} → {to}: {}{status}", e.says), None)
                        })
                        .collect(),
                })
                .collect();
            &own
        }
    };
    if !key.is_empty() {
        y += 8.0;
    }
    for item in key {
        let colour = item.colour.unwrap_or(INK);
        parts.push(circle(MARGIN + 9.0, y - 4.0, &item.n, colour));
        for (row, colour) in &item.rows {
            let attrs = format!(r#"fill="{}""#, colour.unwrap_or(INK));
            put(&mut parts, &mut y, row, MARGIN + 26.0, 11.5, &attrs, 16.0);
        }
        y += 4.0;
    }

    let mut shown: HashSet<&str> = HashSet::new();
    for b in &model.boxes {
        shown.extend(b.status);
        shown.extend(b.inside.iter().flatten().map(|(status, _)| *status));
    }
    for l in &model.lines {
        shown.extend(l.status);
        shown.extend(l.entries.iter().filter_map(|e| e.status));
    }
    shown.extend(model.inner.iter().flatten().map(|(status, _)| *status));
    let mut x = MARGIN;
    let mut legend = String::new();
    y += 14.0;
    for status in STATUSES.into_iter().filter(|s| shown.contains(s)) {
        let look = status_look(status);
        let taken = 44.0 + text_width(look.word, 11.0) + 20.0;
        if x + taken > width - MARGIN {
            (x, y) = (MARGIN, y + 22.0);
        }
        legend += &format!(
            r#"<rect x="{}" y="{}" width="34" height="14" rx="3" fill="none" {}/>"#,
            n(round(x)),
            n(y - 11.0),
            stroke(look)
        );
        let ink = format!(r#"fill="{INK}""#);
        legend += &text(x + 42.0, y, look.word, 11.0, &ink);
        x += taken;
    }
    if !legend.is_empty() {
        parts.push(format!(r#"<g class="tenet-legend">{legend}</g>"#));
    }
    let height = n((y + 20.0).ceil());
    let width = n(width);
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\">\n{}\n</svg>\n",
        parts.join("\n")
    )
}

const CONTEXT: owned::Kind = owned::Kind {
    infix: ".context",
    separator: '-',
    tag: "tenet-context",
};

/// Draw the context view of a design that asks for one, and remove one no longer asked for.
pub(super) fn write(file: &Path, checked: &Checked) -> Result<(), String> {
    let mut wanted = Vec::new();
    if checked.arch.get("context").is_some_and(truthy) {
        let zones = zones::zones_of(checked.arch).map(|_| {
            let grid = write::beside(file, ".zones.svg");
            grid.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        let model = context::model(checked.arch, checked.findings, checked.blocks)?;
        let options = Options {
            checked: checked.ran,
            repo: checked.repo_checks,
            zones,
        };
        wanted.push((String::new(), draw(&model, &options)));
    }
    owned::write_set(file, &CONTEXT, wanted)
}

pub(super) fn stale(file: &Path, message: &str) -> Result<(), String> {
    owned::stale_set(file, &CONTEXT, &[message.to_string()])
}
