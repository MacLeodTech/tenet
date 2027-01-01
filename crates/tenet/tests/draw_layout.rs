//! Where each box and line goes (`layout.mjs`, and `layout.test.mjs`).

use std::collections::BTreeSet;
use std::path::Path;

use serde_json::{Value, json};
use tenet::design::load::{self, Options};
use tenet::draw::layout::{Placed, PlacedBox, layout};
use tenet::draw::shapes::Size;

fn size(_: &Value, group: bool) -> Size {
    let (width, height) = if group { (120.0, 40.0) } else { (180.0, 60.0) };
    Size { width, height }
}

fn protocol(relationship: &Value) -> String {
    relationship["protocol"].as_str().unwrap_or_default().into()
}

fn place(arch: &Value) -> Placed {
    layout(arch, &size, &protocol).unwrap()
}

fn nodes(ids: &[&str]) -> Vec<Value> {
    ids.iter()
        .map(|id| json!({"unique-id": id, "node-type": "service", "name": id}))
        .collect()
}

fn connects(id: &str, a: &str, b: &str, protocol: Option<&str>) -> Value {
    let mut r = json!({"unique-id": id, "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}});
    if let Some(protocol) = protocol {
        r["protocol"] = json!(protocol);
    }
    r
}

fn holds(id: &str, container: &str, members: &[&str]) -> Value {
    json!({"unique-id": id, "relationship-type": {"composed-of": {"container": container, "nodes": members}}})
}

fn inside(a: &PlacedBox, b: &PlacedBox) -> bool {
    a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height
}

fn overlap(a: (f64, f64, f64, f64), b: &PlacedBox) -> bool {
    a.0 < b.x + b.width && b.x < a.0 + a.2 && a.1 < b.y + b.height && b.y < a.1 + a.3
}

fn rect(b: &PlacedBox) -> (f64, f64, f64, f64) {
    (b.x, b.y, b.width, b.height)
}

/// Any two boxes are apart, or a group holds the other; no label lies on a box.
fn tidy(placed: &Placed) {
    for (i, a) in placed.boxes.iter().enumerate() {
        assert!(
            a.x >= 0.0
                && a.y >= 0.0
                && a.x + a.width <= placed.width
                && a.y + a.height <= placed.height,
            "{} is outside",
            a.id
        );
        for b in &placed.boxes[i + 1..] {
            assert!(
                !overlap(rect(a), b) || a.group && inside(b, a) || b.group && inside(a, b),
                "{} overlaps {}",
                a.id,
                b.id
            );
        }
    }
    for label in placed.lines.iter().filter_map(|l| l.label.as_ref()) {
        for b in placed.boxes.iter().filter(|b| !b.group) {
            assert!(
                !overlap((label.x, label.y, label.width, label.height), b),
                "{} lies on {}",
                label.text,
                b.id
            );
        }
    }
}

#[test]
fn every_part_of_a_real_model_is_placed() {
    let arch: Value = serde_json::from_str(include_str!(
        "../../../models/opsdeck.full.architecture.json"
    ))
    .unwrap();
    let placed = place(&arch);
    tidy(&placed);
    for node in arch["nodes"].as_array().unwrap() {
        assert!(
            placed
                .boxes
                .iter()
                .any(|b| node["unique-id"] == b.id.as_str()),
            "{node}"
        );
    }
    let depths: Vec<usize> = placed
        .boxes
        .iter()
        .filter(|b| b.group)
        .map(|b| b.depth)
        .collect();
    assert!(depths.is_sorted());
    assert_eq!(place(&arch), placed);
}

#[test]
fn a_line_has_its_protocol_as_a_label_or_none() {
    let placed = place(&json!({"nodes": nodes(&["a", "b", "c"]), "relationships": [
        connects("one", "a", "b", Some("HTTPS")), connects("two", "a", "b", Some("JDBC")), connects("three", "b", "c", None)]}));
    tidy(&placed);
    let labels: BTreeSet<_> = placed
        .lines
        .iter()
        .map(|l| {
            (
                l.relationship["unique-id"].as_str().unwrap(),
                l.label.as_ref().map(|l| l.text.as_str()),
            )
        })
        .collect();
    assert_eq!(
        labels,
        BTreeSet::from([
            ("one", Some("HTTPS")),
            ("three", None),
            ("two", Some("JDBC"))
        ])
    );
    for line in &placed.lines {
        assert!(line.points.len() >= 2);
        assert!(
            line.label
                .as_ref()
                .is_none_or(|l| l.width > 0.0 && l.height > 0.0 && l.y > 0.0)
        );
    }
}

#[test]
fn a_part_in_two_groups_is_drawn_in_both() {
    let placed = place(
        &json!({"nodes": nodes(&["g1", "g2", "shared", "api"]), "relationships": [
        holds("c1", "g1", &["shared"]), holds("c2", "g2", &["shared"]), connects("r", "api", "shared", Some("TLS"))]}),
    );
    tidy(&placed);
    assert_eq!(placed.boxes.iter().filter(|b| b.id == "shared").count(), 2);
    let labels: Vec<_> = placed
        .lines
        .iter()
        .map(|l| l.label.as_ref().unwrap().text.as_str())
        .collect();
    assert_eq!(labels, ["TLS", "TLS"]);
}

#[test]
fn interacts_fans_out() {
    let placed = place(
        &json!({"nodes": nodes(&["me", "a", "b"]), "relationships": [
        {"unique-id": "i", "relationship-type": {"interacts": {"actor": "me", "nodes": ["a", "b"]}}}]}),
    );
    assert_eq!(placed.lines.len(), 2);
}

#[test]
fn a_group_is_as_wide_as_its_title_needs() {
    let wide = |_: &Value, group: bool| {
        let (width, height) = if group { (600.0, 80.0) } else { (180.0, 60.0) };
        Size { width, height }
    };
    let arch = json!({"nodes": nodes(&["g", "a"]), "relationships": [holds("c", "g", &["a"])]});
    let placed = layout(&arch, &wide, &protocol).unwrap();
    assert!(placed.boxes[0].width >= 600.0, "{}", placed.boxes[0].width);
    assert!(placed.boxes[1].y - placed.boxes[0].y >= 80.0);
}

#[test]
fn too_many_copies_draws_each_part_once() {
    let groups: Vec<String> = (0..40).map(|i| format!("g{i}")).collect();
    let shared: Vec<String> = (0..30).map(|i| format!("s{i}")).collect();
    let members: Vec<&str> = shared.iter().map(String::as_str).collect();
    let all: Vec<&str> = groups.iter().chain(&shared).map(String::as_str).collect();
    let relationships: Vec<Value> = groups
        .iter()
        .map(|g| holds(&format!("c-{g}"), g, &members))
        .collect();
    let placed = place(&json!({"nodes": nodes(&all), "relationships": relationships}));
    assert_eq!(placed.boxes.iter().filter(|b| b.id == "s0").count(), 1);
    assert!(placed.limited);
}

#[test]
fn no_parts() {
    let placed = place(&json!({"nodes": [], "relationships": []}));
    assert_eq!(
        (
            placed.width,
            placed.height,
            placed.boxes.len(),
            placed.lines.len()
        ),
        (0.0, 0.0, 0, 0)
    );
}

#[test]
fn a_large_design_is_laid_out_in_seconds() {
    let mut seed = 7u64;
    let mut random = |n: u64| {
        seed = seed * 48271 % 2147483647;
        seed % n
    };
    let ids: Vec<String> = (0..150).map(|i| format!("n{i}")).collect();
    let groups: Vec<String> = (0..15).map(|i| format!("g{i}")).collect();
    let all: Vec<&str> = groups.iter().chain(&ids).map(String::as_str).collect();
    let mut relationships: Vec<Value> = groups
        .iter()
        .enumerate()
        .map(|(i, g)| {
            let members: Vec<&str> = ids[i * 10..i * 10 + 10]
                .iter()
                .map(String::as_str)
                .collect();
            holds(&format!("c-{g}"), g, &members)
        })
        .collect();
    for i in 0..200 {
        let (a, b) = (random(150) as usize, random(150) as usize);
        relationships.push(connects(&format!("r{i}"), &ids[a], &ids[b], Some("HTTPS")));
    }
    let started = std::time::Instant::now();
    place(&json!({"nodes": nodes(&all), "relationships": relationships}));
    assert!(
        started.elapsed().as_secs_f64() < 8.0,
        "{:?}",
        started.elapsed()
    );
}

/// Whether a point is within 1 of the box's border.
fn on_border((x, y): (f64, f64), b: &PlacedBox) -> bool {
    let near =
        x >= b.x - 1.0 && x <= b.x + b.width + 1.0 && y >= b.y - 1.0 && y <= b.y + b.height + 1.0;
    near && [x - b.x, x - b.x - b.width, y - b.y, y - b.y - b.height]
        .iter()
        .any(|d| d.abs() <= 1.0)
}

/// A connection starts on its source and ends on its destination; any other line does so on some box.
fn meets(arch: &Value, what: &str) {
    let placed = place(arch);
    for line in &placed.lines {
        let connects = &line.relationship["relationship-type"]["connects"];
        let ends = [
            (line.points[0], "source"),
            (*line.points.last().unwrap(), "destination"),
        ];
        for (point, end) in ends {
            let id = connects[end]["node"].as_str();
            let on = |b: &PlacedBox| id.is_none_or(|id| b.id == id) && on_border(point, b);
            assert!(
                placed.boxes.iter().any(on),
                "{what}: {} at {point:?}",
                line.relationship["unique-id"]
            );
        }
    }
}

fn designs(folder: &Path, found: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            designs(&path, found);
        } else if path.to_string_lossy().ends_with(".tenet.yaml") {
            found.push(path);
        }
    }
}

