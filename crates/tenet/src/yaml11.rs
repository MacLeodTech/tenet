//! YAML 1.1 read as PyYAML's `safe_load` reads it: what the Python tools see in a repository's
//! files. `yes` and `on` are booleans, `22:22` is a number, and `<<` merges.

use saphyr_parser::{Event, Parser, ScalarStyle, Span, StrInput, Tag};
use serde_json::{Map, Value};
use std::collections::HashMap;

const DEPTH: usize = 500;
/// How many values a file may stand for, its aliases followed. Python shares what an alias names;
/// here it is copied, so there is an end to it.
const VALUES: u64 = 1_000_000;
/// How much may be copied for the anchors and aliases of manifests: text, and `VALUE` for each
/// value of it. The count of values alone does not hold a long text that is named many times. A
/// Compose file has no such limit.
const COPIED: u64 = 200_000_000;
const VALUE: u64 = 32;

#[derive(Debug, Default, PartialEq)]
pub struct Error {
    pub line: Option<usize>,
    /// A tag nothing here knows, such as Compose's `!reset`.
    pub tag: Option<String>,
    /// What is in the text that is not read here, where PyYAML and this would not agree.
    pub why: Option<String>,
}

fn at(line: usize) -> Error {
    Error {
        line: Some(line),
        tag: None,
        why: None,
    }
}

/// A value, how many values it stands for, what a copy of it costs, and whether it is the merge
/// key `<<`.
#[derive(Clone)]
struct Node {
    value: Value,
    weight: u64,
    bytes: u64,
    merge: bool,
}

struct Reader<'t> {
    parser: Parser<'t, StrInput<'t>>,
    anchors: HashMap<usize, Node>,
    values: u64,
    copied: u64,
    copy_limit: u64,
}

impl<'t> Reader<'t> {
    fn next(&mut self) -> Result<(Event<'t>, Span), Error> {
        match self.parser.next_event() {
            Some(Ok(event)) => Ok(event),
            Some(Err(error)) if error.info() == "recursion limit exceeded" => {
                Err(too_deep(error.marker().line()))
            }
            Some(Err(error)) => Err(at(error.marker().line())),
            None => Ok((Event::StreamEnd, Span::default())),
        }
    }

    fn count(&mut self, weight: u64, line: usize) -> Result<(), Error> {
        self.values = self.values.saturating_add(weight);
        if self.values > VALUES {
            return Err(too_many(line));
        }
        Ok(())
    }

    fn copy(&mut self, bytes: u64, line: usize) -> Result<(), Error> {
        self.copied = self.copied.saturating_add(bytes);
        if self.copied > self.copy_limit {
            return Err(not_read(
                line,
                "its anchors and aliases copy more than 200 MB, which is not read,",
            ));
        }
        Ok(())
    }

