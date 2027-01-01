//! A standards directory and what it requires: `standards.mjs`, and the keys of a design that
//! name other places, from `yaml-to-calm.mjs`.

use super::library::{self, RULE_EXTRA, RULE_WIDTH};
use super::source::{Source, key};
use super::{DesignError, Finding, js, listed, resolve, within, yaml};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const MANIFEST: &str = "standards.yaml";
const RELATIONSHIPS: [&str; 4] = ["connects", "interacts", "composed-of", "deployed-in"];
const LEVELS: [&str; 3] = ["error", "warn", "show"];
/// The kinds of pipeline step, from `pipelines/classify.mjs`.
const KINDS: [&str; 11] = [
    "build",
    "tests",
    "code-scan",
    "dependency-scan",
    "secret-scan",
    "container-scan",
    "infrastructure-scan",
    "sbom",
    "signing",
    "approval",
    "deploy",
];

pub struct Standards {
    pub library: PathBuf,
    sets: Vec<(String, Vec<Rule>)>,
}

enum Rule {
    Control {
        control: String,
        on: (String, String),
    },
    Pattern(PathBuf),
    Pipeline,
}

fn only_keys<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    value
        .as_object()
        .filter(|map| map.keys().all(|k| keys.contains(&k.as_str())))
}

fn fail<T>(message: impl std::fmt::Display) -> Result<T, String> {
    Err(format!("{MANIFEST}: {message}"))
}

/// Read a standards directory. Anything that would quietly require nothing is rejected.
/// `contained` keeps every path inside the directory, for a fetched repository.
pub fn load(dir: &Path, contained: bool) -> Result<Standards, String> {
    let file = dir.join(MANIFEST);
    let text = std::fs::read(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    let manifest = yaml::parse(&String::from_utf8_lossy(&text))
        .or_else(|e| {
            let line = e.line.map_or_else(String::new, |l| format!(" (line {l})"));
            fail(format!("{}{line}", e.message))
        })?
        .data;
    let local = |path: &Value, what: &str| -> Result<PathBuf, String> {
        let Some(path) = path.as_str() else {
            return fail(format!("{what} must be a path"));
        };
        let full = resolve(dir, path);
        if !full.exists() {
            return fail(format!("{what} {path} does not exist"));
        }
        if contained && !within(dir, &full) {
            return fail(format!("{what} {path} is outside the standards repository"));
        }
        Ok(full)
    };
    let Some(manifest) = only_keys(&manifest, &["library", "sets"]) else {
        return fail("it has two keys, \"library\" and \"sets\"");
    };
    let folder = local(manifest.get("library").unwrap_or(&Value::Null), "library")?;
    let library = library::load(std::slice::from_ref(&folder))?;
    for (url, schema) in &library.url_map {
        if let library::Schema::File(path) = schema {
            let written = path.display().to_string();
            local(
                &Value::from(written),
                &format!("url-map.json entry for {url}:"),
            )?;
        }
    }
    for (id, control) in &library.controls {
        if library
            .schema(&js::text(&control.requirement_url))
            .is_none()
        {
            return fail(format!("url-map.json has no schema for {id}"));
        }
    }

    let sets = manifest.get("sets").and_then(Value::as_object);
    let Some(sets) = sets.filter(|s| !s.is_empty()) else {
        return fail("\"sets\" must name at least one set");
    };
    let mut read = Vec::new();
    for (name, rules) in sets {
        let Some(rules) = rules.as_array().filter(|r| !r.is_empty()) else {
            return fail(format!("set '{name}' must be a list of rules"));
        };
        let mut out = Vec::new();
        for rule in rules {
            if let Some(map) = only_keys(rule, &["pattern"]) {
                let pattern = map.get("pattern").unwrap_or(&Value::Null);
                out.push(Rule::Pattern(local(
                    pattern,
                    &format!("pattern of set '{name}'"),
                )?));
                continue;
            }
            if rule.get("pipeline").is_some() {
                pipeline_rule(rule).or_else(|what| {
                    fail(format!("set '{name}': {what} in {}", js::stringify(rule)))
                })?;
                out.push(Rule::Pipeline);
                continue;
            }
            let Some(map) = only_keys(rule, &["control", "on"]) else {
                return fail(format!(
                    "set '{name}': a rule is {{control, on}}, {{pattern}} or {{pipeline, before, level}}, not {}",
                    js::stringify(rule)
                ));
            };
            let control = map
                .get("control")
                .map_or_else(|| "undefined".into(), js::text);
            if control == RULE_EXTRA {
                return fail(format!(
                    "set '{name}': {RULE_EXTRA} is judged by tenet rules, so no set requires it"
                ));
            }
            if control == RULE_WIDTH {
                return fail(format!(
                    "set '{name}': {RULE_WIDTH} limits every rule, so no set requires it"
                ));
            }
            let text = map.get("control").is_some_and(Value::is_string);
            if !text || library.control(&control).is_none() {
                return fail(format!(
                    "set '{name}' names a control the library does not have: {control}"
                ));
            }
            let on = map.get("on").unwrap_or(&Value::Null);
            let one = only_keys(on, &["node-type", "relationship"]).filter(|m| m.len() == 1);
            let Some((kind, value)) = one.and_then(|m| m.iter().next()) else {
                return fail(format!(
                    "set '{name}': \"on\" is {{node-type: x}} or {{relationship: y}}, not {}",
                    js::stringify(on)
                ));
            };
            let known = value.as_str().is_some_and(|v| RELATIONSHIPS.contains(&v));
            let value = js::text(value);
            if kind == "relationship" && !known {
                return fail(format!("set '{name}': unknown relationship {value}"));
            }
            out.push(Rule::Control {
                control,
                on: (kind.clone(), value),
            });
        }
        read.push((name.clone(), out));
    }
    Ok(Standards {
        library: folder,
        sets: read,
    })
}

/// What is wrong with a pipeline rule.
fn pipeline_rule(rule: &Value) -> Result<(), String> {
    let allowed = ["pipeline", "before", "level", "also", "environments"];
    let Some(rule) = only_keys(rule, &allowed) else {
        return Err(
            "a pipeline rule is {pipeline, before, level, also?, environments?}; unknown key"
                .into(),
        );
    };
    let text = |name: &str| rule.get(name).and_then(Value::as_str);
    let kind = |k: &&str| *k != "deploy";
    if !text("pipeline").is_some_and(|k| KINDS.contains(&k) && k != "deploy") {
        let kinds: Vec<&str> = KINDS.into_iter().filter(kind).collect();
        return Err(format!("\"pipeline\" is one of {}", kinds.join(", ")));
    }
    if text("before") != Some("production") {
        return Err("\"before\" can only be production".into());
    }
    if !text("level").is_some_and(|l| LEVELS.contains(&l)) {
        return Err(format!("\"level\" is one of {}", LEVELS.join(", ")));
    }
    let name = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    for list in ["also", "environments"] {
        let named = |v: &Value| {
            v.as_array()
                .is_some_and(|a| !a.is_empty() && a.iter().all(name))
        };
        if rule.get(list).is_some_and(|v| !named(v)) {
            return Err(format!("\"{list}\" is a list of names"));
        }
    }
    Ok(())
}

fn rules_of<'a>(standards: &'a Standards, name: &str) -> Result<&'a [Rule], String> {
    let found = standards.sets.iter().find(|(own, _)| own == name);
    found.map(|(_, rules)| rules.as_slice()).ok_or_else(|| {
        let names: Vec<&str> = standards.sets.iter().map(|(n, _)| n.as_str()).collect();
        format!(
            "the standards have no set '{name}'; they have {}",
            names.join(", ")
        )
    })
}

