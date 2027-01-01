//! Where Python and Rust differ in a way a user would see: values as text, lines of a file.

pub mod files;
pub mod ip;
pub mod re;

use fancy_regex::Regex;
use serde_json::Value;
use std::fmt::Write;
use std::path::Path;
use std::sync::LazyLock;

/// `str.isprintable` for one character: nothing Unicode calls "other" or a separator, but the space.
pub fn printable(c: char) -> bool {
    static HIDDEN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{C}\p{Z}]").expect("a pattern of ours"));
    c == ' '
        || (c.is_ascii() && !c.is_ascii_control())
        || (!c.is_ascii() && !HIDDEN.is_match(c.encode_utf8(&mut [0; 4])).unwrap_or(true))
}

/// One line for a terminal or a build log: there "::" at the start and "##[" are commands.
pub fn shown(text: &str) -> String {
    let line: String = text
        .chars()
        .map(|c| if printable(c) { c } else { ' ' })
        .collect();
    let line = line.replace("##[", "## [");
    if line.trim_start().starts_with("::") {
        line.replacen("::", ": :", 1)
    } else {
        line
    }
}

/// `repr(float)`: the shortest digits, with an exponent below 1e-4 and from 1e16.
fn float(x: f64) -> String {
    if !x.is_finite() {
        return if x.is_nan() {
            "nan".into()
        } else if x > 0.0 {
            "inf".into()
        } else {
            "-inf".into()
        };
    }
    let text = format!("{x:e}");
    let (digits, exponent) = text.split_once('e').expect("an exponent");
    let exponent: i32 = exponent.parse().expect("a number");
    if !(-4..16).contains(&exponent) {
        let sign = if exponent < 0 { '-' } else { '+' };
        return format!("{digits}e{sign}{:02}", exponent.abs());
    }
    let plain = format!("{x}");
    if plain.contains('.') {
        plain
    } else {
        plain + ".0"
    }
}

fn number(n: &serde_json::Number) -> String {
    match (n.as_i64(), n.as_u64()) {
        (Some(i), _) => i.to_string(),
        (_, Some(u)) => u.to_string(),
        // A whole number longer than 64 bits is held as its digits.
        _ if !n.is_f64() => n.to_string(),
        _ => float(n.as_f64().unwrap_or(f64::NAN)),
    }
}

/// `repr(value)` of what Python reads from this JSON.
pub fn repr(value: &Value) -> String {
    match value {
        Value::Null => "None".into(),
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::Number(n) => number(n),
        Value::String(s) => repr_str(s),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(repr).collect::<Vec<_>>().join(", ")
        ),
        Value::Object(map) => format!(
            "{{{}}}",
            map.iter()
                .map(|(k, v)| format!("{}: {}", repr_str(k), repr(v)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

pub fn repr_str(s: &str) -> String {
    let quote = if s.contains('\'') && !s.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut out = String::from(quote);
    for c in s.chars() {
        let n = u32::from(c);
        match c {
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\\' => out.push_str("\\\\"),
            c if c == quote => {
                out.push('\\');
                out.push(c);
            }
            c if printable(c) => out.push(c),
            _ if n <= 0xff => write!(out, "\\x{n:02x}").expect("a string"),
            _ if n <= 0xffff => write!(out, "\\u{n:04x}").expect("a string"),
            _ => write!(out, "\\U{n:08x}").expect("a string"),
        }
    }
    out.push(quote);
    out
}

/// One text for two values `==` holds as one, to compare numbers and look ids up by: a boolean is
/// the number it stands for, and a whole number is its digits, however long.
pub fn hashed(value: &Value) -> String {
    let text = match value {
        Value::Bool(b) => u8::from(*b).to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if n.is_f64() && f.fract() == 0.0 => format!("{f:.0}"),
            Some(f) if n.is_f64() => f.to_string(),
            _ => n.to_string(),
        },
        other => other.to_string(),
    };
    if text == "-0" { "0".into() } else { text }
}

/// JSON text as a value. A float is held in its shortest form, and one out of range is refused;
/// a whole number keeps every digit.
pub fn json(text: &str) -> Result<Value, serde_json::Error> {
    plain(serde_json::from_str(text)?)
}

/// What `json` does to a value already read.
pub fn plain(mut value: Value) -> Result<Value, serde_json::Error> {
    let mut pending = vec![&mut value];
    while let Some(next) = pending.pop() {
        match next {
            // By its text: `is_f64` is false for a float out of range.
            Value::Number(n) if n.to_string().contains(['.', 'e', 'E']) => {
                *n = n
                    .as_f64()
                    .and_then(serde_json::Number::from_f64)
                    .ok_or_else(|| serde::de::Error::custom("number out of range"))?;
            }
            Value::Array(items) => pending.extend(items),
            Value::Object(map) => pending.extend(map.values_mut()),
            _ => {}
        }
    }
    Ok(value)
}

/// The value with the keys of every map in order.
pub fn sorted(value: &Value) -> Value {
    match value {
        Value::Array(items) => items.iter().map(sorted).collect(),
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by_key(|(k, _)| k.as_str());
            Value::Object(
                entries
                    .iter()
                    .map(|(k, v)| ((*k).clone(), sorted(v)))
                    .collect(),
            )
        }
        one => one.clone(),
    }
}

/// `str(value)`.
pub fn string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => repr(other),
    }
}

