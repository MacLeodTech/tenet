//! The engine copy, on the graphs tenet builds. Each `.out.json` is what unchanged elkrs 0.1.1 answered.
//! serde_json has `arbitrary_precision` on here, as it has in tenet.

use std::fs;
use std::path::Path;

use serde_json::Value;

fn graphs() -> Vec<(String, String, Value)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/graphs");
    let mut found: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| {
            let name = e.unwrap().file_name().into_string().unwrap();
            let name = name.strip_suffix(".in.json")?.to_string();
            let input = fs::read_to_string(dir.join(format!("{name}.in.json"))).unwrap();
            let output = fs::read_to_string(dir.join(format!("{name}.out.json"))).unwrap();
            Some((name, input, serde_json::from_str(&output).unwrap()))
        })
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    assert!(found.len() >= 30, "fixtures are missing");
    found
}

fn same(expected: &Value, got: &Value, at: &str) {
    match (expected, got) {
        (Value::Object(e), Value::Object(g)) => {
            assert!(e.keys().eq(g.keys()), "{at}: different keys");
            e.iter()
                .for_each(|(k, v)| same(v, &g[k], &format!("{at}.{k}")));
        }
        (Value::Array(e), Value::Array(g)) => {
            assert_eq!(e.len(), g.len(), "{at}: different length");
            e.iter()
                .zip(g)
                .enumerate()
                .for_each(|(i, (e, g))| same(e, g, &format!("{at}[{i}]")));
        }
        (Value::Number(e), Value::Number(g)) => {
            let (e, g) = (e.as_f64().unwrap(), g.as_f64().unwrap());
            assert!((e - g).abs() < 1e-9, "{at}: {g}, expected {e}");
        }
        _ => assert_eq!(expected, got, "{at}"),
    }
}

#[test]
fn engine_gives_the_recorded_positions() {
    let engine = elk::create_elk();
    for (name, input, expected) in graphs() {
        same(&expected, &engine.layout_json(&input).unwrap(), &name);
    }
}

#[test]
fn engine_gives_the_same_answer_every_time() {
    for (name, input, _) in graphs() {
        let first = elk::create_elk().layout_json(&input).unwrap().to_string();
        for _ in 0..4 {
            let again = elk::create_elk().layout_json(&input).unwrap().to_string();
            assert_eq!(first, again, "{name}");
        }
    }
}

/// JSON readers stop at 128 levels by default, which is about forty groups inside each other.
#[test]
fn engine_reads_a_deeply_nested_graph() {
    let mut graph = r#"{"id":"leaf","width":40,"height":20}"#.to_string();
    for level in 0..100 {
        graph = format!(r#"{{"id":"g{level}","children":[{graph}]}}"#);
    }
    let input = format!(
        r#"{{"id":"root","layoutOptions":{{"elk.algorithm":"layered"}},"children":[{graph}]}}"#
    );
    std::thread::Builder::new()
        .stack_size(256 << 20)
        .spawn(move || elk::create_elk().layout_json(&input).map(drop))
        .unwrap()
        .join()
        .unwrap()
        .unwrap();
}
