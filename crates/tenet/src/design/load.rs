//! A design file with everything it names: its standards, its blocks and the library that
//! follows from them. `libraryFor` of `pipeline.mjs`.
//!
//! `tenet design` prints the result as JSON. It is not in the usage text: it is there for the
//! comparison with the old program, until `render` takes its place.

use super::blocks::Blocks;
use super::fetch::{self, Wanted};
use super::library::Library;
use super::standards::{self, Standards};
use super::{Converted, DesignError, Finding, convert, js, resolve};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Default)]
pub struct Options {
    pub library: Vec<PathBuf>,
    pub update: bool,
    pub locked: bool,
    pub offline: bool,
}

#[derive(Debug)]
pub enum Failed {
    /// The design cannot be read.
    Design(DesignError),
    /// Something it needs cannot be had.
    Other(String),
}

impl Failed {
    pub fn parts(self) -> (String, Option<usize>) {
        match self {
            Failed::Design(error) => (error.message, error.line),
            Failed::Other(message) => (message, None),
        }
    }
}

impl From<DesignError> for Failed {
    fn from(error: DesignError) -> Self {
        Failed::Design(error)
    }
}

impl From<String> for Failed {
    fn from(message: String) -> Self {
        Failed::Other(message)
    }
}

pub struct Loaded {
    pub library: Library,
    pub(crate) standards: Option<(Standards, Vec<String>)>,
    pub warnings: Vec<String>,
}

/// The control library to use, with the design's blocks, and, when it names standards, what
/// they require.
pub fn library_for(file: &Path, text: &str, options: &Options) -> Result<Loaded, Failed> {
    let wanted = standards::read_standards(text)?;
    // An extra library wins over earlier ones, so it could quietly replace a control of the
    // standards.
    if wanted.is_some() && !options.library.is_empty() {
        let message = "--library cannot be used with a design that names standards";
        return Err(Failed::Other(message.into()));
    }
    let project = resolve(Path::new("."), file);
    let project = project
        .parent()
        .map_or_else(PathBuf::new, Path::to_path_buf);
    let asked = fetch::Options {
        project_dir: project,
        update: options.update,
        locked: options.locked,
        offline: options.offline,
        ..fetch::Options::default()
    };
    let mut warnings = Vec::new();
    let (mut library, standards) = match wanted {
        Some(named) => {
            let wanted = Wanted {
                source: named.source,
                version: named.version,
            };
            let found = fetch::resolve(&wanted, &asked)?;
            let standards = standards::load(&found.dir, found.commit.is_some())?;
            let library = super::library::load(std::slice::from_ref(&standards.library))?;
            warnings.extend(found.warning);
            (library, Some((standards, named.sets)))
        }
        None => {
            let mut library = Library::built_in();
            for folder in &options.library {
                library.extend(folder)?;
            }
            (library, None)
        }
    };
    if let Some((source, version)) = standards::read_blocks(text)? {
        // On Windows "/x" has a root and no drive, and is no path from the design either.
        if Path::new(&source).has_root() || Path::new(&source).is_absolute() {
            let message = "a blocks folder is written as a path from the design, starting with \"./\" or \"../\"";
            return Err(Failed::Other(message.into()));
        }
        let wanted = Wanted {
            source: source.clone(),
            version: version.clone(),
        };
        let asked = fetch::Options {
            what: "blocks",
            // A bare repository has a HEAD of its own: it is fetched, not read as a folder.
            holds: |path| path.exists() && !path.join("HEAD").exists(),
            ..asked
        };
        let found = fetch::resolve(&wanted, &asked)?;
        if found.commit.is_none() && version.is_some() {
            return Err(Failed::Other(format!(
                "blocks in the folder {source} are read as they are, so it takes no version"
            )));
        }
        warnings.extend(found.warning);
        library.blocks = Some(Blocks {
            dir: found.dir,
            source,
        });
    }
    Ok(Loaded {
        library,
        standards,
        warnings,
    })
}

/// What a design gives, with what its standards require.
fn report(converted: Converted, loaded: &Loaded) -> Result<Value, Failed> {
    let Converted {
        arch,
        meta,
        mut findings,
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
    controls.extend(loaded.library.ids().into_iter().map(Value::from));
    let lines: Vec<Vec<usize>> = elements
        .iter()
        .map(|e| controls.iter().map(|c| places.at(e, c)).collect())
        .collect();
    for message in &loaded.warnings {
        let mut finding = Finding::warning("standards", Value::Null, message.clone());
        finding.severity = "info";
        findings.push(finding);
    }
    let mut patterns = None;
    if let Some((standards, sets)) = &loaded.standards {
        findings.extend(standards::evaluate(&arch, standards, sets)?);
        patterns = Some(standards::patterns_for(standards, sets)?);
    }
    let findings: Vec<Value> = findings.iter().map(Finding::json).collect();
    let mut report = json!({"arch": arch,
        "meta": {"blocks": meta.blocks, "pattern": meta.pattern, "waivers": meta.waivers,
            "accepted": meta.accepted},
        "findings": findings,
        "where": lines});
    if let Some(patterns) = patterns {
        report["patterns"] = json!(patterns);
    }
    Ok(report)
}

/// Everything tenet reads from one design file.
pub fn design(file: &Path, options: &Options) -> Result<Value, Failed> {
    let bytes =
        std::fs::read(file).map_err(|e| Failed::Other(format!("{}: {e}", file.display())))?;
    let text = String::from_utf8_lossy(&bytes);
    let loaded = library_for(file, &text, options)?;
    let converted = convert(&text, &loaded.library)?;
    report(converted, &loaded)
}

/// The line of JSON for one design, and whether it could be read.
pub fn line(file: &Path, options: &Options) -> (String, bool) {
    match design(file, options) {
        Ok(report) => (js::stringify(&report), true),
        Err(Failed::Design(error)) => {
            let report = json!({"error": error.message, "line": error.line});
            (js::stringify(&report), false)
        }
        Err(Failed::Other(message)) => (js::stringify(&json!({"failed": message})), false),
    }
}
