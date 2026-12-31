//! A node may link to an architecture of its own inside, which is checked in the same way.

use super::documents::Documents;
use super::model::truthy;
use super::{Output, Report};
use serde_json::Value;
use std::collections::HashSet;

/// The linked architectures met so far.
#[derive(Default)]
pub struct Links {
    /// Those entered on the way here, outermost first.
    ancestry: Vec<String>,
    checked: HashSet<String>,
}

pub fn check(
    arch: &Value,
    docs: &Documents,
    links: &mut Links,
    report: &mut Report,
) -> Result<(), String> {
    let root = arch["$id"]
        .as_str()
        .filter(|id| !id.is_empty() && links.ancestry.is_empty());
    links.ancestry.extend(root.map(String::from));
    for (n, node) in arch["nodes"].as_array().into_iter().flatten().enumerate() {
        let url = &node["details"]["detailed-architecture"];
        if truthy(url) {
            let prefix = format!("/nodes/{n}/details/detailed-architecture");
            linked(&super::walk::text(url), node, &prefix, docs, links, report);
        }
    }
    if root.is_some() {
        links.ancestry.pop();
    }
    Ok(())
}

fn linked(
    url: &str,
    node: &Value,
    prefix: &str,
    docs: &Documents,
    links: &mut Links,
    report: &mut Report,
) {
    let mut fail = |code, message: String| {
        report
            .json_schema
            .push(Output::error(code, message, prefix))
    };
    if let Some(start) = links.ancestry.iter().position(|u| u == url) {
        let chain = links.ancestry[start..]
            .iter()
            .map(String::as_str)
            .chain([url])
            .collect::<Vec<_>>();
        let message = format!(
            "Cyclic detailed-architecture reference detected: {}",
            chain.join(" -> ")
        );
        return fail("cycle-detected", message);
    }
    if links.checked.contains(url) {
        return;
    }
    let sub = match docs.load(url) {
        Ok(sub) => sub,
        Err(e) => {
            let message = format!("Could not load detailed-architecture '{url}': {e}");
            return fail("node-details-validation", message);
        }
    };
    links.checked.insert(url.to_string());

    let load = |reference: &Value| reference.as_str().and_then(|r| docs.load(r).ok());
    let required = load(&node["details"]["required-pattern"]);
    let pattern = required.or_else(|| load(&sub["$schema"]));

    links.ancestry.push(url.to_string());
    let outcome = super::every_check(&sub, pattern.as_deref(), docs, links);
    links.ancestry.pop();
    match outcome {
        Ok(inner) => {
            let under = |mut output: Output| {
                let rest = if output.path == "/" { "" } else { &output.path };
                output.path = format!("{prefix}{rest}");
                output
            };
            report
                .json_schema
                .extend(inner.json_schema.into_iter().map(under));
            report.rules.extend(inner.rules.into_iter().map(under));
        }
        Err(e) => {
            let message = format!("Validation of detailed-architecture '{url}' failed: {e}");
            fail("node-details-validation", message);
        }
    }
}