    fn node(&mut self, event: Event<'t>, span: Span, depth: usize) -> Result<Node, Error> {
        let line = span.start.line();
        if depth > DEPTH {
            return Err(too_deep(line));
        }
        let (id, node) = match event {
            Event::Scalar(text, style, id, tag) => {
                self.count(1, line)?;
                let (value, merge) = scalar(&text, style, tag.as_deref(), line)?;
                let node = Node {
                    value,
                    weight: 1,
                    bytes: VALUE + text.len() as u64,
                    merge,
                };
                (id, node)
            }
            Event::SequenceStart(id, tag) => {
                let kind = collection(tag.as_deref(), &["seq", "omap", "pairs"], line)?;
                self.count(1, line)?;
                let (mut items, mut weight) = (Vec::new(), 1u64);
                let mut bytes = VALUE;
                loop {
                    let (event, span) = self.next()?;
                    if matches!(event, Event::SequenceEnd) {
                        break;
                    }
                    let item = self.node(event, span, depth + 1)?;
                    weight = weight.saturating_add(item.weight);
                    bytes = bytes.saturating_add(item.bytes);
                    items.push(item.value);
                }
                // `!!omap` and `!!pairs`: each item is a map of one, taken as a pair.
                if matches!(kind, "omap" | "pairs") {
                    for item in &mut items {
                        let Value::Object(map) = item else {
                            return Err(at(line));
                        };
                        let Some((k, v)) = map.iter().next().filter(|_| map.len() == 1) else {
                            return Err(at(line));
                        };
                        *item = Value::Array(vec![Value::from(k.clone()), v.clone()]);
                    }
                }
                let node = Node {
                    value: Value::Array(items),
                    weight,
                    bytes,
                    merge: false,
                };
                (id, node)
            }
            Event::MappingStart(id, tag) => {
                collection(tag.as_deref(), &["map", "set"], line)?;
                self.count(1, line)?;
                let mut weight = 1u64;
                let mut bytes = VALUE;
                let (mut merged, mut pairs) = (None, Vec::new());
                loop {
                    let (event, span) = self.next()?;
                    if matches!(event, Event::MappingEnd) {
                        break;
                    }
                    let key_line = span.start.line();
                    let key = self.node(event, span, depth + 1)?;
                    let (event, span) = self.next()?;
                    let value = self.node(event, span, depth + 1)?;
                    weight = weight.saturating_add(key.weight + value.weight);
                    bytes = bytes.saturating_add(key.bytes + value.bytes);
                    if key.merge {
                        // Of several `<<` keys, PyYAML keeps the last.
                        merged = Some((value.value, key_line));
                    } else if key.value.is_array() || key.value.is_object() {
                        return Err(at(key_line));
                    } else {
                        pairs.push((super::py::string(&key.value), value.value));
                    }
                }
                let mut map = Map::new();
                if let Some((source, line)) = merged {
                    // Of a list of maps the first wins, so it is put in last.
                    let sources = match source {
                        Value::Array(items) => items,
                        one => vec![one],
                    };
                    for source in sources.into_iter().rev() {
                        let Value::Object(source) = source else {
                            return Err(at(line));
                        };
                        map.extend(source);
                    }
                }
                map.extend(pairs);
                let node = Node {
                    value: Value::Object(map),
                    weight,
                    bytes,
                    merge: false,
                };
                (id, node)
            }
            Event::Alias(id) => {
                // An alias to what it is itself part of has no value to stand for.
                let node = self.anchors.get(&id).ok_or_else(|| at(line))?;
                let (weight, bytes) = (node.weight, node.bytes);
                self.count(weight, line)?;
                self.copy(bytes, line)?;
                return Ok(self.anchors[&id].clone());
            }
            _ => return Err(at(line)),
        };
        if id > 0 {
            self.copy(node.bytes, line)?;
            self.anchors.insert(id, node.clone());
        }
        Ok(node)
    }
}

/// The kind a tag on a list or a map asks for.
fn collection(
    tag: Option<&Tag>,
    known: &[&'static str],
    line: usize,
) -> Result<&'static str, Error> {
    let Some(tag) = tag else {
        return Ok("");
    };
    if tag.handle == "!" && tag.suffix.is_empty() {
        return Ok("");
    }
    known
        .iter()
        .find(|k| tag.handle == "tag:yaml.org,2002:" && tag.suffix == **k)
        .copied()
        .ok_or_else(|| unknown(tag, line))
}

/// A file PyYAML reads and this does not.
fn not_read(line: usize, why: &str) -> Error {
    Error {
        line: Some(line),
        tag: None,
        why: Some(why.into()),
    }
}

fn too_many(line: usize) -> Error {
    not_read(
        line,
        "its aliases stand for more than a million values, which are not read,",
    )
}

/// A whole number PyYAML reads and nothing here can hold, rather than one it cannot read.
fn large(text: &str, line: usize) -> Error {
    let body = unsigned(text).replace('_', "");
    let digits = ["0b", "0x"].iter().find_map(|p| body.strip_prefix(p));
    if digits.unwrap_or(&body).is_empty() {
        at(line)
    } else {
        not_read(line, "holds a whole number too large to read")
    }
}

fn too_deep(line: usize) -> Error {
    not_read(line, "is nested too deeply to read")
}

fn unknown(tag: &Tag, line: usize) -> Error {
    Error {
        why: None,
        line: Some(line),
        tag: Some(format!("{}{}", tag.handle, tag.suffix)),
    }
}

