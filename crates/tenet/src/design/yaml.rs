//! YAML 1.2 read as the `yaml` package reads it for tenet, keeping the line of every value.
//! `saphyr-parser` gives the structure; what each value means is decided here.

use super::{DesignError, js};
use saphyr_parser::{Event, Parser, ScalarStyle, Span, Tag};
use serde_json::{Map, Value};
use std::collections::HashMap;

/// Deeper than any design, and shallow enough to follow by recursion.
const DEPTH: usize = 500;
/// The `yaml` package's limit on how far aliases may multiply.
const ALIASES: u64 = 100;
const TWICE: &str = "Source contains multiple documents; please use YAML.parseAllDocuments()";

/// One step of a path into a document.
#[derive(Clone, Copy, Debug)]
pub enum Step<'a> {
    Key(&'a str),
    Index(usize),
}

struct Node {
    line: usize,
    /// Where it is written: character offsets, of use for a scalar or an alias.
    chars: (usize, usize),
    kind: Kind,
}

enum Kind {
    Scalar(Value),
    Seq(Vec<Node>),
    Map(Vec<(Node, Node)>),
    Alias(usize),
}

pub struct Document {
    pub data: Value,
    root: Node,
    /// The text as it was given, and what a byte order mark took from the front of it.
    text: String,
    mark: usize,
}

impl Node {
    fn step(&self, step: Step) -> Option<&Node> {
        match (&self.kind, step) {
            (Kind::Seq(items), Step::Index(i)) => items.get(i),
            (Kind::Seq(items), Step::Key(k)) => items.get(k.parse::<usize>().ok()?),
            (Kind::Map(pairs), step) => pairs
                .iter()
                .find(|(key, _)| match (&key.kind, step) {
                    (Kind::Scalar(Value::String(s)), Step::Key(k)) => s == k,
                    (Kind::Scalar(Value::Number(n)), Step::Index(i)) => {
                        n.as_u64() == Some(i as u64)
                    }
                    _ => false,
                })
                .map(|(_, value)| value),
            _ => None,
        }
    }
}

impl Document {
    fn get(&self, path: &[Step]) -> Option<&Node> {
        path.iter()
            .try_fold(&self.root, |node, step| node.step(*step))
    }

    /// The bytes of the scalar or alias written at exactly this path, in the text given to `parse`.
    pub fn span(&self, path: &[Step]) -> Option<(usize, usize)> {
        let node = self.get(path)?;
        if matches!(node.kind, Kind::Seq(_) | Kind::Map(_)) {
            return None;
        }
        let read = &self.text[self.mark..];
        let byte = |at: usize| read.char_indices().nth(at).map_or(read.len(), |(i, _)| i);
        let (start, end) = (byte(node.chars.0), byte(node.chars.1));
        let written = value_of(read.get(start..end)?);
        // `written` is a part of `read`: where it starts is how far into it it is.
        let start = written.as_ptr() as usize - read.as_ptr() as usize;
        Some((self.mark + start, self.mark + start + written.len()))
    }

    /// Whether a list is written at the path, itself and not by way of an alias.
    pub fn is_list(&self, path: &[Step]) -> bool {
        self.get(path)
            .is_some_and(|node| matches!(node.kind, Kind::Seq(_)))
    }

    /// The line of the value at a path, or of its closest parent.
    pub fn line(&self, path: &[Step]) -> Option<usize> {
        (0..=path.len())
            .rev()
            .find_map(|n| self.get(&path[..n]))
            .map(|node| node.line)
    }

    /// The line of the key that names the value at a path: where a reader looks for it.
    pub fn key_line(&self, path: &[Step]) -> Option<usize> {
        let (last, parent) = path.split_last()?;
        let name = match last {
            Step::Key(k) => (*k).to_string(),
            Step::Index(i) => i.to_string(),
        };
        if let Some(Node {
            kind: Kind::Map(pairs),
            ..
        }) = self.get(parent)
        {
            let found = pairs.iter().find(|(key, _)| match &key.kind {
                // A key written as nothing is never asked for by name.
                Kind::Scalar(value) => !value.is_null() && key_text(value) == name,
                _ => false,
            });
            if let Some((key, _)) = found {
                return Some(key.line);
            }
        }
        self.line(path)
    }
}

/// The value alone, from what the parser says a scalar takes up: that can begin with an anchor or a tag, and, after a
/// quoted value, end with a comment.
fn value_of(mut text: &str) -> &str {
    while text.starts_with(['&', '!']) {
        let end = text.find(char::is_whitespace).unwrap_or(text.len());
        text = text[end..].trim_start();
        while text.starts_with('#') {
            let end = text.find(['\n', '\r']).unwrap_or(text.len());
            text = text[end..].trim_start();
        }
    }
    let quote = text.chars().next().filter(|c| matches!(c, '"' | '\''));
    let mut rest = text.char_indices().skip(1).peekable();
    while let Some((at, c)) = quote.and_then(|_| rest.next()) {
        if c == '\\' && quote == Some('"') {
            rest.next();
        } else if Some(c) == quote {
            // In single quotes, two of them are one of them.
            if quote == Some('\'') && rest.peek().is_some_and(|(_, next)| *next == '\'') {
                rest.next();
            } else {
                return &text[..=at];
            }
        }
    }
    text.trim_end()
}

