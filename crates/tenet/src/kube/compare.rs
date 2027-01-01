//! The comparison of `tools/kube.py`: rendered manifests against a design, for `drift`.

use super::policy::{self, Direction};
use super::{Inventory, Workload, label, matches, same_namespace, selected};
use crate::drift::Kind;
use crate::enforce::compose::runtime;
use crate::enforce::exposure::inside;
use crate::py::{self, truthy};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::hash::Hash;

/// (kind, element, message)
pub type Found = (Kind, Value, String);

/// What a part says it is deployed as; nothing where it says nothing.
fn said<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    runtime(node).and_then(|r| r.get(key))
}

/// The parts of each workload, by its label.
type Holders<'a> = HashMap<String, Vec<&'a Value>>;

/// Each item once, where it first came.
fn once<T: Clone + Hash + Eq>(items: Vec<T>) -> Vec<T> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect()
}

/// A list of each key, keys where first seen.
struct Grouped<K, V> {
    lists: Vec<(K, Vec<V>)>,
    at: HashMap<K, usize>,
}

impl<K: Clone + Hash + Eq, V> Grouped<K, V> {
    fn new() -> Self {
        Grouped {
            lists: Vec::new(),
            at: HashMap::new(),
        }
    }

    fn of(&mut self, key: K) -> &mut Vec<V> {
        let at = *self.at.entry(key.clone()).or_insert_with(|| {
            self.lists.push((key, Vec::new()));
            self.lists.len() - 1
        });
        &mut self.lists[at].1
    }
}

fn any_of(parts: &[&Value], entries: &[&Value]) -> bool {
    parts
        .iter()
        .any(|p| entries.iter().any(|e| py::equal(p, e)))
}

/// A shown property of a pod: its name, what is said of a pod that has it.
const PROPERTIES: [(&str, &str); 3] = [
    ("privileged", "runs a privileged container"),
    ("host-network", "uses the node's network"),
    ("mounts-docker-socket", "mounts the Docker socket"),
];

fn shows(workload: &Workload, property: &str) -> bool {
    match property {
        "privileged" => workload.privileged,
        "host-network" => workload.host_network,
        _ => workload.mounts_docker_socket,
    }
}

