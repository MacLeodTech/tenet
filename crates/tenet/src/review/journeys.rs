//! What each journey of a design says, step by step, and what stands on the way (`flow-model.mjs`), its picture in
//! the manner of the context view (`flow-context.mjs`), and the writing of all three pictures and the list.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regress::Regex;
use serde_json::{Map, Value, json};

use super::context::{self, Boxed, CARRIED, Item, Line, status_of};
use super::context_draw::{self, AMBER, GREY, Options, RED};
use super::crossings::{self, cell, said};
use super::{Checked, flow_steps, grid_draw, owned};
use crate::design::context::{AREAS, holder_of};
use crate::design::{js, listed, truthy, zones};
use crate::draw::control_ids;
use crate::write;

pub(super) struct Step {
    pub n: f64,
    pub id: Option<String>,
    pub status: Option<&'static str>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub says: String,
    pub protocol: String,
    pub firewalls: Vec<String>,
    /// `failed`, `to validate`, `met`, or nothing where nothing checks it.
    pub result: Option<&'static str>,
    pub why: Vec<String>,
}

pub(super) struct Journey {
    pub id: String,
    pub name: String,
    pub steps: Vec<Step>,
    pub failed: Vec<String>,
    pub unsure: Vec<String>,
}

struct Loose {
    from: String,
    to: String,
    protocol: String,
}

pub(super) struct Flows {
    title: String,
    labels: HashMap<String, String>,
    pub journeys: Vec<Journey>,
    unexplained: Vec<Loose>,
    pub ran: bool,
    repo_checks: bool,
    /// What each error of the design is about.
    errors: Vec<Option<Value>>,
}

impl Flows {
    /// What a part is called on the page and in the list.
    pub(super) fn label<'a>(&'a self, id: &'a str) -> &'a str {
        self.labels.get(id).map_or(id, String::as_str)
    }

    fn part<'a>(&'a self, id: &'a Option<String>) -> &'a str {
        id.as_deref().map_or("?", |id| self.label(id))
    }
}

fn id_of(node: &Value) -> String {
    js::text(&node["unique-id"])
}

/// What each part is called, two that would read the same told apart.
fn labels_of(arch: &Value) -> HashMap<String, String> {
    if zones::zones_of(arch).is_some_and(truthy) {
        return crossings::labels(arch);
    }
    let name_of = |n: &Value| n.get("name").map_or_else(|| "undefined".into(), js::text);
    let nodes = listed(arch.get("nodes"));
    let mut count: HashMap<String, usize> = HashMap::new();
    for node in &nodes {
        *count.entry(name_of(node)).or_default() += 1;
    }
    nodes
        .iter()
        .map(|node| {
            let (id, name) = (id_of(node), name_of(node));
            let label = match count[&name] > 1 {
                true => format!("{name} [{id}]"),
                false => name,
            };
            (id, label)
        })
        .collect()
}

/// The connections no step uses. The same app's connection in another environment is explained with it.
fn unexplained(arch: &Value, used: &HashSet<String>, blocks: &HashMap<&str, &str>) -> Vec<Loose> {
    let nodes: HashMap<String, &Value> = listed(arch.get("nodes"))
        .into_iter()
        .map(|n| (id_of(n), n))
        .collect();
    let part = |id: &str| -> Vec<String> {
        match (blocks.get(id), id.find('.')) {
            (Some(block), Some(dot)) if !block.is_empty() && dot > 0 => {
                vec![block.to_string(), id[dot + 1..].to_string()]
            }
            _ => vec![id.to_string()],
        }
    };
    // What a connection inside one environment is in any of them, and which it is in; nothing for every other.
    let alike = |r: &Value, (from, to): &(String, String)| {
        let environment = |id: &str| nodes.get(id).and_then(|n| n.get("environment"));
        let first = environment(from)?;
        if environment(to) != Some(first) {
            return None;
        }
        let protocol = r
            .get("protocol")
            .filter(|p| !p.is_null())
            .map_or_else(String::new, js::text);
        Some(((part(from), part(to), protocol), first.to_string()))
    };
    let relationships = listed(arch.get("relationships"));
    let is_used = |r: &Value| {
        r.get("unique-id")
            .is_some_and(|id| used.contains(&js::text(id)))
    };
    let mut told: HashMap<(Vec<String>, Vec<String>, String), HashSet<String>> = HashMap::new();
    for r in relationships.iter().filter(|r| is_used(r)) {
        for ends in context::ends_of(r) {
            if let Some((key, environment)) = alike(r, &ends) {
                told.entry(key).or_default().insert(environment);
            }
        }
    }
    let mut loose = Vec::new();
    for r in relationships.iter().filter(|r| !is_used(r)) {
        for ends in context::ends_of(r) {
            let explained = alike(r, &ends).is_some_and(|(key, own)| {
                told.get(&key)
                    .is_some_and(|all| all.iter().any(|other| *other != own))
            });
            if !explained {
                let protocol = r["protocol"].as_str().unwrap_or_default().to_string();
                let (from, to) = ends;
                loose.push(Loose { from, to, protocol });
            }
        }
    }
    loose
}