/// A key as the object it becomes names it.
fn key_text(key: &Value) -> String {
    match key {
        Value::Null => String::new(),
        other => js::text(other),
    }
}

struct Composer<'t> {
    parser: Parser<'t, saphyr_parser::StrInput<'t>>,
    /// The first thing wrong that the parser itself would not notice.
    problem: Option<DesignError>,
    anchors: HashMap<usize, Anchor>,
    text: &'t str,
}

/// What an anchor stands for, and how often it has been used.
struct Anchor {
    value: Value,
    count: u64,
    weight: u64,
}

type Composed = Result<(Node, Value), DesignError>;

impl<'t> Composer<'t> {
    fn next(&mut self) -> Result<(Event<'t>, Span), DesignError> {
        match self.parser.next_event() {
            Some(Ok(event)) => Ok(event),
            Some(Err(error)) => {
                let line = Some(error.marker().line());
                let unknown = error.info().contains("unknown anchor");
                let name = unknown.then(|| alias_name(self.text, error.marker().line()));
                Err(match name.flatten() {
                    Some(name) => DesignError::new(unresolved(&name), line),
                    None => DesignError::new(plain_words(error.info()), line),
                })
            }
            None => Ok((Event::StreamEnd, Span::default())),
        }
    }

    fn node(&mut self, event: Event<'t>, span: Span, depth: usize) -> Composed {
        let line = span.start.line();
        let chars = (span.start.index(), span.end.index());
        if depth > DEPTH {
            return Err(DesignError::new(
                "the file is nested too deeply",
                Some(line),
            ));
        }
        match event {
            Event::Scalar(text, style, id, tag) => {
                if style == ScalarStyle::Plain
                    && let Some(c @ ('>' | '|')) = text.chars().next()
                {
                    let message =
                        format!("Plain value cannot start with block scalar indicator {c}");
                    return Err(DesignError::new(message, Some(line)));
                }
                let value = scalar(&text, style, tag.as_deref())
                    .ok_or_else(|| DesignError::new("a number must be finite", Some(line)))?;
                self.remember(id, &value, 1);
                let node = Node {
                    line,
                    chars,
                    kind: Kind::Scalar(value.clone()),
                };
                Ok((node, value))
            }
            Event::SequenceStart(id, _) => {
                let (mut items, mut values) = (Vec::new(), Vec::new());
                loop {
                    let (event, span) = self.next()?;
                    if matches!(event, Event::SequenceEnd) {
                        break;
                    }
                    let (node, value) = self.node(event, span, depth + 1)?;
                    items.push(node);
                    values.push(value);
                }
                let value = Value::Array(values);
                let kind = Kind::Seq(items);
                let node = Node { line, chars, kind };
                let weight = self.weight(&node);
                self.remember(id, &value, weight);
                Ok((node, value))
            }
            Event::MappingStart(id, _) => {
                let mut pairs: Vec<(Node, Node)> = Vec::new();
                let mut map = Map::new();
                loop {
                    let (event, span) = self.next()?;
                    if matches!(event, Event::MappingEnd) {
                        break;
                    }
                    let (key, name) = self.node(event, span, depth + 1)?;
                    self.check_key(&key, &pairs);
                    let (event, span) = self.next()?;
                    let flow =
                        name.is_null() && self.text.chars().nth(span.start.index()) == Some('{');
                    let (node, value) = self.node(event, span, depth + 1)?;
                    // `: a: 1` is not something anyone means to write.
                    if name.is_null()
                        && !flow
                        && matches!(node.kind, Kind::Map(_))
                        && node.line == key.line
                    {
                        let message = "Nested mappings are not allowed in compact mappings";
                        self.problem
                            .get_or_insert_with(|| DesignError::new(message, Some(key.line)));
                    }
                    map.insert(key_text(&name), value);
                    pairs.push((key, node));
                }
                let value = Value::Object(js::ordered(map));
                let kind = Kind::Map(pairs);
                let node = Node { line, chars, kind };
                let weight = self.weight(&node);
                self.remember(id, &value, weight);
                Ok((node, value))
            }
            Event::Alias(id) => {
                let value = self.alias(id, line)?;
                let kind = Kind::Alias(id);
                Ok((Node { line, chars, kind }, value))
            }
            _ => Err(DesignError::new("it cannot be read as YAML", Some(line))),
        }
    }

