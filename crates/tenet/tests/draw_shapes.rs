//! One box of a picture (`shapes.mjs`, and `shapes.test.mjs`). `data/shapes.json` is what `shapes.mjs` draws for
//! the parts of the public examples and for awkward ones.

use serde_json::{Value, json};
use tenet::draw::kinds::{KINDS, kind_of};
use tenet::draw::shapes::{At, box_of, group, heading_of, sample, size_of, text_width, wrap};

fn recorded() -> Value {
    serde_json::from_str(include_str!("data/shapes.json")).unwrap()
}

fn controls(case: &Value) -> Vec<String> {
    let list = case["controls"].as_array().unwrap();
    list.iter()
        .map(|c| c.as_str().unwrap().to_string())
        .collect()
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap()
}

#[test]
fn sizes_and_kinds_match_today() {
    for case in recorded()["cases"].as_array().unwrap() {
        let (node, controls) = (&case["node"], controls(case));
        let size = size_of(node, &controls);
        assert_eq!(
            (size.width, size.height),
            (
                number(&case["size"]["width"]),
                number(&case["size"]["height"])
            ),
            "{node}"
        );
        let heading = heading_of(node, &controls);
        assert_eq!(
            (heading.width, heading.height),
            (
                number(&case["heading"]["width"]),
                number(&case["heading"]["height"])
            ),
            "{node}"
        );
        let picked = kind_of(node);
        // JavaScript hands `icon: [webapp]` back as the list it was; the box is the same.
        let mut expected = case["kind"].clone();
        if let Some(Value::String(name)) = case["kind"]["kind"].as_array().and_then(|a| a.first()) {
            expected["kind"] = json!(name);
        }
        assert_eq!(
            json!({"kind": picked.kind, "word": picked.word, "external": picked.external}),
            expected,
            "{node}"
        );
    }
}

#[test]
fn boxes_and_groups_match_today() {
    for case in recorded()["cases"].as_array().unwrap() {
        let (node, controls) = (&case["node"], controls(case));
        let size = size_of(node, &controls);
        let at = At {
            x: 10.25,
            y: -3.05,
            width: size.width,
            height: size.height,
            failed: case["failed"].as_bool().unwrap(),
        };
        assert_eq!(
            box_of(node, &controls, at),
            case["box"].as_str().unwrap(),
            "{node}"
        );
        let (frame, title) = group(node, &controls, at);
        assert_eq!(frame, case["group"]["frame"].as_str().unwrap(), "{node}");
        assert_eq!(title, case["group"]["title"].as_str().unwrap(), "{node}");
    }
}

#[test]
fn key_samples_match_today() {
    for case in recorded()["samples"].as_array().unwrap() {
        let kind = case["kind"]
            .as_str()
            .and_then(|k| KINDS.iter().find(|s| s.kind == k))
            .map(|s| s.kind);
        let got = sample(kind, case["external"].as_bool().unwrap(), 12.5, 7.0);
        assert_eq!(got, case["svg"].as_str().unwrap());
    }
}

#[test]
fn wrap_cuts_by_character() {
    let lines = wrap(&"界".repeat(10_000), 12.5, 180.0, 2);
    assert_eq!(lines.len(), 2);
    assert!(lines[1].ends_with('…'), "{}", lines[1]);
    assert!(lines.iter().all(|line| text_width(line, 12.5) <= 180.0));
}