/// What a scalar means, and whether it is the merge key.
fn scalar(
    text: &str,
    style: ScalarStyle,
    tag: Option<&Tag>,
    line: usize,
) -> Result<(Value, bool), Error> {
    let string = || Value::String(text.to_string());
    if let Some(tag) = tag {
        if tag.handle == "!" && tag.suffix.is_empty() {
            return Ok((string(), false));
        }
        if tag.handle != "tag:yaml.org,2002:" {
            return Err(unknown(tag, line));
        }
        // PyYAML reads these as bytes, which nothing here holds.
        if tag.suffix == "binary" {
            return Err(not_read(line, "holds !!binary, which is not read,"));
        }
        let found = match tag.suffix.as_str() {
            "str" => Some(string()),
            "null" => Some(Value::Null),
            "bool" => truth(&text.to_lowercase()),
            "int" => integer(text),
            "float" => float(text).or_else(|| integer(text)),
            "timestamp" => timestamp(text),
            _ => return Err(unknown(tag, line)),
        };
        return found.map(|v| (v, false)).ok_or_else(|| at(line));
    }
    if style != ScalarStyle::Plain {
        return Ok((string(), false));
    }
    let value = match text {
        "" | "~" | "null" | "Null" | "NULL" => Value::Null,
        "<<" => return Ok((string(), true)),
        "yes" | "Yes" | "YES" | "true" | "True" | "TRUE" | "on" | "On" | "ON" => Value::Bool(true),
        "no" | "No" | "NO" | "false" | "False" | "FALSE" | "off" | "Off" | "OFF" => {
            Value::Bool(false)
        }
        _ if is_float(text) => {
            float(text).ok_or_else(|| not_read(line, "holds .inf or .nan, which is not read,"))?
        }
        _ if is_integer(text) => integer(text).ok_or_else(|| large(text, line))?,
        // A date that does not exist stops Python too.
        _ if is_timestamp(text) => timestamp(text).ok_or_else(|| at(line))?,
        _ => string(),
    };
    Ok((value, false))
}

fn truth(text: &str) -> Option<Value> {
    match text {
        "yes" | "true" | "on" => Some(Value::Bool(true)),
        "no" | "false" | "off" => Some(Value::Bool(false)),
        _ => None,
    }
}

/// Whether every byte is one of `digits` or `_`.
fn all(text: &str, digits: fn(u8) -> bool) -> bool {
    text.bytes().all(|b| b == b'_' || digits(b))
}

fn unsigned(text: &str) -> &str {
    text.strip_prefix(['-', '+']).unwrap_or(text)
}

fn starts_with_digit(text: &str) -> bool {
    text.bytes().next().is_some_and(|b| b.is_ascii_digit())
}

/// `(:[0-5]?[0-9])+`, as the parts after the first.
fn sixties<'a>(parts: impl Iterator<Item = &'a str>) -> bool {
    let mut parts = parts.peekable();
    parts.peek().is_some()
        && parts.all(|p| {
            let b = p.as_bytes();
            matches!(b, [d] if d.is_ascii_digit())
                || matches!(b, [t, d] if (b'0'..=b'5').contains(t) && d.is_ascii_digit())
        })
}

fn is_integer(text: &str) -> bool {
    let text = unsigned(text);
    let some = |rest: &str, digits: fn(u8) -> bool| !rest.is_empty() && all(rest, digits);
    if let Some(rest) = text.strip_prefix("0b") {
        return some(rest, |b| matches!(b, b'0' | b'1'));
    }
    if let Some(rest) = text.strip_prefix("0x") {
        return some(rest, |b| b.is_ascii_hexdigit());
    }
    if text == "0" {
        return true;
    }
    if let Some(rest) = text.strip_prefix('0') {
        return some(rest, |b| (b'0'..=b'7').contains(&b));
    }
    let mut parts = text.split(':');
    let first = parts.next().unwrap_or_default();
    starts_with_digit(first)
        && all(first, |b| b.is_ascii_digit())
        && (!text.contains(':') || sixties(parts))
}