    fn check_key(&mut self, key: &Node, before: &[(Node, Node)]) {
        let wrong = match &key.kind {
            Kind::Scalar(value) => before
                .iter()
                .any(|(other, _)| matches!(&other.kind, Kind::Scalar(v) if v == value))
                .then_some("Map keys must be unique"),
            Kind::Alias(id) => self
                .anchors
                .get(id)
                .is_some_and(|a| a.value.is_array() || a.value.is_object())
                .then_some("a key must be plain text"),
            _ => Some("a key must be plain text"),
        };
        if let Some(message) = wrong {
            self.problem
                .get_or_insert_with(|| DesignError::new(message, Some(key.line)));
        }
    }

    fn remember(&mut self, id: usize, value: &Value, weight: u64) {
        if id > 0 {
            let anchor = Anchor {
                value: value.clone(),
                count: 1,
                weight,
            };
            self.anchors.insert(id, anchor);
        }
    }

    /// How many values an alias inside this value stands for, at most.
    fn weight(&self, node: &Node) -> u64 {
        match &node.kind {
            Kind::Scalar(_) => 1,
            Kind::Seq(items) => items.iter().map(|n| self.weight(n)).max().unwrap_or(0),
            Kind::Map(pairs) => pairs
                .iter()
                .map(|(k, v)| self.weight(k).max(self.weight(v)))
                .max()
                .unwrap_or(0),
            Kind::Alias(id) => self
                .anchors
                .get(id)
                .map_or(0, |a| a.count.saturating_mul(a.weight)),
        }
    }

    fn alias(&mut self, id: usize, line: usize) -> Result<Value, DesignError> {
        // An alias to what it is itself part of has no value to stand for.
        let Some(anchor) = self.anchors.get_mut(&id) else {
            return Err(DesignError::new(
                "an alias cannot be used inside what it names",
                Some(line),
            ));
        };
        anchor.count += 1;
        if anchor.count.saturating_mul(anchor.weight) > ALIASES {
            return Err(DesignError::new(
                "Excessive alias count indicates a resource exhaustion attack",
                Some(line),
            ));
        }
        Ok(anchor.value.clone())
    }
}

/// The commonest of the parser's messages, said for someone who wrote the file.
fn plain_words(info: &str) -> String {
    const SAID: [(&str, &str); 5] = [
        (
            "mapping values are not allowed",
            "a \":\" is not expected here: check how this line is indented, or put the value in quotes",
        ),
        (
            "did not find expected key",
            "this line does not fit the lines above it: check how it is indented",
        ),
        (
            "did not find expected <document start>",
            "this line does not fit the lines above it: check how it is indented",
        ),
        ("simple key expect", "a \":\" is missing after a name"),
        ("recursion limit exceeded", "the file is nested too deeply"),
    ];
    SAID.iter()
        .find(|(theirs, _)| info.contains(theirs))
        .map_or_else(|| info.to_string(), |(_, ours)| (*ours).to_string())
}

/// The line of the first carriage return that no line feed follows. Today's reader does not end a line there, and
/// this one would: what is a comment to the one would be read by the other.
fn lone_return(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let at = (0..bytes.len()).find(|&i| bytes[i] == b'\r' && bytes.get(i + 1) != Some(&b'\n'))?;
    Some(1 + bytes[..at].iter().filter(|&&b| b == b'\n').count())
}

/// Whether `...` stands before the first document, which tenet counts as a second one.
fn starts_with_end_marker(text: &str) -> bool {
    let mut lines = text.lines().skip_while(|line| {
        let line = line.trim_start();
        line.is_empty() || line.starts_with(['#', '%'])
    });
    let first = lines.next().unwrap_or_default();
    let marker = first == "..." || first.starts_with("... ") || first.starts_with("...\t");
    marker && lines.any(|line| !line.trim().is_empty())
}

fn unresolved(name: &str) -> String {
    format!("Unresolved alias (the anchor must be set before the alias): {name}")
}

/// The name of the alias written on a line.
fn alias_name(text: &str, line: usize) -> Option<String> {
    let rest = text.lines().nth(line.checked_sub(1)?)?.split_once('*')?.1;
    let end = |c: char| c.is_whitespace() || ",]}".contains(c);
    Some(rest.split(end).next()?.to_string())
}

fn digits(text: &str, radix: u32) -> Option<f64> {
    (!text.is_empty()).then_some(())?;
    text.chars().try_fold(0.0, |n, c| {
        Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?))
    })
}

fn integer(text: &str) -> Option<f64> {
    if let Some(octal) = text.strip_prefix("0o") {
        return digits(octal, 8);
    }
    if let Some(hex) = text.strip_prefix("0x") {
        return digits(hex, 16);
    }
    let unsigned = text.strip_prefix(['-', '+']).unwrap_or(text);
    digits(unsigned, 10)?;
    text.parse().ok()
}

