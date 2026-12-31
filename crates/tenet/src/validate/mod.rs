//! `calm validate`, for an architecture, with or without a pattern.

mod choices;
mod controls;
mod details;
pub mod documents;
mod formats;
mod interfaces;
mod model;
mod paths;
mod pattern;
mod refs;
mod rules;
pub mod schema;
mod walk;

use documents::{CORE, Documents};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
}

impl Severity {
    fn name(self) -> &'static str {
        match self {
            Severity::Error => "error",
            Severity::Warning => "warning",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Output {
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
    pub path: String,
    /// "architecture" or "pattern": which document `path` points into.
    pub source: &'static str,
}

impl Output {
    pub fn error(
        code: &'static str,
        message: impl Into<String>,
        path: impl Into<String>,
    ) -> Output {
        let path = path.into();
        Output {
            code,
            severity: Severity::Error,
            message: message.into(),
            path,
            source: "architecture",
        }
    }

    fn json(&self) -> Value {
        json!({"code": self.code, "severity": self.severity.name(), "message": self.message,
            "path": self.path, "source": self.source})
    }
}

#[derive(Debug, Default)]
pub struct Report {
    pub json_schema: Vec<Output>,
    pub rules: Vec<Output>,
}

impl Report {
    pub fn outputs(&self) -> impl Iterator<Item = &Output> {
        self.json_schema.iter().chain(&self.rules)
    }

    pub fn has_errors(&self) -> bool {
        self.outputs().any(|o| o.severity == Severity::Error)
    }

    pub fn has_warnings(&self) -> bool {
        self.outputs().any(|o| o.severity == Severity::Warning)
    }

    pub fn json(&self) -> Value {
        json!({
            "jsonSchemaValidationOutputs": self.json_schema.iter().map(Output::json).collect::<Vec<_>>(),
            "spectralSchemaValidationOutputs": self.rules.iter().map(Output::json).collect::<Vec<_>>(),
            "hasErrors": self.has_errors(),
            "hasWarnings": self.has_warnings(),
        })
    }
}

/// The pattern an architecture names in its `$schema`, used when none is given.
pub fn own_pattern(arch: &Value, folder: &Path, docs: &Documents) -> Result<Option<Value>, String> {
    if !model::truthy(&arch["$schema"]) {
        return Ok(None);
    }
    let reference = arch["$schema"]
        .as_str()
        .ok_or("schemaRef.startsWith is not a function")?;
    let local = !reference.contains("://") && !Path::new(reference).is_absolute();
    let reference = if local {
        folder.join(reference).to_string_lossy().into_owned()
    } else {
        reference.into()
    };
    Ok(Some((*docs.load(&reference)?).clone()))
}

/// Every check CALM makes of an architecture.
/// `Err` is a document CALM stops on, without a report.
pub fn validate(arch: &Value, pattern: Option<&Value>, docs: &Documents) -> Result<Report, String> {
    let mut report = every_check(arch, pattern, docs, &mut details::Links::default())?;
    paths::rewrite(&mut report, arch, pattern);
    Ok(report)
}

/// The checks of one architecture, with paths still by position.
fn every_check(
    arch: &Value,
    pattern: Option<&Value>,
    docs: &Documents,
    links: &mut details::Links,
) -> Result<Report, String> {
    let mut report = Report::default();
    if let Some(pattern) = pattern {
        pattern::rules(pattern, &mut report.rules);
    }
    let (resolved, unresolved) = refs::resolve(arch, docs);
    report.rules.extend(unresolved);
    rules::architecture(&resolved, &mut report.rules);
    match pattern {
        Some(pattern) => {
            let narrowed = choices::narrowed(arch, pattern)?;
            match schema::errors(&narrowed, arch, docs) {
                Ok(found) => report
                    .json_schema
                    .extend(found.into_iter().map(from_schema)),
                Err(message) => {
                    let mut output = Output::error("json-schema", message, "/");
                    output.source = "pattern";
                    report.json_schema.push(output);
                    return Ok(report);
                }
            }
            for (at, id) in choices::without_one_answer(arch, pattern) {
                let path = format!("/relationships/{at}/relationship-type/options");
                if !report.json_schema.iter().any(|o| o.path == path) {
                    let message =
                        format!("The decision [{id}] is a oneOf and needs exactly one answer.");
                    report
                        .json_schema
                        .push(Output::error("json-schema", message, path));
                }
            }
        }
        None => match docs
            .load(CORE)
            .and_then(|core| schema::errors(&core, arch, docs))
        {
            Ok(found) => report
                .json_schema
                .extend(found.into_iter().map(from_schema)),
            Err(message) => report
                .json_schema
                .push(Output::error("json-schema", message, "/")),
        },
    }
    if model::parses(arch) {
        controls::check(arch, pattern, docs, &mut report)?;
        interfaces::check(arch, docs, &mut report);
        details::check(arch, docs, links, &mut report)?;
    }
    Ok(report)
}

fn from_schema(error: schema::Error) -> Output {
    let path = if error.path.is_empty() {
        "/".to_string()
    } else {
        error.path
    };
    let message = match error.expected {
        Some(expected) => format!("{} ({expected})", error.message),
        None => error.message,
    };
    Output::error("json-schema", message, path)
}
