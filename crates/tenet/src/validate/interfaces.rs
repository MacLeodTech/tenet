//! The settings of each interface, checked against the definition it names.

use super::documents::{Documents, refused};
use super::{Output, Report, Severity, schema};
use serde_json::Value;

/// A definition that could not be used, as a warning: its settings were not checked.
fn unresolved(report: &mut Report, path: &str, message: String) {
    let message = format!("{message}. The interface config was not validated.");
    let mut warning = Output::error("interface-definition-unresolved", message, path);
    warning.severity = Severity::Warning;
    report.json_schema.push(warning);
}

pub fn check(arch: &Value, docs: &Documents, report: &mut Report) {
    let nodes = arch["nodes"].as_array().into_iter().flatten();
    for (n, node) in nodes.enumerate() {
        for (i, interface) in node["interfaces"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let defines = ["config", "definition-url", "unique-id"]
                .iter()
                .all(|k| interface.get(k).is_some());
            if !defines {
                continue;
            }
            let path = format!("/nodes/{n}/interfaces/{i}");
            let url = super::walk::text(&interface["definition-url"]);
            let definition = match docs.load_schema(&url) {
                Ok(definition) => definition,
                Err(e) => {
                    let message = format!("Could not load interface definition from '{url}': {e}");
                    if refused(&e) {
                        let code = "interface-definition-unresolved";
                        report.json_schema.push(Output::error(code, message, &path));
                    } else {
                        unresolved(report, &path, message);
                    }
                    continue;
                }
            };
            match schema::errors(&definition, &interface["config"], docs) {
                Ok(found) => report.json_schema.extend(found.into_iter().map(|e| {
                    let at = format!("{path}/config{}", e.path);
                    Output::error("interface-definition-validation", e.message, at)
                })),
                Err(e) => {
                    unresolved(
                        report,
                        &path,
                        format!("Could not compile interface definition from '{url}': {e}"),
                    );
                }
            }
        }
    }
}
