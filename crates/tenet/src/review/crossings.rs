//! Every connection that crosses a border, its result, and what security has to validate, as Markdown
//! (`crossings.mjs`).

use std::collections::HashMap;
use std::path::Path;

use icu_collator::{Collator, options::CollatorOptions};
use serde_json::Value;

use super::{Checked, owned};
use crate::design::{js, listed, truthy, zones};
use crate::draw::control_ids;
use crate::draw::shapes::is_space;
use crate::{report, write};

/// The four border rules. A crossing is met only when all of them were asked of it.
const RULES: [&str; 4] = ["SEC-ZONE-01", "SEC-ZONE-02", "SEC-ZONE-03", "SEC-ZONE-04"];
const ORDER: [&str; 4] = ["failed", "to validate", "waived", "met"];

/// `String(value)` on one line, as it stands in a table of Markdown.
pub(super) fn cell(value: &str) -> String {
    let mut line = String::with_capacity(value.len());
    let mut space = false;
    for c in value.chars() {
        if is_space(c) {
            if !space {
                line.push(' ');
            }
            space = true;
        } else {
            line.push(c);
            space = false;
        }
    }
    report::markdown(&line)
}

/// A name as a template writes it.
fn name_of(element: &Value) -> String {
    element
        .get("name")
        .map_or_else(|| "undefined".into(), js::text)
}

fn id_of(element: &Value) -> String {
    element.get("unique-id").map_or_else(String::new, js::text)
}

/// What each part is called, two that would read the same told apart by their ids.
pub fn labels(arch: &Value) -> HashMap<String, String> {
    let model = zones::zones_of(arch);
    let of = |name: &str| listed(model.and_then(|m| m.get(name)));
    let environments: HashMap<String, String> = of("environments")
        .into_iter()
        .map(|e| (js::text(&e["id"]), name_of(e)))
        .collect();
    let mut place: HashMap<String, String> = HashMap::new();
    for node in listed(arch.get("nodes")) {
        let id = id_of(node);
        let environment = model.map(|m| &m["places"][&id]["environment"]);
        if let Some(environment) = environment.filter(|e| truthy(e)) {
            place.insert(id, js::text(environment));
        }
    }
    for wall in of("firewalls") {
        let id = js::text(&wall["id"]);
        match Some(&wall["environment"]).filter(|e| truthy(e)) {
            Some(environment) => place.insert(id, js::text(environment)),
            None => place.remove(&id),
        };
    }
    let read: Vec<(String, String)> = listed(arch.get("nodes"))
        .into_iter()
        .map(|node| {
            let id = id_of(node);
            let name = name_of(node);
            let label = match place.get(&id) {
                Some(environment) => {
                    let of = environments.get(environment);
                    format!("{name} ({})", of.map_or("undefined", String::as_str))
                }
                None => name,
            };
            (id, label)
        })
        .collect();
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for (_, label) in &read {
        *seen.entry(label).or_default() += 1;
    }
    read.iter()
        .map(|(id, label)| {
            let told = match seen[label.as_str()] > 1 {
                true => format!("{label} [{id}]"),
                false => label.clone(),
            };
            (id.clone(), told)
        })
        .collect()
}

/// `[a -> b]`, as a finding about one hop names it.
fn path(hop: &Value) -> String {
    format!(
        "[{} -> {}]",
        js::text(&hop["from"]["id"]),
        js::text(&hop["to"]["id"])
    )
}

/// The findings about one hop of a connection. An actor's connection to several parts has one id, so a finding
/// that names another of its hops is not about this one.
pub(super) fn findings_of<'a>(
    relationship: &Value,
    hop: &Value,
    findings: &'a [Value],
) -> Vec<&'a Value> {
    let own = path(hop);
    let others: Vec<String> = zones::hops_of(relationship)
        .iter()
        .map(path)
        .filter(|other| *other != own)
        .collect();
    let id = relationship.get("unique-id");
    findings
        .iter()
        .filter(|f| {
            let message = f["message"].as_str().unwrap_or_default();
            f.get("element") == id && !others.iter().any(|other| message.contains(other))
        })
        .collect()
}