/// `entries` are the parts actors connect to; `expected`, the kinds of part that must be there.
pub fn compare(
    arch: &Value,
    nodes: &[Value],
    inventory: &Inventory,
    entries: &[&Value],
    expected: &[&str],
) -> Result<Vec<Found>, String> {
    let mut found = Vec::new();
    let mut holders = Holders::new();
    // The last node of an id stands for it.
    let mut by_id: Vec<(&Value, &Value)> = Vec::new();
    for node in nodes {
        let id = node.get("unique-id").ok_or("a node has no unique-id")?;
        match by_id.iter_mut().find(|(other, _)| py::equal(other, id)) {
            Some(entry) => entry.1 = node,
            None => by_id.push((id, node)),
        }
    }
    let node_of = |id: &Value| {
        by_id
            .iter()
            .find(|(other, _)| py::equal(other, id))
            .map_or(&Value::Null, |(_, node)| node)
    };
    for &(id, node) in &by_id {
        if said(node, "external").is_some_and(truthy) {
            continue;
        }
        let named = py::string(id);
        let declared = said(node, "kubernetes-workload");
        let given = declared.unwrap_or(id);
        let wanted = match given {
            Value::Array(items) => items.as_slice(),
            one => std::slice::from_ref(one),
        };
        let mine: Vec<&Workload> = inventory
            .workloads
            .iter()
            .filter(|w| wanted.iter().any(|g| matches(w, g)))
            .collect();
        if mine.is_empty() {
            let elsewhere = [
                ("terraform-address", "Terraform"),
                ("compose-service", "Compose"),
            ]
            .into_iter()
            .find(|(key, _)| said(node, key).is_some());
            let expected = node["node-type"]
                .as_str()
                .is_some_and(|t| expected.contains(&t));
            match elsewhere {
                Some((_, by)) if declared.is_none() => found.push((
                    Kind::Skipped,
                    id.clone(),
                    format!("node '{named}' is deployed by {by}, so it was not compared"),
                )),
                _ if declared.is_some()
                    || expected
                    || runtime(node).is_some_and(|r| !r.is_empty()) =>
                {
                    found.push((
                        Kind::Missing,
                        id.clone(),
                        format!("node '{named}' maps to {}, not deployed", py::repr(given)),
                    ));
                }
                _ => {}
            }
            continue;
        }
        for missing in wanted
            .iter()
            .filter(|g| !mine.iter().any(|w| matches(w, g)))
        {
            found.push((
                Kind::Missing,
                id.clone(),
                format!("node '{named}' maps to {}, not deployed", py::repr(missing)),
            ));
        }
        for workload in &mine {
            // Once for each part, however often the files name the workload.
            let parts = holders.entry(label(workload)).or_default();
            if !parts.last().is_some_and(|last| std::ptr::eq(*last, id)) {
                parts.push(id);
            }
        }
        for (property, _) in PROPERTIES {
            let Some(want) = said(node, property) else {
                continue;
            };
            let differing: Vec<&&Workload> = mine
                .iter()
                .filter(|w| !py::equal(&Value::Bool(shows(w, property)), want))
                .collect();
            // Declared true, one of the part's workloads having it is enough.
            if *want == Value::Bool(true) && differing.len() < mine.len() {
                continue;
            }
            for workload in differing {
                let have = if shows(workload, property) {
                    "True"
                } else {
                    "False"
                };
                found.push((
                    Kind::Drift,
                    id.clone(),
                    format!(
                        "node '{named}' ({}): {property} is {have} deployed, model says {}",
                        label(workload),
                        py::repr(want)
                    ),
                ));
            }
        }
    }
    let parts_of =
        |workload: &Workload| holders.get(&label(workload)).map_or(&[][..], Vec::as_slice);
    let first = |parts: &[&Value]| parts.first().map_or(Value::Null, |p| (*p).clone());
    for workload in &inventory.workloads {
        let name = label(workload);
        let parts = parts_of(workload);
        if parts.is_empty() {
            found.push((
                Kind::Unmodelled,
                Value::Null,
                format!("{name} is deployed but not in the architecture"),
            ));
        }
        for (property, what) in PROPERTIES {
            if shows(workload, property)
                && !parts.iter().any(|p| said(node_of(p), property).is_some())
            {
                found.push((
                    Kind::Drift,
                    first(parts),
                    format!(
                        "{name} {what}; if that is meant, set runtime.{property}: true on its part"
                    ),
                ));
            }
        }
    }
    let (reached, lost) = ways_in(inventory);
    let mut why = Grouped::new();
    for (workload, how) in reached {
        why.of(label(workload)).push(how);
    }
    for (name, hows) in why.lists {
        let parts = holders.get(&name).map_or(&[][..], Vec::as_slice);
        if any_of(parts, entries) {
            continue;
        }
        let subject = parts
            .first()
            .map_or(name.clone(), |p| format!("'{}'", py::string(p)));
        found.push((
            Kind::Path,
            first(parts),
            format!(
                "{subject} is reachable from outside the cluster ({}), but no actor connects to it",
                once(hows).join("; ")
            ),
        ));
    }
    found.extend(between(arch, inventory, &holders));
    found.extend(sources(arch, nodes, inventory, &holders, entries)?);
    let skipped = |text: String| (Kind::Skipped, Value::Null, text);
    found.extend(
        lost.into_iter()
            .map(|text| skipped(format!("{text}, so it could not be followed"))),
    );
    found.extend(inventory.unread.iter().map(|route| {
        skipped(format!(
            "{route} is not read, so what it exposes is not judged"
        ))
    }));
    found.extend(inventory.unjudged.iter().map(|one| {
        skipped(format!(
            "{one} is not read, so what it allows is not judged"
        ))
    }));
    Ok(found)
}

/// ([(workload, why it is reachable from outside)], [what could not be followed]).
fn ways_in(inventory: &Inventory) -> (Vec<(&Workload, String)>, Vec<String>) {
    let mut open: Vec<_> = inventory
        .services
        .iter()
        .filter_map(|s| Some((format!("Service {} {}", s.name, s.ways.first()?.0), s)))
        .collect();
    let mut lost = Vec::new();
    for backend in &inventory.backends {
        let (source, target) = (&backend.source, &backend.target);
        let mine: Vec<_> = inventory
            .services
            .iter()
            .filter(|s| {
                s.name == *target
                    && same_namespace(s.namespace.as_ref(), backend.namespace.as_ref())
            })
            .collect();
        if mine.is_empty() {
            lost.push(format!(
                "{source} leads to Service {target}, which is not in these files"
            ));
        }
        open.extend(
            mine.into_iter()
                .map(|s| (format!("{source} leads to Service {target}"), s)),
        );
    }
    let mut reached = Vec::new();
    for (why, service) in open {
        let mine = selected(inventory, service);
        if mine.is_empty() {
            lost.push(format!(
                "{why}, but no workload here has the labels it selects"
            ));
        }
        reached.extend(mine.into_iter().map(|w| (w, why.clone())));
    }
    for workload in &inventory.workloads {
        for port in &workload.host_ports {
            reached.push((workload, format!("a container has hostPort {port}")));
        }
    }
    (reached, once(lost))
}

