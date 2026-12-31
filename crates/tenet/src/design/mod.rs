//! Reading a design file into CALM, as `tenet/src/yaml-to-calm.mjs` and the files it uses do.

pub mod blocks;
pub mod context;
mod controls;
mod convert;
pub mod fetch;
pub mod flows;
pub mod js;
pub mod library;
pub mod load;
mod source;
pub mod standards;
pub mod yaml;
pub mod zones;

pub use convert::{Converted, Meta, convert};
pub use source::Source;

use serde_json::{Map, Value, json};

/// A design that cannot be read, and the line that says why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesignError {
    pub message: String,
    pub line: Option<usize>,
}

impl DesignError {
    pub fn new(message: impl Into<String>, line: Option<usize>) -> Self {
        DesignError {
            message: message.into(),
            line,
        }
    }
}

/// Something worth saying about a design that can still be read.
#[derive(Debug, Clone, PartialEq)]
pub struct Finding {
    pub severity: &'static str,
    pub source: &'static str,
    pub element: Value,
    pub control: Value,
    pub message: String,
    pub line: Option<usize>,
}

impl Finding {
    pub fn warning(source: &'static str, element: Value, message: String) -> Self {
        Finding {
            severity: "warning",
            source,
            element,
            control: Value::Null,
            message,
            line: None,
        }
    }

    pub fn json(&self) -> Value {
        json!({"severity": self.severity, "source": self.source, "element": self.element,
            "control": self.control, "message": self.message, "file": null, "line": self.line})
    }
}

/// `value !== null && typeof value === 'object' && !Array.isArray(value)`.
pub(crate) fn map(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

/// Whether JavaScript takes the value as true.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}

/// `[value ?? []].flat()`: a list as it is, nothing for nothing, anything else alone.
pub(crate) fn listed(value: Option<&Value>) -> Vec<&Value> {
    match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.iter().collect(),
        Some(other) => vec![other],
    }
}

/// A map built from pairs, in the order given.
pub(crate) fn object<const N: usize>(pairs: [(&str, Value); N]) -> Map<String, Value> {
    pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// `a -> b`, as its two ends.
pub(crate) fn arrow(pair: &str) -> Option<(&str, &str)> {
    if pair.trim().contains(['\n', '\r']) {
        return None;
    }
    pair.match_indices("->").find_map(|(at, _)| {
        let (source, destination) = (pair[..at].trim(), pair[at + 2..].trim());
        (!source.is_empty() && !destination.is_empty()).then_some((source, destination))
    })
}

/// A path as Node's `resolve` gives it: from `base`, with `.` and `..` worked out by name.
pub(crate) fn resolve(
    base: &std::path::Path,
    path: impl AsRef<std::path::Path>,
) -> std::path::PathBuf {
    use std::path::Component;
    let joined = base.join(path);
    let joined = std::path::absolute(&joined).unwrap_or(joined);
    let mut out = std::path::PathBuf::new();
    for part in joined.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Whether a path that exists is in a folder once links are followed.
pub(crate) fn within(folder: &std::path::Path, path: &std::path::Path) -> bool {
    match (folder.canonicalize(), path.canonicalize()) {
        (Ok(folder), Ok(path)) => path.starts_with(folder),
        _ => false,
    }
}