fn dump_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\r' => out.push_str("\\r"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            ' '..='~' => out.push(c),
            _ => {
                for unit in c.encode_utf16(&mut [0; 2]) {
                    write!(out, "\\u{unit:04x}").expect("a string");
                }
            }
        }
    }
    out.push('"');
}

fn dump(out: &mut String, value: &Value, indent: Option<usize>, depth: usize) {
    let newline = |out: &mut String, depth: usize| {
        if let Some(width) = indent {
            out.push('\n');
            out.extend(std::iter::repeat_n(' ', width * depth));
        }
    };
    let comma = if indent.is_some() { "," } else { ", " };
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&number(n)),
        Value::String(s) => dump_str(out, s),
        Value::Array(items) if items.is_empty() => out.push_str("[]"),
        Value::Object(map) if map.is_empty() => out.push_str("{}"),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(comma);
                }
                newline(out, depth + 1);
                dump(out, item, indent, depth + 1);
            }
            newline(out, depth);
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in map.iter().enumerate() {
                if i > 0 {
                    out.push_str(comma);
                }
                newline(out, depth + 1);
                dump_str(out, key);
                out.push_str(": ");
                dump(out, item, indent, depth + 1);
            }
            newline(out, depth);
            out.push('}');
        }
    }
}

/// `json.dumps(value, indent=indent)`.
pub fn dumps(value: &Value, indent: Option<usize>) -> String {
    let mut out = String::new();
    dump(&mut out, value, indent, 0);
    out
}

/// `Path.read_text(errors="ignore")`: bytes that are not UTF-8 are dropped, and every line ends in `\n`.
pub fn read_text(path: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    let text: String = bytes.utf8_chunks().map(|chunk| chunk.valid()).collect();
    Ok(text.replace("\r\n", "\n").replace('\r', "\n"))
}

/// `str.splitlines`.
pub fn lines(text: &str) -> impl Iterator<Item = &str> {
    let mut rest = text;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let end = rest.find([
            '\n', '\r', '\x0b', '\x0c', '\x1c', '\x1d', '\x1e', '\u{85}', '\u{2028}', '\u{2029}',
        ]);
        let Some(end) = end else {
            return Some(std::mem::take(&mut rest));
        };
        let line = &rest[..end];
        let after = &rest[end..];
        let length = if after.starts_with("\r\n") {
            2
        } else {
            after.chars().next().map_or(0, char::len_utf8)
        };
        rest = &after[length..];
        Some(line)
    })
}

/// `bool(value)`.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// A value as a list: itself if it is one, nothing for none, else a list of it.
pub fn listed(value: Option<&Value>) -> Vec<Value> {
    match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.clone(),
        Some(other) => vec![other.clone()],
    }
}

/// `left == right`: a boolean is the number it stands for, and one number is another whatever
/// its kind, compared without rounding.
pub fn equal(left: &Value, right: &Value) -> bool {
    let number = |v: &Value| matches!(v, Value::Bool(_) | Value::Number(_));
    match (left, right) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| equal(v, w)))
        }
        _ if number(left) && number(right) => hashed(left) == hashed(right),
        _ => left == right,
    }
}

/// Python's `str.strip()`: Unicode white space and the four separators before the space.
pub fn strip(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || ('\x1c'..='\x1f').contains(&c))
}