fn integer(text: &str) -> Option<Value> {
    let clean = text.replace('_', "");
    let negative = clean.starts_with('-');
    let body = unsigned(&clean);
    let radix = |digits: &str, radix: u32| i128::from_str_radix(digits, radix).ok();
    let n = if body == "0" {
        0
    } else if let Some(rest) = body.strip_prefix("0b") {
        radix(rest, 2)?
    } else if let Some(rest) = body.strip_prefix("0x") {
        radix(rest, 16)?
    } else if body.starts_with('0') {
        radix(body, 8)?
    } else {
        body.split(':').try_fold(0i128, |n, part| {
            n.checked_mul(60)?.checked_add(radix(part, 10)?)
        })?
    };
    let n = if negative { -n } else { n };
    Some(match i64::try_from(n) {
        Ok(n) => Value::from(n),
        Err(_) => Value::from(u64::try_from(n).ok()?),
    })
}

fn is_float(text: &str) -> bool {
    let body = unsigned(text);
    if matches!(body, ".inf" | ".Inf" | ".INF") || matches!(text, ".nan" | ".NaN" | ".NAN") {
        return true;
    }
    let (mantissa, exponent) = match body.split_once(['e', 'E']) {
        Some((m, e)) => (m, Some(e)),
        None => (body, None),
    };
    let exponent_reads = exponent.is_none_or(|e| {
        e.strip_prefix(['-', '+'])
            .is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
    });
    let digit = |b: u8| b.is_ascii_digit();
    let Some((whole, part)) = mantissa.split_once('.') else {
        return false;
    };
    // `.5`, which takes no sign.
    if whole.is_empty() {
        return body == text && starts_with_digit(part) && all(part, digit) && exponent_reads;
    }
    if whole.contains(':') {
        let mut parts = whole.split(':');
        let first = parts.next().unwrap_or_default();
        return exponent.is_none()
            && starts_with_digit(first)
            && all(first, digit)
            && sixties(parts)
            && all(part, digit);
    }
    starts_with_digit(whole) && all(whole, digit) && all(part, digit) && exponent_reads
}

/// Nothing for infinity and not-a-number, which the data here cannot hold.
fn float(text: &str) -> Option<Value> {
    let clean = text.replace('_', "");
    let negative = clean.starts_with('-');
    let body = unsigned(&clean);
    let n = body
        .split(':')
        .try_fold(0.0f64, |n, part| Some(n * 60.0 + part.parse::<f64>().ok()?))?;
    let n = if negative { -n } else { n };
    serde_json::Number::from_f64(n).map(Value::Number)
}

/// The numbers of a date and its time, and what stands after them.
struct When {
    date: [u32; 3],
    time: Option<[u32; 3]>,
    fraction: String,
    zone: Option<(char, u32, u32)>,
}

fn when(text: &str) -> Option<When> {
    let mut rest = text;
    let number = |rest: &mut &str, least: usize, most: usize| {
        let n = rest
            .bytes()
            .take(most)
            .take_while(u8::is_ascii_digit)
            .count();
        let (digits, after) = rest.split_at(n);
        *rest = after;
        (n >= least).then(|| digits.parse::<u32>().ok()).flatten()
    };
    let take = |rest: &mut &str, c: char| {
        let found = rest.strip_prefix(c);
        *rest = found.unwrap_or(rest);
        found.is_some()
    };
    let year = number(&mut rest, 4, 4)?;
    take(&mut rest, '-').then_some(())?;
    let month = number(&mut rest, 1, 2)?;
    take(&mut rest, '-').then_some(())?;
    let day = number(&mut rest, 1, 2)?;
    let mut found = When {
        date: [year, month, day],
        time: None,
        fraction: String::new(),
        zone: None,
    };
    if rest.is_empty() {
        return Some(found);
    }
    let spaces = |rest: &mut &str| {
        let after = rest.trim_start_matches([' ', '\t']);
        let found = after.len() < rest.len();
        *rest = after;
        found
    };
    if !take(&mut rest, 'T') && !take(&mut rest, 't') && !spaces(&mut rest) {
        return None;
    }
    let hour = number(&mut rest, 1, 2)?;
    take(&mut rest, ':').then_some(())?;
    let minute = number(&mut rest, 2, 2)?;
    take(&mut rest, ':').then_some(())?;
    let second = number(&mut rest, 2, 2)?;
    found.time = Some([hour, minute, second]);
    if take(&mut rest, '.') {
        let n = rest.bytes().take_while(u8::is_ascii_digit).count();
        found.fraction = rest[..n].to_string();
        rest = &rest[n..];
    }
    let spaced = spaces(&mut rest);
    if take(&mut rest, 'Z') {
        found.zone = Some(('+', 0, 0));
    } else if let Some(sign) = rest.chars().next().filter(|c| "+-".contains(*c)) {
        rest = &rest[1..];
        let hours = number(&mut rest, 1, 2)?;
        let minutes = if take(&mut rest, ':') {
            number(&mut rest, 2, 2)?
        } else {
            0
        };
        found.zone = Some((sign, hours, minutes));
    } else if spaced {
        return None;
    }
    rest.is_empty().then_some(found)
}

