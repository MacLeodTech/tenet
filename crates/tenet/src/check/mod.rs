//! One run of the checks on a design: `run` of `pipeline.mjs` and `checkDesign` of `check.mjs`. Repository checks,
//! accepted findings and pipeline rules come with `check` itself.

pub mod waivers;

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use fancy_regex::Regex;
use indexmap::IndexMap;
use serde_json::{Value, json};

use crate::design::library::{RULE_EXTRA, RULE_WIDTH, Schema};
use crate::design::load::{self, Failed, Options};
use crate::design::{Finding, convert, js, resolve, standards, truthy, zones};
use crate::draw::{Picture, picture};
use crate::enforce;
use crate::py;
use crate::validate::{self, Output, Severity, documents, documents::Documents};
use crate::write;

#[derive(Debug)]
pub struct Outcome {
    pub arch: Value,
    pub svg: String,
    pub findings: Vec<Value>,
    /// Whether every check ran.
    pub ran: bool,
}

fn finding(severity: &str, source: &str, element: Value, control: Value, message: String) -> Value {
    json!({"severity": severity, "source": source, "element": element, "control": control, "message": message,
        "file": null, "line": null})
}

/// What is reported for a check that stopped.
fn failure(source: &str, why: &str) -> Value {
    let lines: Vec<&str> = why.trim().split('\n').collect();
    let last: String = lines[lines.len().saturating_sub(3)..]
        .join(" ")
        .chars()
        .take(500)
        .collect();
    let message = format!("{source} did not run: {last}");
    finding("error", source, Value::Null, Value::Null, message)
}

/// Turn a CALM path such as `/nodes/api/controls/audit/requirements/0/config/x` into element and control.
fn locate(arch: &Value, path: &str) -> (Value, Value) {
    let parts: Vec<&str> = path.split('/').skip(1).collect();
    let control_at = |holder: &Value, domain: Option<&&str>, index: Option<&&str>| {
        let found = domain
            .zip(index.and_then(|i| i.parse::<usize>().ok()))
            .and_then(|(domain, index)| {
                holder
                    .get("controls")?
                    .get(domain)?
                    .get("requirements")?
                    .get(index)
            });
        let id = found.and_then(|r| r.get("config")?.get("control-id"));
        id.cloned().unwrap_or_default()
    };
    // Controls of the design as a whole: /controls/<domain>/requirements/<n>/...
    if parts.first() == Some(&"controls") {
        return (Value::Null, control_at(arch, parts.get(1), parts.get(3)));
    }
    let elements = parts.first().and_then(|list| arch.get(list)?.as_array());
    let (Some(elements), Some(&key)) = (elements, parts.get(1)) else {
        return (Value::Null, Value::Null);
    };
    let element = elements
        .iter()
        .find(|e| e.get("unique-id").and_then(Value::as_str) == Some(key))
        .or_else(|| key.parse::<usize>().ok().and_then(|i| elements.get(i)));
    let Some(element) = element else {
        return (Value::Null, Value::Null);
    };
    let control = match parts.get(2) {
        Some(&"controls") => control_at(element, parts.get(3), parts.get(5)),
        _ => Value::Null,
    };
    (
        element.get("unique-id").cloned().unwrap_or_default(),
        control,
    )
}

/// For a control setting the field name is enough: element and control are reported beside it.
fn describe(output: &Output) -> String {
    let (message, path) = (&output.message, &output.path);
    if path.is_empty() {
        return message.clone();
    }
    match path
        .split("/config/")
        .nth(1)
        .filter(|field| !field.is_empty())
    {
        Some(field) => format!("{field}: {message}"),
        None => format!("{message} ({path})"),
    }
}

/// A URL that was not loaded is no fault of the design, but what it holds was not checked.
fn not_loaded(mut found: Value) -> Value {
    static NOT_LOADED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"Failed to load document from URL: |Direct URL loading is restricted[\s\S]*?Host ",
        )
        .expect("a fixed pattern")
    });
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"https?://[^'\s]+|Host '[^']+'").expect("a fixed pattern"));
    let message = found["message"].as_str().unwrap_or_default();
    if NOT_LOADED.is_match(message).unwrap_or(false) {
        let url = URL
            .find(message)
            .ok()
            .flatten()
            .map_or("a URL", |m| m.as_str());
        let message = format!(
            "not checked here, because the editor loads no URLs ({url}); `tenet check` does"
        );
        found["severity"] = "warning".into();
        found["message"] = message.into();
    }
    found
}