/// Access between parts that a NetworkPolicy names and the design does not have.
fn between(arch: &Value, inventory: &Inventory, holders: &Holders) -> Vec<Found> {
    // Every pair of workloads is looked at, so nothing here is searched for along a list.
    let edges: HashSet<(String, String)> = arch["relationships"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|r| &r["relationship-type"]["connects"])
        .filter(|c| truthy(c))
        .map(|c| {
            let end = |side: &str| py::hashed(&c[side]["node"]);
            (end("source"), end("destination"))
        })
        .collect();
    let (policies, namespaces) = (&inventory.policies, &inventory.namespaces);
    // (workload, its parts, those parts as they are looked up)
    let mapped: Vec<(&Workload, &[&Value], Vec<String>)> = inventory
        .workloads
        .iter()
        .filter_map(|w| {
            let parts = holders.get(&label(w))?.as_slice();
            Some((w, parts, parts.iter().map(|p| py::hashed(p)).collect()))
        })
        .collect();
    let mut extra: Grouped<(&Value, &Value), String> = Grouped::new();
    let (mut unsure, mut doubted) = (Vec::new(), HashSet::new());
    let mut seen = policy::Seen::new();
    for (source, sources, from) in &mapped {
        for (destination, destinations, to) in &mapped {
            // One edge is reused, so that a pair costs no new text.
            let mut edge = (String::new(), String::new());
            let mut modelled = || {
                from.iter().any(|a| {
                    edge.0.clone_from(a);
                    to.iter().any(|b| {
                        edge.1.clone_from(b);
                        edges.contains(&edge)
                    })
                })
            };
            if from.iter().any(|a| to.contains(a)) || modelled() {
                continue;
            }
            let (by, untold) =
                policy::reaches(source, destination, policies, namespaces, &mut seen);
            let pair = (sources[0], destinations[0]);
            if !by.is_empty() {
                let named = extra.of(pair);
                for policy in by {
                    if !named.contains(&policy) {
                        named.push(policy);
                    }
                }
            } else if untold && doubted.insert(pair) {
                unsure.push(pair);
            }
        }
    }
    unsure.retain(|pair| !extra.at.contains_key(pair));
    unsure.sort_by_key(|(a, b)| (py::string(a), py::string(b)));
    let mut found = Vec::new();
    for ((a, b), by) in extra.lists {
        let (one, two) = (py::string(a), py::string(b));
        found.push((
            Kind::Path,
            a.clone(),
            format!(
                "'{one}' can reach '{two}' (NetworkPolicy {}), but the model has no connection {one} -> {two}",
                by.join(", ")
            ),
        ));
    }
    for (a, b) in unsure {
        found.push((
            Kind::Skipped,
            Value::Null,
            format!(
                "whether a NetworkPolicy lets '{}' reach '{}' could not be told from these files",
                py::string(a),
                py::string(b)
            ),
        ));
    }
    let anyone: Vec<String> = mapped
        .iter()
        .filter(|(w, _, _)| policy::unlimited(w, policies, &mut seen))
        .flat_map(|(_, parts, _)| parts.iter().map(|p| py::string(p)))
        .collect();
    if !anyone.is_empty() {
        found.push((
            Kind::Skipped,
            Value::Null,
            format!(
                "no NetworkPolicy limits these to named sources, so any pod may reach them and connections to them were not compared: {}",
                once(anyone).join(", ")
            ),
        ));
    }
    found
}