/// Not shown to hold: what could not be checked, and a failure somebody has waived for a time.
fn open(finding: &Value) -> bool {
    truthy(&finding["unverified"])
        || finding
            .get("message")
            .is_some_and(|m| js::text(m).contains("(waived by "))
}

fn flow_model(checked: &Checked) -> Flows {
    let Checked {
        arch,
        findings,
        ran,
        repo_checks,
        blocks,
    } = *checked;
    let blocks: HashMap<&str, &str> = blocks
        .iter()
        .map(|(id, block)| (id.as_str(), block.as_str()))
        .collect();
    let labels = labels_of(arch);
    let label = |id: &str| labels.get(id).map_or_else(|| id.to_string(), String::clone);
    let relationships: HashMap<String, &Value> = listed(arch.get("relationships"))
        .into_iter()
        .filter_map(|r| Some((js::text(r.get("unique-id")?), r)))
        .collect();
    let crossed = match zones::zones_of(arch).is_some_and(truthy) {
        true => crossings::rows(arch, findings, ran),
        false => Vec::new(),
    };

    // The result of one hop of a connection, and why it is not met.
    let judge =
        |r: &Value, id: &str, from: &str, to: &str| -> (Option<&'static str>, Vec<String>) {
            let hop = zones::hops_of(r)
                .iter()
                .find(|h| h["from"]["id"] == from && h["to"]["id"] == to);
            let here: Vec<&Value> = match hop {
                Some(hop) => crossings::findings_of(r, hop, findings),
                None => findings
                    .iter()
                    .filter(|f| f.get("element") == r.get("unique-id"))
                    .collect(),
            };
            let crossing = crossed
                .iter()
                .find(|c| c.id == id && c.ends[0] == from && c.ends[1] == to);
            let errors: Vec<String> = here
                .iter()
                .filter(|f| f["severity"] == "error")
                .map(|f| said(f))
                .collect();
            if !errors.is_empty() {
                return (Some("failed"), errors);
            }
            let unsure: Vec<String> = here.iter().filter(|f| open(f)).map(|f| said(f)).collect();
            if !unsure.is_empty() {
                return (Some("to validate"), unsure);
            }
            let own = !control_ids(r).is_empty();
            if crossing.is_none() && !own {
                return (None, Vec::new());
            }
            if !ran {
                return (Some("to validate"), vec!["the checks did not run".into()]);
            }
            if let Some(crossing) = crossing.filter(|c| c.result != "met") {
                return (Some("to validate"), crossing.reasons.clone());
            }
            if own && !repo_checks {
                let why = vec!["the repository was not checked".into()];
                return (Some("to validate"), why);
            }
            (Some("met"), Vec::new())
        };

    let mut used = HashSet::new();
    let mut journeys = Vec::new();
    for flow in listed(arch.get("flows"))
        .into_iter()
        .filter(|f| f.is_object())
    {
        let text_or = |value: Option<&Value>, or: &str| {
            value
                .filter(|v| !v.is_null())
                .map_or_else(|| or.to_string(), js::text)
        };
        let id = flow
            .get("unique-id")
            .map_or_else(|| "undefined".into(), js::text);
        let mut transitions: Vec<(f64, &Value)> = flow["transitions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t.is_object())
            .enumerate()
            .map(|(i, t)| {
                let at = t["sequence-number"].as_f64().filter(|n| n.is_finite());
                (at.unwrap_or((i + 1) as f64), t)
            })
            .collect();
        transitions.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut steps = Vec::new();
        for (at, t) in transitions {
            let used_id = t.get("relationship-unique-id").map(js::text);
            let r = used_id.as_ref().and_then(|id| relationships.get(id));
            let pairs = r.map_or_else(Vec::new, |r| context::ends_of(r));
            let says = text_or(t.get("description"), "");
            let (Some(r), Some(used_id), false) = (r, used_id, pairs.is_empty()) else {
                steps.push(Step {
                    n: at,
                    id: None,
                    status: None,
                    from: None,
                    to: None,
                    says,
                    protocol: String::new(),
                    firewalls: Vec::new(),
                    result: Some("to validate"),
                    why: vec!["the design has no such connection".into()],
                });
                continue;
            };
            used.insert(used_id.clone());
            let back = t["direction"] == "destination-to-source";
            for (a, b) in pairs {
                let hop = zones::hops_of(r)
                    .iter()
                    .find(|h| h["from"]["id"] == a.as_str() && h["to"]["id"] == b.as_str());
                let (result, why) = judge(r, &used_id, &a, &b);
                let firewalls = listed(hop.and_then(|h| h.get("firewalls")))
                    .into_iter()
                    .map(|f| label(&js::text(f)))
                    .collect();
                let (from, to) = if back { (b, a) } else { (a, b) };
                steps.push(Step {
                    n: at,
                    id: Some(used_id.clone()),
                    status: status_of(r.get("status")),
                    from: Some(from),
                    to: Some(to),
                    says: says.clone(),
                    protocol: r["protocol"].as_str().unwrap_or_default().to_string(),
                    firewalls,
                    result,
                    why,
                });
            }
        }
        let about = |f: &Value| f["element"] == id.as_str();
        let failed = findings
            .iter()
            .filter(|f| f["severity"] == "error" && about(f))
            .map(said)
            .collect();
        let unsure = findings
            .iter()
            .filter(|f| f["severity"] != "error" && about(f) && open(f))
            .map(said)
            .collect();
        journeys.push(Journey {
            name: text_or(flow.get("name"), &id),
            id,
            steps,
            failed,
            unsure,
        });
    }

    let loose = unexplained(arch, &used, &blocks);
    Flows {
        title: arch
            .get("title")
            .filter(|t| !t.is_null())
            .map_or_else(|| "Design".into(), js::text),
        labels,
        journeys,
        unexplained: loose,
        ran,
        repo_checks,
        errors: findings
            .iter()
            .filter(|f| f["severity"] == "error")
            .map(|f| f.get("element").cloned())
            .collect(),
    }
}

/// The list of the journeys.
fn list(flows: &Flows) -> String {
    let mut out = vec![format!("# {}: journeys", cell(&flows.title)), String::new()];
    if !flows.ran {
        out.extend(["**The checks did not run.**".into(), String::new()]);
    }
    if !flows.repo_checks {
        out.extend(["The repository was not checked.".into(), String::new()]);
    }
    for journey in &flows.journeys {
        out.extend([format!("## {}", cell(&journey.name)), String::new()]);
        let failed = journey.failed.iter().map(|why| ("Failed", why));
        let unsure = journey.unsure.iter().map(|why| ("To validate", why));
        for (word, why) in failed.chain(unsure) {
            out.extend([format!("**{word}:** {}", cell(why)), String::new()]);
        }
        if journey.steps.is_empty() {
            out.push("It has no steps.".into());
        } else {
            out.push(
                "| Step | From | To | What happens | Protocol | Firewall | Result | Why |".into(),
            );
            out.push("|---|---|---|---|---|---|---|---|".into());
            for s in &journey.steps {
                let protocol = match s.protocol.as_str() {
                    "" => "none stated",
                    protocol => protocol,
                };
                let firewalls = match s.firewalls.is_empty() {
                    true => "none".into(),
                    false => s.firewalls.join(", "),
                };
                let cells = [
                    js::number_text(s.n),
                    flows.part(&s.from).to_string(),
                    flows.part(&s.to).to_string(),
                    s.says.clone(),
                    protocol.to_string(),
                    firewalls,
                    s.result.unwrap_or("not checked").to_string(),
                    s.why.join("; "),
                ]
                .map(|c| cell(&c));
                out.push(format!("| {} |", cells.join(" | ")));
            }
        }
        out.push(String::new());
    }
    out.extend(["## Connections no journey explains".into(), String::new()]);
    if flows.unexplained.is_empty() {
        out.push("None.".into());
    }
    for c in &flows.unexplained {
        let protocol = match c.protocol.as_str() {
            "" => "no protocol stated",
            protocol => protocol,
        };
        out.push(format!(
            "- {} → {} ({})",
            cell(flows.label(&c.from)),
            cell(flows.label(&c.to)),
            cell(protocol)
        ));
    }
    out.push(String::new());
    out.join("\n")
}

/// The boxes of the parts a journey names. A part's area is the same on every journey's picture.
pub(super) fn boxes_of(arch: &Value, journey: &Journey, flows: &Flows) -> Vec<Boxed> {
    let nodes: HashMap<String, &Value> = listed(arch.get("nodes"))
        .into_iter()
        .map(|n| (id_of(n), n))
        .collect();
    let relationships = listed(arch.get("relationships"));
    let mut holder: HashMap<String, String> = HashMap::new();
    for r in &relationships {
        let held = holder_of(r);
        for member in listed(held.and_then(|h| h.get("nodes"))) {
            let container = held.map_or_else(String::new, |h| js::text(&h["container"]));
            holder.entry(js::text(member)).or_insert(container);
        }
    }
    let calls: Vec<(String, String)> = relationships
        .iter()
        .flat_map(|r| context::ends_of(r))
        .collect();
    let ours = |node: Option<&&Value>| {
        node.is_some_and(|n| !context::external(n) && n["node-type"] != "actor")
    };
    let area_of = |node: &Value| -> String {
        if let Some(area) = AREAS.into_iter().find(|a| node["area"] == *a) {
            return area.into();
        }
        let id = id_of(node);
        let area = if node["node-type"] == "actor" {
            "people"
        } else if !context::external(node) {
            "solution"
        } else if calls
            .iter()
            .any(|(from, to)| *from == id && ours(nodes.get(to)))
        {
            "inbound"
        } else {
            "outbound"
        };
        area.into()
    };
    // Its own status, else one that what holds it passes down.
    let passed_down = |node: &Value| {
        if let Some(own) = status_of(node.get("status")) {
            return Some(own);
        }
        let mut above = IndexSet::new();
        let mut next = holder.get(&id_of(node));
        while let Some(id) = next {
            if !above.insert(id.clone()) {
                break;
            }
            next = holder.get(id);
        }
        CARRIED.into_iter().find(|status| {
            above
                .iter()
                .any(|id| nodes.get(id).is_some_and(|n| n["status"] == *status))
        })
    };
    let named: IndexSet<&String> = journey
        .steps
        .iter()
        .flat_map(|s| [&s.from, &s.to])
        .flatten()
        .filter(|id| nodes.contains_key(*id))
        .collect();
    named
        .into_iter()
        .map(|id| {
            let node = nodes[id];
            let outside = context::external(node);
            let mut runtime = Map::new();
            if let Some(address) =
                context::runtime_of(node).and_then(|r| r.get("terraform-address"))
            {
                runtime.insert("terraform-address".into(), address.clone());
            }
            let marked = outside && node["node-type"] != "actor";
            runtime.insert("external".into(), marked.into());
            let mut drawn =
                json!({"node-type": node["node-type"], "metadata": [{"runtime": runtime}]});
            if let Some(icon) = node.get("icon") {
                drawn["icon"] = icon.clone();
            }
            let notes = node["notes"]
                .as_array()
                .filter(|all| all.iter().all(Value::is_string))
                .into_iter()
                .flatten()
                .map(js::text)
                .collect();
            Boxed {
                id: id.clone(),
                name: flows.label(id).to_string(),
                node: drawn,
                area: area_of(node),
                status: passed_down(node),
                group: holder
                    .get(id)
                    .and_then(|h| nodes.get(h))
                    .and_then(|n| n.get("name"))
                    .filter(|n| truthy(n))
                    .map(js::text),
                inside: None,
                notes,
                failed: false,
            }
        })
        .collect()
}

/// Numbers as written on a line, three or more in a row as a range.
pub(super) fn ranges(numbers: impl Iterator<Item = f64>) -> String {
    let mut sorted: Vec<f64> = numbers.collect();
    sorted.sort_by(f64::total_cmp);
    sorted.dedup();
    let mut runs: Vec<Vec<f64>> = Vec::new();
    for number in sorted {
        match runs.last_mut() {
            Some(run) if run.last() == Some(&(number - 1.0)) => run.push(number),
            _ => runs.push(vec![number]),
        }
    }
    runs.iter()
        .map(|run| match run.len() > 2 {
            true => format!(
                "{}–{}",
                js::number_text(run[0]),
                js::number_text(run[run.len() - 1])
            ),
            false => run
                .iter()
                .map(|n| js::number_text(*n))
                .collect::<Vec<_>>()
                .join(", "),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) fn worst<'a>(steps: impl Iterator<Item = &'a Step> + Clone) -> Option<&'static str> {
    if steps.clone().any(|s| s.result == Some("failed")) {
        return Some("failed");
    }
    let mut steps = steps;
    steps
        .any(|s| s.result == Some("to validate"))
        .then_some("unsure")
}

pub(super) struct Marks {
    pub warnings: Vec<(String, &'static str)>,
    /// The parts outlined as broken.
    pub failed: HashSet<String>,
}

/// What a picture of a journey must not hide, and which of its parts are outlined as broken.
pub(super) fn marks_of(flows: &Flows, journey: &Journey, shown: &HashSet<String>) -> Marks {
    let plural = |count: usize| if count > 1 { "s" } else { "" };
    let mut failed: HashSet<String> = journey
        .steps
        .iter()
        .filter(|s| s.result == Some("failed"))
        .flat_map(|s| [&s.from, &s.to])
        .flatten()
        .cloned()
        .collect();
    failed.extend(
        flows
            .errors
            .iter()
            .flatten()
            .filter_map(|e| e.as_str())
            .map(String::from),
    );
    let mut here: HashSet<&str> = shown.iter().map(String::as_str).collect();
    here.insert(&journey.id);
    here.extend(journey.steps.iter().filter_map(|s| s.id.as_deref()));
    // A finding about nothing is counted here where a step has no connection either.
    let nameless = journey.steps.iter().any(|s| s.id.is_none());
    let elsewhere = flows
        .errors
        .iter()
        .filter(|element| match element {
            Some(Value::String(id)) => !here.contains(id.as_str()),
            Some(Value::Null) => !nameless,
            _ => true,
        })
        .count();
    let drawn = |end: &Option<String>| end.as_ref().is_some_and(|id| shown.contains(id));
    let missing = journey
        .steps
        .iter()
        .filter(|s| !drawn(&s.from) || !drawn(&s.to))
        .count();
    let mut warnings: Vec<(String, &'static str)> = Vec::new();
    warnings.extend(journey.failed.iter().map(|why| (format!("✖ {why}"), RED)));
    warnings.extend(journey.unsure.iter().map(|why| (format!("? {why}"), AMBER)));
    if elsewhere > 0 {
        let said = format!(
            "✖ {elsewhere} error{} elsewhere in the design",
            plural(elsewhere)
        );
        warnings.push((said, RED));
    }
    if missing > 0 {
        let are = if missing > 1 { "are" } else { "is" };
        let said = format!(
            "? {missing} step{} of this journey {are} not drawn",
            plural(missing)
        );
        warnings.push((said, AMBER));
    }
    if !flows.ran {
        warnings.push(("Design not checked".into(), AMBER));
    }
    if !flows.repo_checks {
        warnings.push(("The repository was not checked".into(), GREY));
    }
    warnings.push((
        "✖ failed, ? to validate, ✔ met. A step with no mark has nothing checking it.".into(),
        GREY,
    ));
    Marks { warnings, failed }
}

pub(super) fn sign(result: &str) -> &'static str {
    match result {
        "failed" => "✖ failed",
        "to validate" => "? to validate",
        _ => "✔ met",
    }
}

/// What a step carries, said after its words.
pub(super) fn detail(step: &Step, status: impl Fn(&'static str) -> String) -> Vec<String> {
    let mut said = vec![match step.protocol.as_str() {
        "" => "no protocol stated".to_string(),
        protocol => protocol.to_string(),
    }];
    if !step.firewalls.is_empty() {
        said.push(format!("passes {}", step.firewalls.join(", ")));
    }
    said.extend(step.status.map(status));
    said.extend(step.result.map(|r| sign(r).to_string()));
    said
}

/// Each step in words, for under a picture that only numbers them.
pub(super) fn key_of(flows: &Flows, journey: &Journey) -> Vec<Item> {
    journey
        .steps
        .iter()
        .map(|s| {
            let words = format!(
                "{} → {}: {}",
                flows.part(&s.from),
                flows.part(&s.to),
                s.says
            );
            let more = detail(s, |status| status.replace('-', " ")).join(" · ");
            Item {
                n: js::number_text(s.n),
                colour: match s.result {
                    Some("failed") => Some(RED),
                    Some("to validate") => Some(AMBER),
                    _ => None,
                },
                rows: vec![(words, None), (more, Some(GREY))],
            }
        })
        .collect()
}

/// The steps of one line: the ends as its first step has them, which ends have a head, and the steps.
type Joined<'a> = (&'a String, &'a String, (bool, bool), Vec<&'a Step>);

/// A journey drawn as the context view is: the parts its steps name, each in its area, with the steps numbered on
/// the lines between them.
fn flow_context(arch: &Value, flows: &Flows, journey: &Journey) -> String {
    let mut boxes = boxes_of(arch, journey, flows);
    let shown: HashSet<String> = boxes.iter().map(|b| b.id.clone()).collect();
    let mut lines: IndexMap<[&String; 2], Joined> = IndexMap::new();
    for step in &journey.steps {
        let (Some(from), Some(to)) = (&step.from, &step.to) else {
            continue;
        };
        if !shown.contains(from) || !shown.contains(to) {
            continue;
        }
        let mut pair = [from, to];
        pair.sort();
        let (first, _, heads, steps) = lines
            .entry(pair)
            .or_insert_with(|| (from, to, (false, false), Vec::new()));
        match *first == from {
            true => heads.1 = true,
            false => heads.0 = true,
        }
        steps.push(step);
    }
    let marks = marks_of(flows, journey, &shown);
    for boxed in &mut boxes {
        boxed.failed = marks.failed.contains(&boxed.id);
    }
    let lines = lines
        .into_values()
        .enumerate()
        .map(|(i, (from, to, heads, steps))| Line {
            n: i + 1,
            label: Some(ranges(steps.iter().map(|s| s.n))),
            from: from.clone(),
            to: to.clone(),
            heads,
            result: worst(steps.iter().copied()),
            status: steps[0]
                .status
                .filter(|first| steps.iter().all(|s| s.status == Some(first))),
            entries: Vec::new(),
        })
        .collect();
    let model = context::Model {
        title: journey.name.clone(),
        boxes,
        lines,
        warnings: Some(marks.warnings),
        key: Some(key_of(flows, journey)),
        ..context::Model::default()
    };
    context_draw::draw(&model, &Options::default())
}

const LIST_TAG: &str = "tenet-flows";

const KINDS: [(&str, owned::Kind); 3] = [
    (
        "context",
        owned::Kind {
            infix: ".flow",
            separator: '.',
            tag: "tenet-flow",
        },
    ),
    (
        "steps",
        owned::Kind {
            infix: ".flow-steps",
            separator: '.',
            tag: "tenet-flow-steps",
        },
    ),
    (
        "zones",
        owned::Kind {
            infix: ".flow-zones",
            separator: '.',
            tag: "tenet-flow-zones",
        },
    ),
];

/// A character that can be part of a file's name. A journey of CALM's own list may have any id.
static NAMING: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::with_flags(r"^[\p{L}\p{M}\p{N}._-]$", "u").ok());

/// A file name made of a journey's id: what can name a file, and not too much of it.
fn file_key(id: &str) -> String {
    let naming = |c: char| {
        NAMING
            .as_ref()
            .is_some_and(|r| r.find(c.encode_utf8(&mut [0; 4])).is_some())
    };
    let mut kept = String::new();
    let mut replaced = false;
    for c in id.chars() {
        if naming(c) {
            kept.push(c);
            replaced = false;
        } else if !replaced {
            kept.push('-');
            replaced = true;
        }
    }
    let mut key = String::new();
    let mut length = 0;
    for c in kept.trim_start_matches('.').chars() {
        length += c.len_utf16();
        if length > 60 {
            break;
        }
        key.push(c);
    }
    match key.is_empty() {
        true => "journey".into(),
        false => key,
    }
}

fn list_marker(file: &Path) -> String {
    // Unlike the pictures' markers, today's writes a `-` as it is.
    let stem = owned::encoded(&owned::stem(file)).replace("%2D", "-");
    format!("<!-- {LIST_TAG} {stem} -->")
}

/// A picture of each journey in each style asked for, and the list of them. What is no longer asked for goes.
pub(super) fn write(file: &Path, checked: &Checked) -> Result<(), String> {
    let styles: Vec<&str> = listed(checked.arch.get("flow-style"))
        .into_iter()
        .filter_map(Value::as_str)
        .collect();
    let flows = (!styles.is_empty()).then(|| flow_model(checked));
    let journeys: Vec<&Journey> = flows.iter().flat_map(|f| &f.journeys).collect();
    let keys = owned::keys(journeys.iter().map(|j| file_key(&j.id)).collect());
    let mut failed = Ok(());
    for (style, kind) in &KINDS {
        let mut wanted = Vec::new();
        if let Some(flows) = &flows
            && styles.contains(style)
        {
            for (key, journey) in keys.iter().zip(&journeys) {
                let svg = match *style {
                    "context" => Some(flow_context(checked.arch, flows, journey)),
                    "steps" => Some(flow_steps::draw(checked.arch, flows, journey)),
                    _ => grid_draw::flow_zones(checked.arch, flows, journey),
                };
                wanted.extend(svg.map(|svg| (key.clone(), svg)));
            }
        }
        failed = failed.and(owned::write_set(file, kind, wanted));
    }
    let path = write::beside(file, ".flows.md");
    let marker = list_marker(file);
    let written = match flows.as_ref().filter(|f| !f.journeys.is_empty()) {
        None => match owned::there(&path, &marker) {
            true => owned::remove(&path),
            false => Ok(()),
        },
        Some(flows) if owned::ours(&path, &marker) => {
            write::named(&path, format!("{marker}\n{}", list(flows)).as_bytes())
        }
        Some(_) => Err(owned::left_alone(&path)),
    };
    failed.and(written)
}

/// The pictures say they are out of date; a list cannot, and an old result in it must not be read as this run's.
pub(super) fn stale(file: &Path, message: &str) -> Result<(), String> {
    for (_, kind) in &KINDS {
        owned::stale_set(file, kind, &[message.to_string()])?;
    }
    let path = write::beside(file, ".flows.md");
    let marker = list_marker(file);
    if !owned::there(&path, &marker) {
        return Ok(());
    }
    let text = format!(
        "{marker}\n# Out of date\n\nThe design could not be checked: {}\n",
        cell(message)
    );
    write::named(&path, text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_in_a_row_are_a_range() {
        let of = |n: &[f64]| ranges(n.iter().copied());
        assert_eq!(of(&[3.0, 1.0, 2.0, 2.0]), "1–3");
        assert_eq!(of(&[1.0, 2.0, 4.0]), "1, 2, 4");
        assert_eq!(of(&[1.5, 2.5, 3.5]), "1.5–3.5");
    }

    #[test]
    fn a_journey_id_cannot_leave_the_folder() {
        assert_eq!(file_key("../../etc"), "-..-etc");
        assert_eq!(file_key("..."), "journey");
        assert_eq!(file_key(&"ü".repeat(70)), "ü".repeat(60));
    }
}