fn folder(file: &Path) -> PathBuf {
    match file.parent() {
        Some(folder) if !folder.as_os_str().is_empty() => folder.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

/// The schemas a document may name by URL: CALM's own, and the library's.
fn documents_for(
    file: &Path,
    pattern: Option<&Path>,
    url_map: &[(String, Schema)],
) -> Result<Documents, String> {
    let base = folder(pattern.unwrap_or(file));
    let projects = [Some(file), pattern];
    let projects = projects
        .into_iter()
        .flatten()
        .filter_map(documents::project_of)
        .collect();
    let mut docs = Documents::new(None, &base, projects)?;
    for (url, schema) in url_map {
        match schema {
            Schema::BuiltIn(text) => docs.map(
                url,
                Path::new(url),
                py::json(text).map_err(|e| e.to_string()),
            ),
            Schema::File(path) => {
                let found = std::fs::read_to_string(path)
                    .map_err(|e| e.to_string())
                    .and_then(|text| py::json(&text).map_err(|e| e.to_string()));
                docs.map(url, path, found);
            }
        }
    }
    Ok(docs)
}

fn validated(
    arch: &Value,
    file: &Path,
    pattern: Option<&Path>,
    url_map: &[(String, Schema)],
) -> Result<Vec<Value>, String> {
    let docs = documents_for(file, pattern, url_map)?;
    let pattern = match pattern {
        Some(path) => Some((*docs.load(&path.to_string_lossy())?).clone()),
        None => validate::own_pattern(arch, &folder(file), &docs)?,
    };
    let report = validate::validate(arch, pattern.as_ref(), &docs)?;
    Ok(report
        .outputs()
        .map(|o| {
            let severity = if o.severity == Severity::Error {
                "error"
            } else {
                "warning"
            };
            let (element, control) = locate(arch, &o.path);
            finding(severity, "validate", element, control, describe(o))
        })
        .collect())
}

/// Checks that need only the design: CALM schema, control configs, pattern and required network paths.
fn check_design(
    arch: &Value,
    file: &Path,
    pattern: Option<&Path>,
    url_map: &[(String, Schema)],
    offline: bool,
) -> (Vec<Value>, bool) {
    let (mut findings, mut ran) = (Vec::new(), true);
    match validated(arch, file, pattern, url_map) {
        Ok(found) if offline => findings.extend(found.into_iter().map(not_loaded)),
        Ok(found) => findings.extend(found),
        Err(why) => {
            findings.push(failure("validate", &why));
            ran = false;
        }
    }
    let options = enforce::Options {
        repo: ".".into(),
        model_only: true,
        ..enforce::Options::default()
    };
    match enforce::run(arch, &options) {
        Ok(report) => findings.extend(
            report
                .violations
                .into_iter()
                .chain(report.unverified)
                .map(|f| f.json),
        ),
        Err(why) => {
            findings.push(failure("enforce", &why));
            ran = false;
        }
    }
    (findings, ran)
}

fn unique(findings: Vec<Value>) -> Vec<Value> {
    let mut kept = IndexMap::new();
    for f in findings {
        let parts = ["element", "control", "message", "file", "line"];
        let key = json!(parts.map(|part| &f[part])).to_string();
        kept.insert(key, f);
    }
    kept.into_values().collect()
}

/// What a design asks `render` for that this build does not write yet.
pub fn not_yet(arch: &Value) -> Vec<String> {
    let journeys = arch.get("flow-style").is_some()
        && arch
            .get("flows")
            .and_then(Value::as_array)
            .is_some_and(|f| !f.is_empty());
    let asked = [
        ("zone", zones::zones_of(arch).is_some()),
        ("context", arch.get("context").is_some_and(truthy)),
        ("flow", journeys),
    ];
    asked
        .into_iter()
        .filter(|(_, asked)| *asked)
        .map(|(kind, _)| {
            format!("tenet: this build does not yet write the {kind} pictures and lists")
        })
        .collect()
}

/// Today's date where the check runs, as YYYY-MM-DD.
pub fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// Convert, check and draw one design. Writes nothing but `tenet.lock`. `on_draft` receives the unchecked picture
/// before the checks start; what it refuses stops the run.
pub fn run(
    file: &Path,
    options: &Options,
    on_draft: &mut dyn FnMut(&Value, &str) -> Result<(), String>,
) -> Result<Outcome, Failed> {
    let bytes =
        std::fs::read(file).map_err(|e| Failed::Other(format!("{}: {e}", file.display())))?;
    let text = String::from_utf8_lossy(&bytes);
    let loaded = load::library_for(file, &text, options)?;
    let converted = convert(&text, &loaded.library)?;
    let (mut arch, meta) = (converted.arch, converted.meta);
    let mut findings: Vec<Value> = converted.findings.iter().map(Finding::json).collect();
    for message in &loaded.warnings {
        findings.push(finding(
            "info",
            "standards",
            Value::Null,
            Value::Null,
            message.clone(),
        ));
    }
    let mut patterns = Vec::new();
    if truthy(&meta.pattern) {
        patterns.push(resolve(&folder(file), Path::new(&js::text(&meta.pattern))));
    }
    if let Some((standards, sets)) = &loaded.standards {
        findings.extend(
            standards::evaluate(&arch, standards, sets)?
                .iter()
                .map(Finding::json),
        );
        patterns.extend(standards::patterns_for(standards, sets)?);
    }
    if arch.get("$id").is_none_or(Value::is_null) {
        let name = write::beside(file, ".architecture.json");
        let name = name.file_name().unwrap_or_default().to_string_lossy();
        arch["$id"] = format!("https://example.invalid/{name}").into();
    }
    let draw = |findings: &[Value], checked: bool| {
        let options = Picture {
            checked,
            passed: None,
            subtitle: None,
        };
        picture(&arch, findings, &options).map_err(|why| {
            let name = file.file_name().unwrap_or_default().to_string_lossy();
            Failed::Other(format!("cannot draw {name}: {why}"))
        })
    };
    on_draft(&arch, &draw(&findings, false)?)?;

    // The checks read the design as they would from its file.
    let read = py::json(&js::pretty(&arch)).map_err(|e| Failed::Other(e.to_string()))?;
    let (mut checks, mut ran) = (Vec::new(), true);
    let patterns: Vec<Option<&PathBuf>> = match patterns.is_empty() {
        true => vec![None],
        false => patterns.iter().map(Some).collect(),
    };
    for pattern in patterns {
        let pattern = pattern.map(PathBuf::as_path);
        let (found, done) = check_design(
            &read,
            file,
            pattern,
            &loaded.library.url_map,
            options.offline,
        );
        checks.extend(found);
        ran &= done;
    }

    // Nothing connects to a firewall: it stands on a border, so CALM's warning about that says nothing.
    let walls: Vec<String> = zones::zones_of(&arch)
        .map(|_| zones::firewalls(&arch).into_iter().collect())
        .unwrap_or_default();
    let mut found = unique(findings.into_iter().chain(checks).collect());
    found.retain(|f| {
        !(f["source"] == "validate"
            && f["element"]
                .as_str()
                .is_some_and(|id| walls.iter().any(|w| w == id))
            && f["message"]
                .as_str()
                .is_some_and(|m| m.contains("is not referenced by any relationships")))
    });
    // Without pipeline rules a waiver for one has nothing to cover, and is left for the run that has them. A waiver
    // of the rule width, or of a real rule, is judged by "tenet rules"; here only a broken one is worth saying.
    let kept: Vec<Value> = meta
        .waivers
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| {
            let control = w.get("control");
            let is = |id| control.and_then(Value::as_str) == Some(id);
            !is(RULE_WIDTH)
                && !(is(RULE_EXTRA) && waivers::problem(w).is_none())
                && !control.is_some_and(|c| js::text(c).starts_with("PIPE-"))
        })
        .cloned()
        .collect();
    // Said last, so that waivers and acceptances match what the checks themselves reported.
    let mut all = waivers::apply_waivers(found, &Value::Array(kept), &today());
    for f in &mut all {
        let block = f["element"]
            .as_str()
            .and_then(|id| meta.blocks.iter().rev().find(|(own, _)| own == id));
        if let Some((_, block)) = block {
            let message = format!("{} (from block {block})", js::text(&f["message"]));
            f["message"] = message.into();
        }
    }
    all.extend(waivers::accepted_problems(&meta.accepted));
    let svg = draw(&all, ran)?;
    Ok(Outcome {
        arch,
        svg,
        findings: all,
        ran,
    })
}
