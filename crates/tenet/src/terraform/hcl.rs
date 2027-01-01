//! What `.tf` files write, in the shapes `python-hcl2` gives: a string with its quotes, any other
//! expression as `${...}`, numbers and booleans as values. The parser's errors quote the file, so
//! none of them is passed on.

use hcl_edit::Span;
use hcl_edit::expr::{Expression, ObjectKey};
use hcl_edit::structure::{Body, Structure};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::Path;

/// What each resource, module and output block writes, by (kind of block, name).
pub type Texts = HashMap<(&'static str, String), Map<String, Value>>;

#[derive(Default)]
pub struct Read {
    pub locals: Map<String, Value>,
    pub texts: Texts,
    pub problems: Vec<String>,
}

/// The `.tf` files of a folder, in the order of their names.
pub fn read(folder: &Path) -> Read {
    let mut found = Read::default();
    let mut files: Vec<_> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().ends_with(".tf"))
        })
        .collect();
    files.sort();
    for file in files {
        let text = std::fs::read_to_string(&file).ok();
        let body = text
            .as_deref()
            .and_then(|t| Some((t, hcl_edit::parser::parse_body(t).ok()?)));
        match body {
            Some((text, body)) => add(&mut found, &body, text),
            None => {
                let name = file.file_name().unwrap_or_default().to_string_lossy();
                found.problems.push(format!("{name} could not be read"));
            }
        }
    }
    found
}

fn add(found: &mut Read, body: &Body, source: &str) {
    for structure in body.iter() {
        let Structure::Block(block) = structure else {
            continue;
        };
        let labels: Vec<&str> = block.labels.iter().map(|l| l.as_str()).collect();
        match (block.ident.as_str(), labels.as_slice()) {
            ("locals", []) => found.locals.extend(body_of(&block.body, source)),
            ("resource", [kind, name]) => {
                let key = ("resource", format!("{kind}.{name}"));
                found.texts.insert(key, body_of(&block.body, source));
            }
            ("output", [name]) => {
                let key = ("output", name.to_string());
                found.texts.insert(key, body_of(&block.body, source));
            }
            ("module", [name]) => {
                let key = ("module", name.to_string());
                found.texts.insert(key, body_of(&block.body, source));
            }
            _ => {}
        }
    }
}

fn body_of(body: &Body, source: &str) -> Map<String, Value> {
    let mut out = Map::new();
    for structure in body.iter() {
        match structure {
            Structure::Attribute(attribute) => {
                out.insert(
                    attribute.key.as_str().to_string(),
                    value(&attribute.value, source),
                );
            }
            Structure::Block(block) => {
                let inner = Value::Object(body_of(&block.body, source));
                let list = out
                    .entry(block.ident.as_str())
                    .or_insert_with(|| Value::Array(Vec::new()));
                if let Value::Array(list) = list {
                    list.push(inner);
                }
            }
        }
    }
    out
}

fn written<'s>(expression: &Expression, source: &'s str) -> &'s str {
    expression
        .span()
        .and_then(|span| source.get(span))
        .unwrap_or_default()
        .trim()
}

fn value(expression: &Expression, source: &str) -> Value {
    match expression {
        Expression::Null(_) => Value::Null,
        Expression::Bool(b) => Value::Bool(*b.value()),
        Expression::Number(_) => Value::from(0),
        Expression::UnaryOp(op) if matches!(op.expr, Expression::Number(_)) => Value::from(0),
        Expression::Array(array) => Value::Array(array.iter().map(|e| value(e, source)).collect()),
        Expression::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, held)| {
                    let key = match key {
                        ObjectKey::Ident(name) => name.as_str().to_string(),
                        ObjectKey::Expression(e) => match value(e, source) {
                            Value::String(text) => text,
                            other => other.to_string(),
                        },
                    };
                    (key, value(held.expr(), source))
                })
                .collect(),
        ),
        Expression::String(_) | Expression::StringTemplate(_) => {
            Value::String(tidy(written(expression, source)))
        }
        // A heredoc is kept as written, quoted as `python-hcl2` quotes it.
        Expression::HeredocTemplate(_) => {
            Value::String(format!("\"{}\"", written(expression, source)))
        }
        other => Value::String(format!("${{{}}}", tidy(written(other, source)))),
    }
}

/// An expression as `python-hcl2` writes it back, as far as names in it are read: comments gone,
/// and no space around the dots and brackets of a name. Text in quotes is left as it is, but for
/// the expressions in it.
fn tidy(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::new();
    code(&chars, &mut 0, &mut out, false);
    out
}

fn text_of(chars: &[char], at: &mut usize, out: &mut String, depth: usize) {
    // At the opening quote.
    out.push('"');
    *at += 1;
    while let Some(&c) = chars.get(*at) {
        let next = chars.get(*at + 1).copied();
        match (c, next) {
            ('\\', Some(next)) => {
                out.extend([c, next]);
                *at += 2;
            }
            ('$', Some('$')) => {
                out.push_str("$$");
                *at += 2;
            }
            ('$', Some('{')) if depth < 50 => {
                out.push_str("${");
                *at += 2;
                code(chars, at, out, true);
                out.push('}');
            }
            ('"', _) => {
                out.push('"');
                *at += 1;
                return;
            }
            _ => {
                out.push(c);
                *at += 1;
            }
        }
    }
}

/// Code up to the `}` that closes an expression in text, or to the end.
fn code(chars: &[char], at: &mut usize, out: &mut String, in_text: bool) {
    let (mut braces, mut space) = (0usize, false);
    let start = out.len();
    while let Some(&c) = chars.get(*at) {
        let next = chars.get(*at + 1).copied();
        if c.is_whitespace() {
            space = true;
            *at += 1;
        } else if c == '#' || c == '/' && next == Some('/') {
            while chars.get(*at).is_some_and(|c| *c != '\n') {
                *at += 1;
            }
        } else if c == '/' && next == Some('*') {
            *at += 2;
            while *at < chars.len() && !(chars[*at] == '*' && chars.get(*at + 1) == Some(&'/')) {
                *at += 1;
            }
            *at += 2;
            space = true;
        } else if c == '}' && braces == 0 && in_text {
            *at += 1;
            return;
        } else {
            let tight = |c: char| ".[]()".contains(c);
            let before = out.chars().next_back();
            if space
                && out.len() > start
                && !(matches!(c, '.' | '[' | ']' | ')')
                    || before.is_some_and(|b| tight(b) && b != ']' && b != ')'))
            {
                out.push(' ');
            }
            space = false;
            match c {
                '"' => {
                    text_of(chars, at, out, braces);
                    continue;
                }
                '{' => braces += 1,
                '}' => braces = braces.saturating_sub(1),
                _ => {}
            }
            out.push(c);
            *at += 1;
        }
    }
}