fn has_control(element: &Value, id: &str) -> bool {
    element["controls"]
        .as_object()
        .into_iter()
        .flat_map(Map::values)
        .flat_map(|domain| listed(domain.get("requirements")))
        .any(|r| r["config"]["control-id"] == id)
}

/// Which required controls the design does not declare. Pattern rules are checked by CALM.
pub fn evaluate(
    arch: &Value,
    standards: &Standards,
    sets: &[String],
) -> Result<Vec<Finding>, String> {
    let mut findings: Vec<Finding> = Vec::new();
    for name in sets {
        for rule in rules_of(standards, name)? {
            let Rule::Control { control, on } = rule else {
                continue;
            };
            let (kind, value) = on;
            let (elements, target): (Vec<&Value>, String) = if kind == "node-type" {
                let nodes = listed(arch.get("nodes")).into_iter();
                let found = nodes.filter(|n| n["node-type"] == value.as_str()).collect();
                (found, format!("node-type {value}"))
            } else {
                let relationships = listed(arch.get("relationships")).into_iter();
                let found = relationships
                    .filter(|r| super::truthy(&r["relationship-type"][value.as_str()]))
                    .collect();
                (found, format!("{value} relationships"))
            };
            let mut add = |severity, element: Value, message: String| {
                let same = |f: &Finding| f.element == element && f.control == control.as_str();
                if !findings.iter().any(same) {
                    findings.push(Finding {
                        severity,
                        source: "standards",
                        element,
                        control: Value::from(control.clone()),
                        message,
                        line: None,
                    });
                }
            };
            if elements.is_empty() {
                let message =
                    format!("set '{name}' requires it on {target}, but the design has none");
                add("warning", Value::Null, message);
            }
            for element in elements.iter().filter(|e| !has_control(e, control)) {
                let message = format!("missing, required by set '{name}'");
                add("error", element["unique-id"].clone(), message);
            }
        }
    }
    Ok(findings)
}