/// What lets more in to a part no actor connects to than the part says it admits.
fn sources(
    arch: &Value,
    nodes: &[Value],
    inventory: &Inventory,
    holders: &Holders,
    entries: &[&Value],
) -> Result<Vec<Found>, String> {
    let none = Map::new();
    let mut listed: HashMap<String, Vec<&Value>> = HashMap::new();
    for node in nodes {
        let Some(given) = runtime(node).unwrap_or(&none).get("allowed-sources") else {
            continue;
        };
        // And what it holds.
        let id = &node["unique-id"];
        for part in std::iter::once(id).chain(inside(arch, id)?) {
            listed.entry(py::hashed(part)).or_default().push(given);
        }
    }
    let policies = &inventory.policies;
    let (mut found, mut unlisted, mut aside) = (Vec::new(), Vec::new(), Vec::new());
    let mut seen = policy::Seen::new();
    for workload in &inventory.workloads {
        let parts = holders.get(&label(workload)).map_or(&[][..], Vec::as_slice);
        if parts.is_empty() || any_of(parts, entries) {
            continue;
        }
        let (part, named_part) = (parts[0], py::string(parts[0]));
        let mine: Vec<&Value> = parts
            .iter()
            .filter_map(|p| listed.get(&py::hashed(p)))
            .flatten()
            .copied()
            .collect();
        let mut allowed = None;
        if !mine.is_empty() {
            let read: Option<Vec<_>> = mine.iter().map(|x| policy::networks(x)).collect();
            let Some(read) = read else {
                found.push((
                    Kind::Path,
                    part.clone(),
                    format!(
                        "node '{named_part}': runtime.allowed-sources is not a list of IP ranges"
                    ),
                ));
                continue;
            };
            allowed = Some(read.concat());
        }
        let rules = policy::ingress_rules(workload, policies, &mut seen);
        if allowed.is_some()
            && policy::policies_on(workload, policies, Direction::Ingress, &mut seen).is_empty()
        {
            let said = format!(
                "{named_part} ({}) lists the sources it allows, but no NetworkPolicy",
                label(workload)
            );
            // A policy that is not read may be the one that limits it: say so rather than fail.
            found.push(match inventory.unjudged.is_empty() {
                false => (
                    Kind::Skipped,
                    Value::Null,
                    format!("{said} that is read limits who may call it"),
                ),
                true => (
                    Kind::Path,
                    part.clone(),
                    format!("{said} limits who may call it"),
                ),
            });
        }
        let (mut opened, mut apart) = policy::open_beside(&rules);
        // Where the sources are listed, another port is not another matter.
        if allowed.is_some() {
            opened.append(&mut apart);
            opened = once(opened);
        }
        let names = allowed.is_some() || rules.iter().any(|(_, r)| policy::names_a_source(r));
        if names && !opened.is_empty() {
            let whom = match policy::only_its_namespace(&rules) {
                true => "any pod in its namespace",
                false => "any pod or address",
            };
            found.push((
                Kind::Path,
                part.clone(),
                format!(
                    "'{named_part}' names who may call it, and NetworkPolicy {} also lets {whom} in",
                    opened.join(", ")
                ),
            ));
        }
        if names && !apart.is_empty() {
            aside.push(format!("{named_part} (NetworkPolicy {})", apart.join(", ")));
        }
        for (name, written, admitted) in policy::ranges(&rules) {
            if policy::everywhere(&Value::from(written.as_str())) && !opened.is_empty() {
                continue;
            }
            match &allowed {
                None => unlisted.push(format!("{named_part} ({written})")),
                Some(allowed) if policy::outside(admitted.as_deref(), allowed) => found.push((
                    Kind::Path,
                    part.clone(),
                    format!(
                        "'{named_part}' admits {written} (NetworkPolicy {name}), which its runtime.allowed-sources does not cover"
                    ),
                )),
                Some(_) => {}
            }
        }
    }
    if !unlisted.is_empty() {
        found.push((
            Kind::Skipped,
            Value::Null,
            format!(
                "these admit IP ranges and have no runtime.allowed-sources, so how wide they are was not judged: {}",
                once(unlisted).join(", ")
            ),
        ));
    }
    if !aside.is_empty() {
        found.push((
            Kind::Skipped,
            Value::Null,
            format!(
                "open to anyone on ports that no rule naming a source lists, which was not judged: {}",
                once(aside).join(", ")
            ),
        ));
    }
    let mut kept: Vec<Found> = Vec::new();
    for one in found {
        if !kept.contains(&one) {
            kept.push(one);
        }
    }
    Ok(kept)
}
