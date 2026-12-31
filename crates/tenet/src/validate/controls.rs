//! Each control's settings, checked against the schema its requirement names.

use super::documents::Documents;
use super::model::truthy;
use super::{Output, Report, Severity, schema};
use serde_json::Value;

const CODE: &str = "control-requirement-validation";
const LEGACY: &str = "Architecture contains legacy control naming (control-requirement-url). Migrate to requirement-url. Controls with legacy naming were not validated.";

/// The places that may hold controls, with the path to each.
fn holders(arch: &Value) -> Vec<(String, &Value)> {
    let mut found = vec![(String::new(), arch)];
    for list in ["nodes", "relationships", "flows"] {
        let items = arch[list].as_array().into_iter().flatten();
        found.extend(
            items
                .enumerate()
                .map(|(i, item)| (format!("/{list}/{i}"), item)),
        );
    }
    found
}

pub fn check(
    arch: &Value,
    pattern: Option<&Value>,
    docs: &Documents,
    report: &mut Report,
) -> Result<(), String> {
    if arch.to_string().contains("\"control-requirement-url\"") {
        let mut warning = Output::error("control-legacy-naming", LEGACY, "/");
        warning.severity = Severity::Warning;
        report.json_schema.push(warning);
    }
    for (prefix, holder) in holders(arch) {
        for (id, control) in holder["controls"].as_object().into_iter().flatten() {
            for (i, detail) in control["requirements"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
            {
                let path = format!("{prefix}/controls/{id}/requirements/{i}");
                requirement(detail, &path, pattern, docs, report)?;
            }
        }
    }
    Ok(())
}

fn requirement(
    detail: &Value,
    path: &str,
    pattern: Option<&Value>,
    docs: &Documents,
    report: &mut Report,
) -> Result<(), String> {
    let url = &detail["requirement-url"];
    if !truthy(url) {
        return Ok(());
    }
    let url = url
        .as_str()
        .ok_or("requirementUrl.startsWith is not a function")?;
    let mut fail = |message: String| report.json_schema.push(Output::error(CODE, message, path));

    let wanted = if let Some(pointer) = url.strip_prefix('#') {
        match pattern {
            None => {
                fail(format!(
                    "requirement-url '{url}' is a JSON pointer but no pattern document is available"
                ));
                return Ok(());
            }
            Some(pattern) => match pattern.pointer(pointer) {
                Some(found) => found.clone(),
                None => {
                    fail(format!(
                        "Could not resolve requirement-url '{url}' as a JSON pointer in the pattern document"
                    ));
                    return Ok(());
                }
            },
        }
    } else {
        match docs.load(url) {
            Ok(found) => (*found).clone(),
            Err(e) => {
                fail(format!(
                    "Could not load requirement schema from '{url}': {e}"
                ));
                return Ok(());
            }
        }
    };

    // A `config-url` wins over a `config` beside it.
    let config = if let Some(reference) = detail.get("config-url") {
        if !truthy(reference) {
            return Ok(());
        }
        match reference.as_str().map(|r| docs.load(r)) {
            Some(Ok(found)) => (*found).clone(),
            Some(Err(e)) => {
                fail(format!(
                    "Could not load config from '{}': {e}",
                    reference.as_str().unwrap_or("")
                ));
                return Ok(());
            }
            None => {
                fail(format!(
                    "Could not load config from '{reference}': not a URL"
                ));
                return Ok(());
            }
        }
    } else {
        detail["config"].clone()
    };
    if !truthy(&config) {
        return Ok(());
    }
    let within = if detail.get("config-url").is_none() {
        format!("{path}/config")
    } else {
        path.to_string()
    };
    match schema::errors(&wanted, &config, docs) {
        Ok(found) => report.json_schema.extend(
            found
                .into_iter()
                .map(|e| Output::error(CODE, e.message, format!("{within}{}", e.path))),
        ),
        Err(e) => fail(format!(
            "Could not compile requirement schema from '{url}': {e}"
        )),
    }
    Ok(())
}
