//! `tenet design`: what tenet reads from a design, as JSON. It is not in the usage text: it is
//! there for the comparison with the old program, until `render` takes its place.

use super::library::Library;
use super::{Converted, DesignError, convert, js};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Default)]
pub struct Options {
    pub library: Vec<PathBuf>,
}

/// What a design gives, ready to print.
fn report(converted: &Converted, library: &Library) -> Value {
    let Converted {
        arch,
        meta,
        findings,
        places,
    } = converted;
    let listed = |name: &str| super::listed(arch.get(name));
    let id = |v: &Value| v.get("unique-id").cloned().unwrap_or_default();
    let mut elements = vec![Value::Null];
    for name in ["nodes", "relationships"] {
        elements.extend(listed(name).into_iter().map(id));
    }
    if arch.get("flows").is_some_and(Value::is_array) {
        elements.extend(listed("flows").into_iter().map(id));
    }
    let mut controls = vec![Value::Null];
    controls.extend(library.ids().into_iter().map(Value::from));
    let lines: Vec<Vec<usize>> = elements
        .iter()
        .map(|e| controls.iter().map(|c| places.at(e, c)).collect())
        .collect();
    let findings: Vec<Value> = findings.iter().map(super::Finding::json).collect();
    json!({"arch": arch,
        "meta": {"blocks": meta.blocks, "pattern": meta.pattern, "waivers": meta.waivers,
            "accepted": meta.accepted},
        "findings": findings,
        "where": lines})
}

enum Failed {
    Design(DesignError),
    Other(String),
}

fn one(file: &Path, options: &Options) -> Result<Value, Failed> {
    let bytes =
        std::fs::read(file).map_err(|e| Failed::Other(format!("{}: {e}", file.display())))?;
    let text = String::from_utf8_lossy(&bytes);
    let mut library = Library::built_in();
    for folder in &options.library {
        library.extend(folder).map_err(Failed::Other)?;
    }
    let converted = convert(&text, &library).map_err(Failed::Design)?;
    Ok(report(&converted, &library))
}

/// The line of JSON for one design, and whether it could be read.
pub fn design(file: &Path, options: &Options) -> (String, bool) {
    match one(file, options) {
        Ok(report) => (js::stringify(&report), true),
        Err(Failed::Design(error)) => {
            let report = json!({"error": error.message, "line": error.line});
            (js::stringify(&report), false)
        }
        Err(Failed::Other(message)) => (js::stringify(&json!({"failed": message})), false),
    }
}
