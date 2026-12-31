//! Where JavaScript and Rust differ in a way a user would see: numbers as text, the order of
//! keys, and what `String(value)` gives.

use serde_json::{Map, Value};

/// A number as data. JavaScript has one kind, so whole numbers are one kind here too.
pub fn number(n: f64) -> Value {
    const SAFE: f64 = 9_007_199_254_740_992.0;
    if !n.is_finite() {
        Value::Null
    } else if n.fract() == 0.0 && n.abs() <= SAFE {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

pub fn number_text(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_string()
}

/// `String(value)`.
pub fn text(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => text(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// A key that JavaScript treats as an array index, which it puts first, in numeric order.
fn index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// A value read from JSON as JavaScript holds it: one kind of number, and its order of keys.
pub fn normal(value: Value) -> Value {
    match value {
        Value::Number(n) => n.as_f64().map_or(Value::Null, number),
        Value::Array(items) => Value::Array(items.into_iter().map(normal).collect()),
        Value::Object(map) => Value::Object(ordered(
            map.into_iter().map(|(k, v)| (k, normal(v))).collect(),
        )),
        other => other,
    }
}

/// The keys of an object in the order JavaScript would give them.
pub fn ordered(map: Map<String, Value>) -> Map<String, Value> {
    if !map.keys().any(|k| index(k).is_some()) {
        return map;
    }
    let (mut numbered, named): (Vec<_>, Vec<_>) =
        map.into_iter().partition(|(k, _)| index(k).is_some());
    numbered.sort_by_key(|(k, _)| index(k));
    numbered.into_iter().chain(named).collect()
}

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(&mut out, value, None);
    out
}

/// `JSON.stringify(value, null, 2)`.
pub fn pretty(value: &Value) -> String {
    let mut out = String::new();
    write(&mut out, value, Some(0));
    out
}

fn write(out: &mut String, value: &Value, depth: Option<usize>) {
    let inner = depth.map(|d| d + 1);
    let newline = |out: &mut String, depth: Option<usize>| {
        if let Some(d) = depth {
            out.push('\n');
            out.extend(std::iter::repeat_n("  ", d));
        }
    };
    let quoted = |out: &mut String, s: &str| out.push_str(&Value::from(s).to_string());
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(_) | Value::Number(_) => out.push_str(&text(value)),
        Value::String(s) => quoted(out, s),
        Value::Array(items) if items.is_empty() => out.push_str("[]"),
        Value::Object(map) if map.is_empty() => out.push_str("{}"),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                newline(out, inner);
                write(out, item, inner);
            }
            newline(out, depth);
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                newline(out, inner);
                quoted(out, key);
                out.push(':');
                if depth.is_some() {
                    out.push(' ');
                }
                write(out, item, inner);
            }
            newline(out, depth);
            out.push('}');
        }
    }
}
