//! CALM names a list entry in a path by its `unique-id`, not its position.

use super::Report;
use serde_json::Value;

fn with_ids(pointer: &str, data: &Value) -> String {
    let mut at = Some(data);
    let parts: Vec<String> = pointer
        .split('/')
        .skip(1)
        .map(|token| match at {
            Some(Value::Array(list)) => {
                let item = token.parse::<usize>().ok().and_then(|i| list.get(i));
                at = item;
                item.and_then(|i| i["unique-id"].as_str())
                    .unwrap_or(token)
                    .to_string()
            }
            _ => {
                at = at.and_then(|v| v.get(token));
                token.to_string()
            }
        })
        .collect();
    format!("/{}", parts.join("/"))
}

pub fn rewrite(report: &mut Report, arch: &Value, pattern: Option<&Value>) {
    for output in report.json_schema.iter_mut().chain(&mut report.rules) {
        let data = if output.source == "pattern" {
            pattern
        } else {
            Some(arch)
        };
        if let Some(data) = data {
            output.path = with_ids(&output.path, data);
        }
    }
}
