//! The documents a validation may read: CALM's and JSON Schema's own, which are built in, the
//! files a URL map names, and local files. Nothing is ever fetched from the network.

use super::model::truthy;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;

const BUILT_IN: &[&str] = &[
    include_str!("../../calm-schemas/1.0/calm.json"),
    include_str!("../../calm-schemas/1.0/control-requirement.json"),
    include_str!("../../calm-schemas/1.0/control.json"),
    include_str!("../../calm-schemas/1.0/core.json"),
    include_str!("../../calm-schemas/1.0/evidence.json"),
    include_str!("../../calm-schemas/1.0/flow.json"),
    include_str!("../../calm-schemas/1.0/interface.json"),
    include_str!("../../calm-schemas/1.0/units.json"),
    include_str!("../../calm-schemas/1.1/calm.json"),
    include_str!("../../calm-schemas/1.1/control-requirement.json"),
    include_str!("../../calm-schemas/1.1/control.json"),
    include_str!("../../calm-schemas/1.1/core.json"),
    include_str!("../../calm-schemas/1.1/evidence.json"),
    include_str!("../../calm-schemas/1.1/flow.json"),
    include_str!("../../calm-schemas/1.1/interface.json"),
    include_str!("../../calm-schemas/1.1/units.json"),
    include_str!("../../calm-schemas/1.2/calm-timeline.json"),
    include_str!("../../calm-schemas/1.2/calm.json"),
    include_str!("../../calm-schemas/1.2/control-requirement.json"),
    include_str!("../../calm-schemas/1.2/control.json"),
    include_str!("../../calm-schemas/1.2/core.json"),
    include_str!("../../calm-schemas/1.2/decorators.json"),
    include_str!("../../calm-schemas/1.2/evidence.json"),
    include_str!("../../calm-schemas/1.2/flow.json"),
    include_str!("../../calm-schemas/1.2/interface.json"),
    include_str!("../../calm-schemas/1.2/timeline.json"),
    include_str!("../../calm-schemas/1.2/units.json"),
    include_str!("../../calm-schemas/1.3/calm-timeline.json"),
    include_str!("../../calm-schemas/1.3/calm.json"),
    include_str!("../../calm-schemas/1.3/control-requirement.json"),
    include_str!("../../calm-schemas/1.3/control.json"),
    include_str!("../../calm-schemas/1.3/core.json"),
    include_str!("../../calm-schemas/1.3/decorators.json"),
    include_str!("../../calm-schemas/1.3/evidence.json"),
    include_str!("../../calm-schemas/1.3/flow.json"),
    include_str!("../../calm-schemas/1.3/interface.json"),
    include_str!("../../calm-schemas/1.3/timeline.json"),
    include_str!("../../calm-schemas/1.3/units.json"),
    include_str!("../../calm-schemas/1.4/calm-timeline.json"),
    include_str!("../../calm-schemas/1.4/calm.json"),
    include_str!("../../calm-schemas/1.4/control-requirement.json"),
    include_str!("../../calm-schemas/1.4/control.json"),
    include_str!("../../calm-schemas/1.4/core.json"),
    include_str!("../../calm-schemas/1.4/decorators.json"),
    include_str!("../../calm-schemas/1.4/evidence.json"),
    include_str!("../../calm-schemas/1.4/flow.json"),
    include_str!("../../calm-schemas/1.4/interface.json"),
    include_str!("../../calm-schemas/1.4/timeline.json"),
    include_str!("../../calm-schemas/1.4/units.json"),
    include_str!("../../calm-schemas/json-schema/applicator.json"),
    include_str!("../../calm-schemas/json-schema/content.json"),
    include_str!("../../calm-schemas/json-schema/core.json"),
    include_str!("../../calm-schemas/json-schema/format-annotation.json"),
    include_str!("../../calm-schemas/json-schema/meta-data.json"),
    include_str!("../../calm-schemas/json-schema/schema.json"),
    include_str!("../../calm-schemas/json-schema/unevaluated.json"),
    include_str!("../../calm-schemas/json-schema/validation.json"),
];

/// What an architecture that names no version is held to: the newest CALM bundles.
pub const CORE: &str = "https://calm.finos.org/release/1.4/meta/core.json";

/// The Git repository holding a file, or without one the folder the file is in.
pub fn project_of(file: &Path) -> Option<PathBuf> {
    let folder = file.canonicalize().ok()?.parent()?.to_path_buf();
    let repository = folder.ancestors().find(|f| f.join(".git").exists());
    Some(repository.unwrap_or(&folder).to_path_buf())
}

/// Whether a reference was turned away, which is never passed over as a missing file may be.
pub fn refused(error: &str) -> bool {
    error.starts_with("A reference cannot be a network path") || error.contains(OUTSIDE)
}

const OUTSIDE: &str = "is outside the project folder";

pub struct Documents {
    /// Where a relative file reference is looked for first.
    base: PathBuf,
    /// The folders a document may link into.
    projects: Vec<PathBuf>,
    mapped: HashMap<String, PathBuf>,
    loaded: RefCell<HashMap<String, Rc<Value>>>,
}

