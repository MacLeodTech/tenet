//! What is inside what, and where the lines go between the drawings of each part: the five functions of
//! `tenet/vendor/calm-diagram.mjs` that `layout.mjs` calls, from architecture-as-code by FINOS under the Apache
//! License 2.0 (see NOTICE beside this file).

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde_json::Value;

use crate::design::{js, truthy};

#[derive(Debug, Clone)]
pub struct Edge {
    pub id: String,
    pub relationship: String,
    pub source: String,
    pub target: String,
    pub variant: String,
}

#[derive(Debug, Default)]
pub struct Plan {
    pub children_of: IndexMap<String, Vec<String>>,
    pub parents_of: IndexMap<String, Vec<String>>,
    pub fallback: Vec<Edge>,
}

/// A relationship in the flat form: its kind, and the two ends beside it.
fn flat(rel: &Value) -> Option<&str> {
    let kind = rel.get("relationship-type")?.as_str()?;
    (rel.get("source")?.is_string() && rel.get("destination")?.is_string()).then_some(kind)
}

fn variant(rel: &Value) -> &'static str {
    let kind = &rel["relationship-type"];
    ["connects", "composed-of", "interacts", "deployed-in"]
        .into_iter()
        .find(|name| kind.get(name).is_some())
        .unwrap_or("options")
}

/// The id a value names, if it names anything.
fn named(value: Option<&Value>) -> Option<String> {
    value.filter(|v| truthy(v)).map(js::text)
}

/// The members of a list that are ids.
fn members(value: Option<&Value>) -> Vec<String> {
    let list = value.and_then(Value::as_array);
    list.into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(String::from)
        .collect()
}

fn holding(rel: &Value) -> Option<&Value> {
    let kind = &rel["relationship-type"];
    ["composed-of", "deployed-in"]
        .into_iter()
        .filter_map(|name| kind.get(name))
        .find(|v| truthy(v))
}

fn fan_out(uid: &str, source: &str, targets: Vec<String>, variant: &str, into: &mut Vec<Edge>) {
    let single = targets.len() == 1;
    into.extend(targets.into_iter().enumerate().map(|(i, target)| Edge {
        id: if single {
            uid.into()
        } else {
            format!("{uid}__{i}")
        },
        relationship: uid.into(),
        source: source.into(),
        target,
        variant: variant.into(),
    }));
}

/// The lines a relationship draws.
pub fn edges(rel: &Value, into: &mut Vec<Edge>) {
    let uid = rel.get("unique-id").map_or_else(String::new, js::text);
    let one =
        |source: Option<String>, target: Option<String>, variant: &str, into: &mut Vec<Edge>| {
            if let (Some(source), Some(target)) = (source, target) {
                into.push(Edge {
                    id: uid.clone(),
                    relationship: uid.clone(),
                    source,
                    target,
                    variant: variant.into(),
                });
            }
        };
    if let Some(kind) = flat(rel) {
        return one(
            named(rel.get("source")),
            named(rel.get("destination")),
            kind,
            into,
        );
    }
    let kind = &rel["relationship-type"];
    match variant(rel) {
        "connects" => {
            let end = |name| named(kind["connects"].get(name).and_then(|e| e.get("node")));
            one(end("source"), end("destination"), "connects", into);
        }
        "interacts" => {
            if let Some(actor) = named(kind["interacts"].get("actor")) {
                let targets = members(kind["interacts"].get("nodes"));
                fan_out(&uid, &actor, targets, "interacts", into);
            }
        }
        held @ ("composed-of" | "deployed-in") => {
            let Some(holding) = holding(rel) else { return };
            if let Some(container) = named(holding.get("container")) {
                let targets = members(holding.get("nodes"));
                fan_out(&uid, &container, targets, held, into);
            }
        }
        _ => {}
    }
}

pub fn is_nested(rel: &Value) -> bool {
    flat(rel).is_none() && matches!(variant(rel), "composed-of" | "deployed-in")
}

fn has_ancestor(parents_of: &IndexMap<String, Vec<String>>, start: &str, target: &str) -> bool {
    let mut stack: Vec<&str> = parents_of
        .get(start)
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    let mut seen = HashSet::new();
    while let Some(current) = stack.pop() {
        if current == target {
            return true;
        }
        if seen.insert(current) {
            stack.extend(
                parents_of
                    .get(current)
                    .into_iter()
                    .flatten()
                    .map(String::as_str),
            );
        }
    }
    false
}