/// Whether the sets have rules for the pipeline, which only a check of a repository runs.
pub fn has_pipeline_rules(standards: &Standards, sets: &[String]) -> Result<bool, String> {
    for name in sets {
        let rules = rules_of(standards, name)?;
        if rules.iter().any(|rule| matches!(rule, Rule::Pipeline)) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn patterns_for(standards: &Standards, sets: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut found: Vec<PathBuf> = Vec::new();
    for name in sets {
        for rule in rules_of(standards, name)? {
            if let Rule::Pattern(path) = rule
                && !found.contains(path)
            {
                found.push(path.clone());
            }
        }
    }
    Ok(found)
}

/// The keys of `"standards"`, `"blocks"` or `"approved"`, if the design has it.
fn section<'a>(
    source: &'a Source,
    name: &str,
    keys: &[&str],
    shape: &str,
) -> Result<Option<&'a Map<String, Value>>, DesignError> {
    let Some(section) = source.data.get(name) else {
        return Ok(None);
    };
    let fail = |message: String| Err(DesignError::new(message, source.line(&[key(name)])));
    let Some(section) = section.as_object() else {
        return fail(format!("\"{name}\" must be a map {shape}"));
    };
    if let Some(unknown) = section.keys().find(|k| !keys.contains(&k.as_str())) {
        return fail(format!("\"{name}\" has no key called '{unknown}'"));
    }
    Ok(Some(section))
}

fn text_of(map: &Map<String, Value>, name: &str) -> Option<String> {
    map.get(name)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn quoted(map: &Map<String, Value>, message: &'static str) -> Result<Option<String>, &'static str> {
    match map.get("version") {
        None => Ok(None),
        Some(Value::String(version)) => Ok(Some(version.clone())),
        Some(_) => Err(message),
    }
}

/// The standards a design names. Read before conversion, because they decide the control library.
#[derive(Debug)]
pub struct Named {
    pub source: String,
    pub version: Option<String>,
    pub sets: Vec<String>,
}

pub fn read_standards(text: &str) -> Result<Option<Named>, DesignError> {
    let document = yaml::read(text)?;
    let design = Source::new(&document);
    let misspelled = design
        .data
        .as_object()
        .into_iter()
        .flat_map(Map::keys)
        .find(|k| {
            *k != "standards" && matches!(k.to_ascii_lowercase().as_str(), "standard" | "standards")
        });
    if let Some(misspelled) = misspelled {
        let message = format!("write \"standards\", not \"{misspelled}\"");
        return Err(DesignError::new(message, design.line(&[key(misspelled)])));
    }
    let keys = ["source", "version", "sets"];
    let Some(map) = section(&design, "standards", &keys, "with source, version and sets")? else {
        return Ok(None);
    };
    let fail = |message: &str| DesignError::new(message, design.line(&[key("standards")]));
    let source = text_of(map, "source").ok_or_else(|| fail("\"standards\" needs a source"))?;
    let version = quoted(map, "put the standards version in quotes").map_err(fail)?;
    let sets = map.get("sets").and_then(Value::as_array).and_then(|sets| {
        sets.iter()
            .map(|s| s.as_str().map(String::from))
            .collect::<Option<Vec<_>>>()
    });
    let sets = sets
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fail("\"standards\" needs a list of sets to apply"))?;
    Ok(Some(Named {
        source,
        version,
        sets,
    }))
}

/// Where a design's blocks are.
pub fn read_blocks(text: &str) -> Result<Option<(String, Option<String>)>, DesignError> {
    let document = yaml::read(text)?;
    let design = Source::new(&document);
    let shape = "with a source, and a version for one from Git";
    let Some(map) = section(&design, "blocks", &["source", "version"], shape)? else {
        return Ok(None);
    };
    let fail = |message: &str| DesignError::new(message, design.line(&[key("blocks")]));
    let source = text_of(map, "source").ok_or_else(|| fail("\"blocks\" needs a source"))?;
    let version = quoted(map, "put the blocks version in quotes").map_err(fail)?;
    Ok(Some((source, version)))
}

/// Which approved design this one is compared with: source, version and the design in it.
pub fn read_approved(text: &str) -> Result<Option<(String, Option<String>, String)>, DesignError> {
    let document = yaml::read(text)?;
    let design = Source::new(&document);
    let keys = ["source", "version", "design"];
    let shape = "with a source, a version and the design";
    let Some(map) = section(&design, "approved", &keys, shape)? else {
        return Ok(None);
    };
    let fail = |message: &str| DesignError::new(message, design.line(&[key("approved")]));
    let source = text_of(map, "source").ok_or_else(|| fail("\"approved\" needs a source"))?;
    let path = text_of(map, "design")
        .ok_or_else(|| fail("\"approved\" needs the path of the design in it"))?;
    let version = quoted(map, "put the approved version in quotes").map_err(fail)?;
    Ok(Some((source, version, path)))
}
