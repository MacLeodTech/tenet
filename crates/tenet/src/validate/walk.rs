//! The few kinds of JSON path the rules use, and how JavaScript reads a value.

use serde_json::Value;

/// A value and the path to it.
pub type At<'a> = (Vec<String>, &'a Value);

/// The entries of a list, or the values of an object.
pub fn children<'a>((path, value): &At<'a>) -> Vec<At<'a>> {
    let under = |key: String, child: &'a Value| {
        let mut path = path.clone();
        path.push(key);
        (path, child)
    };
    match value {
        Value::Array(list) => list
            .iter()
            .enumerate()
            .map(|(i, v)| under(i.to_string(), v))
            .collect(),
        Value::Object(map) => map.iter().map(|(k, v)| under(k.clone(), v)).collect(),
        _ => Vec::new(),
    }
}

pub fn get<'a>((path, value): &At<'a>, key: &str) -> Option<At<'a>> {
    value.get(key).map(|child| {
        let mut path = path.clone();
        path.push(key.to_string());
        (path, child)
    })
}

/// A rule's `field`. Where there is nothing to hold fields, CALM's rule engine takes the value itself.
pub fn field<'a>(at: &At<'a>, key: &str) -> Option<At<'a>> {
    match at.1 {
        Value::Object(_) | Value::Array(_) => get(at, key),
        _ => Some(at.clone()),
    }
}

/// Follows `keys` from each value, `*` standing for every child.
pub fn select<'a>(root: &'a Value, keys: &[&str]) -> Vec<At<'a>> {
    let mut found = vec![(Vec::new(), root)];
    for key in keys {
        found = found
            .iter()
            .flat_map(|at| match *key {
                "*" => children(at),
                key => get(at, key).into_iter().collect(),
            })
            .collect();
    }
    found
}

/// Every value below `at`, at any depth.
pub fn below<'a>(at: &At<'a>) -> Vec<At<'a>> {
    let mut found = Vec::new();
    for child in children(at) {
        let deeper = below(&child);
        found.push(child);
        found.extend(deeper);
    }
    found
}

pub fn pointer(path: &[String]) -> String {
    format!("/{}", path.join("/"))
}

/// How a value reads inside a JavaScript message.
pub fn text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(list) => list
            .iter()
            .map(|v| if v.is_null() { String::new() } else { text(v) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e15 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        _ => value.to_string(),
    }
}

/// JavaScript's `value == -1`.
pub fn is_minus_one(value: &Value) -> bool {
    match value {
        Value::Number(n) => n.as_f64() == Some(-1.0),
        Value::String(s) => s.trim().parse::<f64>() == Ok(-1.0),
        Value::Array(list) => list.len() == 1 && is_minus_one(&list[0]),
        _ => false,
    }
}

/// `[[ NAME ]]`, or with a prefix such as `BOOLEAN_` before the name.
pub fn is_placeholder(value: &Value, prefix: &str) -> bool {
    value
        .as_str()
        .and_then(|s| s.strip_prefix("[[")?.strip_suffix("]]"))
        .and_then(|inner| inner.trim().strip_prefix(prefix))
        .is_some_and(|name| {
            !name.is_empty() && name.chars().all(|c| c.is_ascii_uppercase() || c == '_')
        })
}