#[test]
fn every_line_meets_its_boxes() {
    let mut found = Vec::new();
    designs(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples"),
        &mut found,
    );
    assert!(found.len() >= 10);
    let options = Options {
        library: Vec::new(),
        update: false,
        locked: false,
        offline: true,
    };
    for file in found {
        let Ok(arch) = load::design(&file, &options) else {
            continue;
        };
        meets(&arch, &file.display().to_string());
    }
    let awkward = json!({"nodes": nodes(&["g", "h", "a", "b", "s", "c"]), "relationships": [
        holds("c1", "g", &["a", "s"]), holds("c2", "h", &["b", "s"]), holds("c3", "a", &["c"]),
        connects("down", "g", "a", Some("x")), connects("deep", "g", "c", None), connects("up", "c", "g", None),
        connects("self", "b", "b", Some("loop")), connects("inner", "c", "c", None), connects("round", "g", "g", None),
        connects("across", "c", "b", Some("y")), connects("copies", "s", "a", None)]});
    meets(&awkward, "awkward");
}

#[test]
fn a_broken_graph_is_an_error() {
    let arch =
        json!({"nodes": nodes(&["a"]), "relationships": [connects("r", "a", "nobody", None)]});
    let failed = layout(&arch, &size, &protocol).unwrap_err();
    assert!(failed.to_string().contains("nobody"), "{failed}");
    let placed =
        place(&json!({"nodes": nodes(&["a"]), "relationships": [holds("h", "a", &["a"])]}));
    assert_eq!(placed.boxes.len(), 1);
}

#[test]
fn a_relationship_in_the_flat_form_keeps_its_line() {
    let flat = json!({"unique-id": "r", "relationship-type": "connects", "source": "a", "destination": "b"});
    let mut found = Vec::new();
    tenet::draw::containment::edges(&flat, &mut found);
    let ends: Vec<(&str, &str)> = found
        .iter()
        .map(|e| (e.source.as_str(), e.target.as_str()))
        .collect();
    assert_eq!(ends, [("a", "b")]);
}
