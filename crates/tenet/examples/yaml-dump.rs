//! Development only: what tenet reads from each YAML file named, one line of JSON each.
//! `tests/compare/yaml.mjs` runs it.

use serde_json::{Value, json};
use tenet::design::{js, yaml, yaml::Step};

fn walk(doc: &yaml::Document, value: &Value, path: &mut Vec<String>, out: &mut Vec<Value>) {
    let children: Vec<(String, &Value)> = match value {
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        _ => Vec::new(),
    };
    let in_list = value.is_array();
    for (name, child) in children {
        path.push(name);
        let mut steps = Vec::new();
        let mut at = Some(&doc.data);
        for part in path.iter() {
            let list = at.is_some_and(Value::is_array);
            steps.push(if list {
                Step::Index(part.parse().unwrap_or(0))
            } else {
                Step::Key(part)
            });
            at = at.and_then(|v| match v {
                Value::Array(a) => a.get(part.parse::<usize>().ok()?),
                other => other.get(part),
            });
        }
        out.push(json!([
            path.join("/"),
            doc.line(&steps),
            doc.key_line(&steps),
            in_list
        ]));
        walk(doc, child, path, out);
        path.pop();
    }
}

fn main() {
    for file in std::env::args().skip(1) {
        let text = String::from_utf8_lossy(&std::fs::read(&file).unwrap_or_default()).into_owned();
        let result = match yaml::parse(&text) {
            Ok(doc) => {
                let mut lines = Vec::new();
                walk(&doc, &doc.data, &mut Vec::new(), &mut lines);
                json!({"data": doc.data, "lines": lines})
            }
            Err(error) => json!({"error": error.message, "line": error.line}),
        };
        println!("{}", js::stringify(&result));
    }
}