fn float(text: &str) -> Option<f64> {
    let unsigned = text.strip_prefix(['-', '+']).unwrap_or(text);
    if matches!(unsigned, ".inf" | ".Inf" | ".INF") {
        return Some(f64::INFINITY);
    }
    if matches!(text, ".nan" | ".NaN" | ".NAN") {
        return Some(f64::NAN);
    }
    let (mantissa, exponent) = match unsigned.split_once(['e', 'E']) {
        Some((m, e)) => (m, Some(e)),
        None => (unsigned, None),
    };
    let all = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let (whole, part) = match mantissa.split_once('.') {
        Some((w, p)) => (w, Some(p)),
        None => (mantissa, None),
    };
    let mantissa_reads = all(whole)
        && part.is_none_or(all)
        && (!whole.is_empty() || part.is_some_and(|p| !p.is_empty()));
    let exponent_reads = exponent.is_none_or(|e| {
        let e = e.strip_prefix(['-', '+']).unwrap_or(e);
        !e.is_empty() && all(e)
    });
    let written_as_float = part.is_some() || exponent.is_some();
    (mantissa_reads && exponent_reads && written_as_float)
        .then(|| text.parse().ok())
        .flatten()
}

/// What a scalar means: the core schema of YAML 1.2.
///
/// Nothing for infinity and not-a-number, which the data tenet writes cannot hold.
fn scalar(text: &str, style: ScalarStyle, tag: Option<&Tag>) -> Option<Value> {
    let string = || Value::String(text.to_string());
    let core = tag.filter(|t| t.handle == "tag:yaml.org,2002:");
    let kind = match (tag, core) {
        (Some(_), Some(t)) => Some(t.suffix.as_str()),
        // Any other tag means nothing to tenet.
        (Some(_), None) => return Some(string()),
        (None, _) if style != ScalarStyle::Plain => return Some(string()),
        (None, _) => None,
    };
    let null = matches!(text, "" | "~" | "null" | "Null" | "NULL");
    let truth = match text {
        "true" | "True" | "TRUE" => Some(Value::Bool(true)),
        "false" | "False" | "FALSE" => Some(Value::Bool(false)),
        _ => None,
    };
    let number = integer(text).or_else(|| float(text));
    let counts = matches!(kind, None | Some("int" | "float"));
    if counts && number.is_some_and(|n| !n.is_finite()) {
        return None;
    }
    let numeric = || number.map(js::number);
    let found = match kind {
        None if null => Some(Value::Null),
        None => truth.or_else(numeric),
        Some("null") => null.then_some(Value::Null),
        Some("bool") => truth,
        Some("int" | "float") => numeric(),
        Some(_) => None,
    };
    Some(found.unwrap_or_else(string))
}

/// Reads a design, a block or a manifest. `text` is the file as it is.
pub fn parse(text: &str) -> Result<Document, DesignError> {
    let given = text;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut composer = Composer {
        parser: Parser::new_from_str(text),
        problem: None,
        anchors: HashMap::new(),
        text,
    };
    if starts_with_end_marker(text) {
        return Err(DesignError::new(TWICE, Some(2)));
    }
    if let Some(line) = lone_return(text) {
        let message = "a carriage return without a line feed after it: end lines with LF or CRLF";
        return Err(DesignError::new(message, Some(line)));
    }
    let mut root = None;
    loop {
        let (event, span) = composer.next()?;
        match event {
            Event::StreamEnd => break,
            Event::DocumentStart(_) => {
                if root.is_some() {
                    let line = Some(span.start.line());
                    composer
                        .problem
                        .get_or_insert(DesignError::new(TWICE, line));
                }
                let (event, span) = composer.next()?;
                if matches!(event, Event::DocumentEnd) {
                    continue;
                }
                let composed = composer.node(event, span, 0)?;
                root.get_or_insert(composed);
            }
            _ => {}
        }
    }
    if let Some(problem) = composer.problem {
        return Err(problem);
    }
    let (root, data) = root.unwrap_or((
        Node {
            line: 1,
            chars: (0, 0),
            kind: Kind::Scalar(Value::Null),
        },
        Value::Null,
    ));
    Ok(Document {
        data,
        root,
        text: given.to_string(),
        mark: given.len() - text.len(),
    })
}

/// A design file: a map, or an error that says what it is instead.
pub fn read(text: &str) -> Result<Document, DesignError> {
    let document = parse(text)?;
    if document.data.is_null() {
        return Err(DesignError::new("the file is empty", None));
    }
    if !document.data.is_object() {
        return Err(DesignError::new(
            "the file must be a map with a \"nodes\" key",
            Some(1),
        ));
    }
    Ok(document)
}