fn read(path: &Path) -> Result<Value, String> {
    // A device or a pipe may never end.
    if let Ok(found) = std::fs::metadata(path)
        && !found.is_file()
    {
        return Err(if found.is_dir() {
            "EISDIR: illegal operation on a directory, read".into()
        } else {
            format!("{} is not a regular file", path.display())
        });
    }
    let text = std::fs::read_to_string(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            let full = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
            format!(
                "ENOENT: no such file or directory, open '{}'",
                full.display()
            )
        }
        _ => format!("Failed to load {}: {e}", path.display()),
    })?;
    crate::py::json(&text).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))
}

/** A reference such as //host/share or \\host\share, which would reach another machine. */
fn is_network_path(reference: &str) -> bool {
    reference.starts_with("//") || reference.starts_with("\\\\")
}

fn has_scheme(reference: &str) -> bool {
    reference.split_once(':').is_some_and(|(scheme, _)| {
        scheme.len() > 1
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    })
}

impl Documents {
    /// `url_map` is a file of URL to path, each path relative to that file's folder.
    pub fn new(
        url_map: Option<&Path>,
        base: &Path,
        projects: Vec<PathBuf>,
    ) -> Result<Self, String> {
        let mut loaded = HashMap::new();
        for text in BUILT_IN {
            let value: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
            if let Some(id) = value["$id"].as_str() {
                loaded.insert(id.to_string(), Rc::new(value));
            }
        }
        let mut mapped = HashMap::new();
        if let Some(file) = url_map {
            let folder = file.parent().unwrap_or(Path::new("."));
            let entries = read(file)?;
            for (url, path) in entries
                .as_object()
                .ok_or("the URL map is not a JSON object")?
            {
                let path = folder.join(path.as_str().ok_or("the URL map is not of URLs to paths")?);
                // A file that cannot be read is left out: whatever needs it then fails.
                if let Ok(value) = read(&path) {
                    let value = Rc::new(value);
                    if let Some(id) = value["$id"].as_str() {
                        loaded.insert(id.to_string(), value.clone());
                    }
                    loaded.insert(url.clone(), value);
                }
                mapped.insert(url.clone(), path);
            }
        }
        Ok(Documents {
            base: base.to_path_buf(),
            projects,
            mapped,
            loaded: RefCell::new(loaded),
        })
    }

    /// Maps one more URL, as a line of a URL map file does.
    pub fn map(&mut self, url: &str, path: &Path, found: Result<Value, String>) {
        // A document that cannot be read is left out: whatever needs it then fails.
        if let Ok(value) = found {
            let value = Rc::new(value);
            let loaded = self.loaded.get_mut();
            if let Some(id) = value["$id"].as_str() {
                loaded.insert(id.to_string(), value.clone());
            }
            loaded.insert(url.to_string(), value);
        }
        self.mapped.insert(url.to_string(), path.to_path_buf());
    }

    /// A schema that a document names. CALM takes a local file only if it has an `$id`, and
    /// takes none of JSON Schema's own.
    pub fn load_schema(&self, reference: &str) -> Result<Rc<Value>, String> {
        let standard = ["http://json-schema.org", "https://json-schema.org"];
        if standard.iter().any(|s| reference.starts_with(s)) {
            return Err(format!(
                "Attempted to load standard JSON Schema with ID {reference}. This is not supported."
            ));
        }
        let found = self.load(reference)?;
        let local = !has_scheme(reference) && !self.mapped.contains_key(reference);
        if local && !found.get("$id").is_some_and(truthy) {
            return Err(format!("Not a valid absolute URL: {reference}"));
        }
        Ok(found)
    }

    /// The document at a URL or a local path.
    pub fn load(&self, reference: &str) -> Result<Rc<Value>, String> {
        if let Some(found) = self.loaded.borrow().get(reference) {
            return Ok(found.clone());
        }
        if is_network_path(reference) {
            return Err(format!("A reference cannot be a network path: {reference}"));
        }
        let value = if let Some(path) = self.mapped.get(reference) {
            read(path)?
        } else if has_scheme(reference) {
            return Err(format!(
                "Failed to load document from URL: {reference} (tenet loads no URL; name a file for it in a URL map)"
            ));
        } else {
            let based = self.base.join(reference);
            let path = if based.exists() {
                &based
            } else {
                Path::new(reference)
            };
            self.within(path, reference)?;
            read(path)?
        };
        let value = Rc::new(value);
        self.loaded
            .borrow_mut()
            .insert(reference.to_string(), value.clone());
        Ok(value)
    }

    /// Refuses a file of no project, following symbolic links to where it really is.
    fn within(&self, path: &Path, reference: &str) -> Result<(), String> {
        // One that is not there is left to the reading to report.
        let Ok(real) = path.canonicalize() else {
            return Ok(());
        };
        if self.projects.iter().any(|p| real.starts_with(p)) {
            Ok(())
        } else {
            Err(format!("{reference} {OUTSIDE}"))
        }
    }

    /// Makes the schemas inside a document that carry their own `$id` loadable by it.
    pub fn register(&self, document: &Value) {
        match document {
            Value::Object(map) => {
                if let Some(id) = map.get("$id").and_then(Value::as_str)
                    && has_scheme(id)
                {
                    self.loaded
                        .borrow_mut()
                        .entry(id.to_string())
                        .or_insert_with(|| Rc::new(document.clone()));
                }
                map.values().for_each(|v| self.register(v));
            }
            Value::Array(list) => list.iter().for_each(|v| self.register(v)),
            _ => {}
        }
    }
}