/// Which parts hold which. With `shared` off, each part is held by one group only.
pub fn plan(relationships: &[Value], known: &HashSet<String>, shared: bool) -> Plan {
    let mut plan = Plan::default();
    for rel in relationships.iter().filter(|r| is_nested(r)) {
        let Some(holding) = holding(rel) else {
            continue;
        };
        let Some(container) = named(holding.get("container")) else {
            continue;
        };
        let mut rejected = Vec::new();
        for member in members(holding.get("nodes")) {
            let parents = plan.parents_of.get(&member).map_or(&[][..], Vec::as_slice);
            if parents.contains(&container) {
                continue;
            }
            if known.contains(&container)
                && known.contains(&member)
                && member != container
                && (shared || parents.is_empty())
                && !has_ancestor(&plan.parents_of, &container, &member)
            {
                plan.children_of
                    .entry(container.clone())
                    .or_default()
                    .push(member.clone());
                plan.parents_of
                    .entry(member)
                    .or_default()
                    .push(container.clone());
            } else {
                rejected.push(member);
            }
        }
        let uid = rel.get("unique-id").map_or_else(String::new, js::text);
        fan_out(&uid, &container, rejected, variant(rel), &mut plan.fallback);
    }
    // A part held by a group and by a group inside that one is drawn in the inner one only.
    let ids: Vec<String> = plan.parents_of.keys().cloned().collect();
    for member in ids {
        let parents = plan.parents_of[&member].clone();
        let (redundant, kept): (Vec<String>, Vec<String>) =
            parents.iter().cloned().partition(|p| {
                parents
                    .iter()
                    .any(|q| q != p && has_ancestor(&plan.parents_of, q, p))
            });
        if redundant.is_empty() {
            continue;
        }
        plan.parents_of.insert(member.clone(), kept);
        for parent in redundant {
            if let Some(children) = plan.children_of.get_mut(&parent) {
                children.retain(|c| *c != member);
            }
        }
    }
    plan
}

/// Moves each line from a part to its drawings: a part in two groups has one in each.
pub fn expand(
    edges: &[Edge],
    instances: &HashMap<String, Vec<String>>,
    ancestors_of: &HashMap<String, Vec<String>>,
) -> Vec<Edge> {
    let mut taken: HashSet<String> = edges.iter().map(|e| e.id.clone()).collect();
    let ancestors = |id: &str| ancestors_of.get(id).map_or(&[][..], Vec::as_slice);
    let mut out = Vec::new();
    for edge in edges {
        let drawn = |id: &String| {
            instances
                .get(id)
                .cloned()
                .unwrap_or_else(|| vec![id.clone()])
        };
        let (sources, targets) = (drawn(&edge.source), drawn(&edge.target));
        if sources.len() == 1 && targets.len() == 1 {
            out.push(Edge {
                source: sources[0].clone(),
                target: targets[0].clone(),
                ..edge.clone()
            });
            continue;
        }
        let drawings: Vec<&String> = sources.iter().chain(&targets).collect();
        let everywhere: HashSet<&String> = ancestors(drawings[0])
            .iter()
            .filter(|x| drawings.iter().all(|d| ancestors(d).contains(x)))
            .collect();
        let score = |a: &str, b: &str| {
            let of_b: HashSet<&String> = ancestors(b).iter().collect();
            ancestors(a)
                .iter()
                .filter(|x| of_b.contains(x) && !everywhere.contains(x))
                .count()
        };
        let pairs: Vec<(&String, &String, usize)> = sources
            .iter()
            .flat_map(|s| targets.iter().map(move |t| (s, t)))
            .map(|(s, t)| (s, t, score(s, t)))
            .collect();
        let mut kept: Vec<_> = pairs
            .iter()
            .filter(|(s, t, _)| ancestors(t).contains(s) || ancestors(s).contains(t))
            .copied()
            .collect();
        if kept.is_empty() && (sources.len() == 1 || targets.len() == 1) {
            kept = pairs.clone();
        } else if kept.is_empty() {
            let mut best_for_source: HashMap<&String, usize> = HashMap::new();
            let mut best_for_target: HashMap<&String, usize> = HashMap::new();
            for &(s, t, n) in &pairs {
                let best = best_for_source.entry(s).or_default();
                *best = n.max(*best);
                let best = best_for_target.entry(t).or_default();
                *best = n.max(*best);
            }
            let mut linked = HashSet::new();
            for &(s, t, n) in &pairs {
                if n == 0 || n != best_for_source[s] || n != best_for_target[t] {
                    continue;
                }
                if linked.contains(s) && linked.contains(t) {
                    continue;
                }
                linked.insert(s);
                linked.insert(t);
                kept.push((s, t, n));
            }
        }
        if kept.is_empty() {
            kept.extend(
                pairs
                    .iter()
                    .find(|(s, t, _)| **s == edge.source && **t == edge.target),
            );
        }
        for (i, (source, target, _)) in kept.into_iter().enumerate() {
            let mut id = edge.id.clone();
            if i > 0 {
                let base = format!("{}__copy{i}", edge.id);
                id = base.clone();
                let mut n = 2;
                while !taken.insert(id.clone()) {
                    id = format!("{base}_{n}");
                    n += 1;
                }
            }
            out.push(Edge {
                id,
                source: source.clone(),
                target: target.clone(),
                ..edge.clone()
            });
        }
    }
    out
}