/// One row for each crossing.
#[allow(dead_code)] // the grid reads `id` and `ends`
pub(super) struct Row {
    pub id: String,
    pub ends: [String; 2],
    pub from: String,
    pub to: String,
    pub protocol: String,
    /// The ids of the firewalls passed, and what they are called.
    pub walls: Vec<String>,
    pub firewalls: Vec<String>,
    pub result: &'static str,
    pub reasons: Vec<String>,
}

/// A finding in a line: its control and its message.
pub(super) fn said(finding: &Value) -> String {
    ["control", "message"]
        .iter()
        .filter_map(|key| finding.get(*key).filter(|v| truthy(v)))
        .map(js::text)
        .collect::<Vec<_>>()
        .join(" ")
}

/// `ran` false means the checks did not run, so nothing is known to be met.
pub(super) fn rows(arch: &Value, findings: &[Value], ran: bool) -> Vec<Row> {
    let labels = labels(arch);
    let label = |id: &str| {
        labels
            .get(id)
            .cloned()
            .unwrap_or_else(|| "undefined".into())
    };
    let everywhere = control_ids(arch);
    let mut rows = Vec::new();
    for relationship in listed(arch.get("relationships")) {
        for hop in zones::hops_of(relationship) {
            if listed(hop.get("borders")).is_empty() {
                continue;
            }
            let here = findings_of(relationship, hop, findings);
            let those = |keep: &dyn Fn(&Value) -> bool| -> Vec<String> {
                here.iter().filter(|f| keep(f)).map(|f| said(f)).collect()
            };
            let errors = those(&|f| f["severity"] == "error");
            let unverified = those(&|f| truthy(&f["unverified"]));
            let waived = those(&|f| {
                f["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("(waived by "))
            });
            let own = control_ids(relationship);
            let missing: Vec<&str> = RULES
                .into_iter()
                .filter(|rule| !everywhere.iter().chain(&own).any(|id| id == rule))
                .collect();
            let (result, reasons) = if !errors.is_empty() {
                ("failed", errors)
            } else if !ran {
                ("to validate", vec!["the checks did not run".into()])
            } else if !unverified.is_empty() {
                ("to validate", unverified)
            } else if missing.len() == RULES.len() {
                ("to validate", vec!["no zone rule checks it".into()])
            } else if !missing.is_empty() {
                let why = format!("{} not asked for", missing.join(", "));
                ("to validate", vec![why])
            } else if !waived.is_empty() {
                ("waived", waived)
            } else {
                ("met", Vec::new())
            };
            let ends = [js::text(&hop["from"]["id"]), js::text(&hop["to"]["id"])];
            let walls: Vec<String> = listed(hop.get("firewalls"))
                .into_iter()
                .map(js::text)
                .collect();
            rows.push(Row {
                id: id_of(relationship),
                from: label(&ends[0]),
                to: label(&ends[1]),
                ends,
                protocol: relationship["protocol"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                firewalls: walls.iter().map(|id| label(id)).collect(),
                walls,
                result,
                reasons,
            });
        }
    }
    rows.sort_by_key(|row| ORDER.iter().position(|o| *o == row.result));
    rows
}

pub fn markdown(arch: &Value, findings: &[Value], ran: bool) -> Result<String, String> {
    let labels = labels(arch);
    let rows = rows(arch, findings, ran);
    let or = |text: &str, none: &str| match text {
        "" => none.to_string(),
        text => text.to_string(),
    };
    let title = arch
        .get("title")
        .filter(|t| !t.is_null())
        .map_or_else(|| "Design".into(), js::text);
    let mut out = vec![
        format!("# {}: border crossings", cell(&title)),
        String::new(),
    ];
    if !ran {
        out.extend(["**The checks did not run.**".into(), String::new()]);
    }
    out.extend(
        [
            "\"Design rules\" is what the design satisfies. No firewall's real rules are read, so each is to validate.",
            "",
            "## Border crossings",
            "",
            "| From | To | Protocol | Firewall | Design rules | Real firewall | Why |",
            "|---|---|---|---|---|---|---|",
        ]
        .map(String::from),
    );
    for r in &rows {
        let cells = [
            r.from.clone(),
            r.to.clone(),
            or(&r.protocol, "none stated"),
            or(&r.firewalls.join(", "), "none"),
            r.result.to_string(),
            "to validate".into(),
            r.reasons.join("; "),
        ];
        out.push(format!("| {} |", cells.map(|c| cell(&c)).join(" | ")));
    }
    out.extend(["", "## Firewall rules to validate", ""].map(String::from));
    let walls = listed(zones::zones_of(arch).and_then(|m| m.get("firewalls")));
    if walls.is_empty() {
        out.extend(["No firewall is in the design.", ""].map(String::from));
    }
    for wall in walls {
        let id = js::text(&wall["id"]);
        let label = labels.get(&id).map_or("undefined", String::as_str);
        out.extend([format!("### {}", cell(label)), String::new()]);
        let through: Vec<String> = rows
            .iter()
            .filter(|r| r.walls.contains(&id))
            .map(|r| {
                let protocol = or(&r.protocol, "no protocol stated");
                format!(
                    "- {} → {} ({})",
                    cell(&r.from),
                    cell(&r.to),
                    cell(&protocol)
                )
            })
            .collect();
        match through.is_empty() {
            true => out.push("- Nothing is designed to cross it.".into()),
            false => out.extend(through),
        }
        out.push(String::new());
    }
    out.extend(["## To validate, by control", ""].map(String::from));
    let mut groups: Vec<(String, Vec<&Value>)> = Vec::new();
    for f in findings.iter().filter(|f| truthy(&f["unverified"])) {
        let control = f
            .get("control")
            .filter(|c| !c.is_null())
            .map_or_else(|| "Other".into(), js::text);
        match groups.iter_mut().find(|(name, _)| *name == control) {
            Some((_, list)) => list.push(f),
            None => groups.push((control, vec![f])),
        }
    }
    let collator = Collator::try_new(Default::default(), CollatorOptions::default())
        .map_err(|e| format!("cannot sort the controls: {e}"))?;
    groups.sort_by(|a, b| collator.compare(&a.0, &b.0));
    if groups.is_empty() {
        out.extend(["Nothing was left unverified by the checks that ran.", ""].map(String::from));
    }
    for (control, list) in groups {
        out.extend([format!("### {}", cell(&control)), String::new()]);
        for f in list {
            let element = match f.get("element").filter(|e| truthy(e)) {
                Some(element) => format!("{}: ", cell(&js::text(element))),
                None => String::new(),
            };
            let message = f
                .get("message")
                .map_or_else(|| "undefined".into(), js::text);
            out.push(format!("- {element}{}", cell(&message)));
        }
        out.push(String::new());
    }
    Ok(out.join("\n"))
}

fn marker(file: &Path) -> String {
    format!(
        "<!--tenet-crossings {}-->",
        owned::stem(file).replace(['<', '>'], "")
    )
}

/// Write the list beside the design. A design without zones has none, so an earlier one of ours goes.
pub(super) fn write(file: &Path, checked: &Checked) -> Result<(), String> {
    let path = write::beside(file, ".crossings.md");
    let marker = marker(file);
    if zones::zones_of(checked.arch).is_none() {
        return match owned::there(&path, &marker) {
            true => owned::remove(&path),
            false => Ok(()),
        };
    }
    if !owned::ours(&path, &marker) {
        return Err(owned::left_alone(&path));
    }
    let list = markdown(checked.arch, checked.findings, checked.ran)?;
    write::named(&path, format!("{marker}\n{list}").as_bytes())
}

/// A list from an earlier run must not be read as this one's.
pub(super) fn stale(file: &Path, message: &str) -> Result<(), String> {
    let path = write::beside(file, ".crossings.md");
    let marker = marker(file);
    if !owned::there(&path, &marker) {
        return Ok(());
    }
    let text = format!(
        "{marker}\n# Out of date\n\nThe design could not be checked: {}\n",
        cell(message)
    );
    write::named(&path, text.as_bytes())
}