fn is_timestamp(text: &str) -> bool {
    // A date alone is written in full: `2026-1-2` is text.
    when(text).is_some_and(|w| w.time.is_some() || text.len() == 10)
}

/// The date or time as Python's `str` writes it.
fn timestamp(text: &str) -> Option<Value> {
    let found = when(text)?;
    let [year, month, day] = found.date;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + u32::from(leap),
        _ => return None,
    };
    (year > 0 && (1..=days).contains(&day)).then_some(())?;
    let mut out = format!("{year:04}-{month:02}-{day:02}");
    if let Some([hour, minute, second]) = found.time {
        (hour < 24 && minute < 60 && second < 60).then_some(())?;
        out.push_str(&format!(" {hour:02}:{minute:02}:{second:02}"));
        let fraction: String = found
            .fraction
            .chars()
            .chain("000000".chars())
            .take(6)
            .collect();
        if fraction != "000000" {
            out.push_str(&format!(".{fraction}"));
        }
        if let Some((sign, hours, minutes)) = found.zone {
            (hours * 60 + minutes < 24 * 60).then_some(())?;
            out.push_str(&format!("{sign}{hours:02}:{minutes:02}"));
        }
    }
    Some(Value::String(out))
}

/// The one document of a file; null for an empty one.
/// What PyYAML refuses before reading, and what it takes for the end of a line where the parser
/// here does not: a comment would run on over what Compose reads as the next setting.
fn unread(text: &str) -> Option<Error> {
    let refused = |line: usize, why: String| Error {
        line: Some(line),
        tag: None,
        why: Some(why),
    };
    for (i, line) in text.split('\n').enumerate() {
        let line = line.strip_prefix('\u{feff}').unwrap_or(line);
        if let Some(c) = line.chars().find(|c| {
            c.is_control() && !matches!(c, '\t' | '\r')
                || matches!(c, '\u{2028}' | '\u{2029}' | '\u{fffe}' | '\u{ffff}')
        }) {
            let why = format!(
                "holds the character U+{:04X}, which is not read,",
                u32::from(c)
            );
            return Some(refused(i + 1, why));
        }
        if let Some(version) = line.strip_prefix("%YAML")
            && !version.trim_start().starts_with("1.")
        {
            return Some(refused(
                i + 1,
                "says a YAML version that is not read".into(),
            ));
        }
    }
    None
}

pub fn load(text: &str) -> Result<Value, Error> {
    Ok(documents(text, true)?.pop().unwrap_or(Value::Null))
}

/// Every document of a text, as PyYAML's `safe_load_all`. An anchor holds for its own document;
/// the limit on values is for the whole text.
pub fn load_all(text: &str) -> Result<Vec<Value>, Error> {
    documents(text, false)
}

/// The documents of a text; `one` refuses a second.
fn documents(text: &str, one: bool) -> Result<Vec<Value>, Error> {
    if let Some(error) = unread(text) {
        return Err(error);
    }
    let mut reader = Reader {
        parser: Parser::new_from_str(text.strip_prefix('\u{feff}').unwrap_or(text)),
        anchors: HashMap::new(),
        values: 0,
        copied: 0,
        // `one` is a Compose file.
        copy_limit: if one { u64::MAX } else { COPIED },
    };
    let mut found = Vec::new();
    loop {
        let (event, span) = reader.next()?;
        match event {
            Event::StreamEnd => break,
            Event::DocumentStart(_) => {
                if one && !found.is_empty() {
                    return Err(at(span.start.line()));
                }
                reader.anchors.clear();
                let (event, span) = reader.next()?;
                found.push(match event {
                    Event::DocumentEnd => Value::Null,
                    event => reader.node(event, span, 0)?.value,
                });
            }
            _ => {}
        }
    }
    Ok(found)
}
