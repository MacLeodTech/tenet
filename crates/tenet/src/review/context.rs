//! What the context view shows of a design, with nothing placed yet (`contextModel` of `context.mjs`).

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::design::context::{STATUSES, group_boxes, holder_of};
use crate::design::{js, listed, truthy, zones};

/// The first of these that either end has is the line's.
pub(super) const CARRIED: [&str; 4] = ["retiring", "planned", "transitional", "new"];

pub(super) type Counted = Vec<(&'static str, usize)>;

pub(super) struct Boxed {
    pub id: String,
    pub name: String,
    /// What says what to draw it as.
    pub node: Value,
    pub area: String,
    pub status: Option<&'static str>,
    pub group: Option<String>,
    pub inside: Option<Counted>,
    pub notes: Vec<String>,
    pub failed: bool,
}

#[derive(Clone)]
pub(super) struct Entry {
    pub says: String,
    pub from: String,
    pub to: String,
    pub status: Option<&'static str>,
}

pub(super) struct Line {
    pub n: usize,
    /// What the line carries when it is not its number.
    pub label: Option<String>,
    pub from: String,
    pub to: String,
    /// Which ends have an arrowhead: at `from`, and at `to`.
    pub heads: (bool, bool),
    pub status: Option<&'static str>,
    /// `failed` or `unsure`, for a journey.
    pub result: Option<&'static str>,
    pub entries: Vec<Entry>,
}

/// One item of the key under a picture.
pub(super) struct Item {
    pub n: String,
    pub colour: Option<&'static str>,
    pub rows: Vec<(String, Option<&'static str>)>,
}

#[derive(Default)]
pub(super) struct Model {
    pub title: String,
    pub banner: Option<String>,
    pub boxes: Vec<Boxed>,
    pub lines: Vec<Line>,
    pub inner: Option<Counted>,
    pub walls: Option<Counted>,
    pub errors: usize,
    pub unverified: usize,
    /// Said in place of the usual warnings and key, by a journey.
    pub warnings: Option<Vec<(String, &'static str)>>,
    pub key: Option<Vec<Item>>,
}

pub(super) fn status_of(value: Option<&Value>) -> Option<&'static str> {
    let text = value?.as_str()?;
    STATUSES.into_iter().find(|s| *s == text)
}

fn id_of(node: &Value) -> String {
    js::text(&node["unique-id"])
}

/// The first `runtime` a part's metadata has.
pub(super) fn runtime_of(node: &Value) -> Option<&Map<String, Value>> {
    listed(node.get("metadata"))
        .into_iter()
        .find_map(|m| m.get("runtime")?.as_object())
}

pub(super) fn external(node: &Value) -> bool {
    runtime_of(node).and_then(|r| r.get("external")) == Some(&Value::Bool(true))
        || node["zone"] == "internet"
        || node["zone"] == "external"
}

/// The pairs a connection joins.
pub(super) fn ends_of(relationship: &Value) -> Vec<(String, String)> {
    let kind = &relationship["relationship-type"];
    if let Some(c) = kind.get("connects").filter(|c| truthy(c)) {
        let end = |name: &str| js::text(&c[name]["node"]);
        return vec![(end("source"), end("destination"))];
    }
    match kind.get("interacts").filter(|i| truthy(i)) {
        Some(i) => listed(i.get("nodes"))
            .into_iter()
            .map(|node| (js::text(&i["actor"]), js::text(node)))
            .collect(),
        None => Vec::new(),
    }
}

/// How many have each status, in the order of the statuses, or nothing.
fn counted<'a>(statuses: impl Iterator<Item = &'a Value>) -> Option<Counted> {
    let mut counts = [0; STATUSES.len()];
    for status in statuses {
        if let Some(at) = STATUSES.iter().position(|s| status == s) {
            counts[at] += 1;
        }
    }
    let found: Counted = STATUSES
        .into_iter()
        .zip(counts)
        .filter(|(_, n)| *n > 0)
        .collect();
    (!found.is_empty()).then_some(found)
}

/// The parts of a design that each part holds it directly.
pub(super) fn holders_of(arch: &Value) -> HashMap<String, Vec<String>> {
    let mut holders: HashMap<String, Vec<String>> = HashMap::new();
    for relationship in listed(arch.get("relationships")) {
        let holder = holder_of(relationship);
        for member in listed(holder.and_then(|h| h.get("nodes"))) {
            let container = holder.map_or_else(String::new, |h| js::text(&h["container"]));
            holders.entry(js::text(member)).or_default().push(container);
        }
    }
    holders
}

pub(super) fn model(
    arch: &Value,
    findings: &[Value],
    blocks: &[(String, String)],
) -> Result<Model, String> {
    let blocks: HashMap<String, String> = blocks.iter().cloned().collect();
    let groups = group_boxes(arch, &blocks).map_err(|(why, _)| why)?;
    let mut box_of: HashMap<String, usize> = HashMap::new();
    for (i, group) in groups.iter().enumerate() {
        let holders = group.uses.iter().map(|u| u.node);
        let members = group.uses.iter().flat_map(|u| u.members.iter().copied());
        for node in holders.chain(members) {
            box_of.insert(id_of(node), i);
        }
    }
    let relationships = listed(arch.get("relationships"));
    let holds: HashSet<String> = relationships
        .iter()
        .filter_map(|r| holder_of(r))
        .map(|h| js::text(&h["container"]))
        .collect();
    let outside: Vec<bool> = groups
        .iter()
        .map(|g| {
            let leaves: Vec<&Value> = g
                .uses
                .iter()
                .flat_map(|u| u.members.iter().copied())
                .filter(|m| !holds.contains(&id_of(m)))
                .collect();
            g.uses.iter().all(|u| external(u.node))
                || (!leaves.is_empty() && leaves.iter().all(|m| external(m)))
        })
        .collect();
    let person: Vec<bool> = groups
        .iter()
        .map(|g| g.uses.iter().all(|u| u.node["node-type"] == "actor"))
        .collect();
    let connections: Vec<(&Value, usize, usize, (String, String))> = relationships
        .iter()
        .flat_map(|&r| ends_of(r).into_iter().map(move |ends| (r, ends)))
        .filter_map(|(r, ends)| Some((r, *box_of.get(&ends.0)?, *box_of.get(&ends.1)?, ends)))
        .collect();
    let area_of = |i: usize| {
        if let Some(area) = groups[i].area.filter(|a| !a.is_null()) {
            return js::text(area);
        }
        let calls_in = || {
            connections
                .iter()
                .any(|(_, from, to, _)| *from == i && *to != i && !outside[*to] && !person[*to])
        };
        let area = if person[i] {
            "people"
        } else if !outside[i] {
            "solution"
        } else if calls_in() {
            "inbound"
        } else {
            "outbound"
        };
        area.to_string()
    };

    let nodes: HashMap<String, &Value> = listed(arch.get("nodes"))
        .into_iter()
        .map(|n| (id_of(n), n))
        .collect();
    let holders = holders_of(arch);
    // A part and whatever holds it: a connection to a part of something retiring is retiring too.
    let statuses_of = |id: &str| -> Vec<&Value> {
        let mut seen = HashSet::new();
        let mut waiting = vec![id.to_string()];
        let mut found = Vec::new();
        while let Some(next) = waiting.pop() {
            let Some(node) = nodes.get(&next) else {
                continue;
            };
            if !seen.insert(next.clone()) {
                continue;
            }
            found.extend(node.get("status"));
            waiting.extend(holders.get(&next).into_iter().flatten().cloned());
        }
        found
    };

    let failing: HashSet<&str> = findings
        .iter()
        .filter(|f| f["severity"] == "error")
        .filter_map(|f| f["element"].as_str())
        .collect();
    let mut failed = HashSet::new();
    for r in &relationships {
        if r["unique-id"]
            .as_str()
            .is_some_and(|id| failing.contains(id))
        {
            let ends = match holder_of(r) {
                Some(holder) => vec![js::text(&holder["container"])],
                None => ends_of(r).into_iter().flat_map(|(a, b)| [a, b]).collect(),
            };
            failed.extend(ends.iter().filter_map(|end| box_of.get(end).copied()));
        }
    }

    let mut boxes: Vec<Boxed> = Vec::new();
    for (i, group) in groups.iter().enumerate() {
        let holders: Vec<&Value> = group.uses.iter().map(|u| u.node).collect();
        let first_status = holders[0].get("status");
        let status = match holders.iter().all(|n| n.get("status") == first_status) {
            true => status_of(first_status),
            false => None,
        };
        // A part of one block is one part, however many environments it is in.
        let mut parts: IndexMap<(String, String), Value> = IndexMap::new();
        for used in &group.uses {
            let differs = |node: &Value| {
                node.get("status")
                    .filter(|s| status.is_none_or(|own| *s != own))
                    .cloned()
            };
            if let Some(found) = differs(used.node) {
                parts.insert((String::new(), js::text(&found)), found);
            }
            let prefix = format!("{}.", id_of(used.node));
            for member in &used.within {
                if let Some(found) = differs(member) {
                    let id = id_of(member);
                    let own = id.strip_prefix(&prefix).unwrap_or(&id).to_string();
                    parts.insert((own, js::text(&found)), found);
                }
            }
        }
        // As much of the first of a box's parts as says what to draw it as. A person is not marked outside.
        let first = holders[0];
        let person_first = first["node-type"] == "actor";
        let mut runtime = Map::new();
        if let Some(address) = runtime_of(first).and_then(|r| r.get("terraform-address")) {
            runtime.insert("terraform-address".into(), address.clone());
        }
        runtime.insert("external".into(), (outside[i] && !person_first).into());
        let mut node = json!({"node-type": first["node-type"], "metadata": [{"runtime": runtime}]});
        if let Some(icon) = first.get("icon") {
            node["icon"] = icon.clone();
        }
        let mut notes: Vec<String> = Vec::new();
        for note in holders.iter().flat_map(|n| listed(n.get("notes"))) {
            let note = js::text(note);
            if !notes.contains(&note) {
                notes.push(note);
            }
        }
        let every = || {
            let within = group.uses.iter().flat_map(|u| u.within.iter().copied());
            holders.iter().copied().chain(within)
        };
        boxes.push(Boxed {
            id: group.id.clone(),
            name: js::text(&group.name),
            node,
            area: area_of(i),
            status,
            group: None,
            inside: counted(parts.values()),
            notes,
            failed: failed.contains(&i) || every().any(|n| failing.contains(id_of(n).as_str())),
        });
    }

    // Two boxes of one name, such as two uses of a block, could not be told apart on the page or in the key.
    let mut named: HashMap<String, usize> = HashMap::new();
    for boxed in &boxes {
        *named.entry(boxed.name.clone()).or_default() += 1;
    }
    for boxed in &mut boxes {
        if named[&boxed.name] > 1 {
            boxed.name = format!("{} ({})", boxed.name, boxed.id);
        }
    }

    let mut lines: IndexMap<[String; 2], (Line, Vec<Option<&'static str>>)> = IndexMap::new();
    let mut inner: Vec<&Value> = Vec::new();
    for (r, from, to, ends) in &connections {
        if from == to {
            inner.extend(r.get("status"));
            continue;
        }
        let (from, to) = (&groups[*from].id, &groups[*to].id);
        let mut key = [from.clone(), to.clone()];
        key.sort();
        let count = lines.len();
        let (line, all) = lines.entry(key).or_insert_with(|| {
            let line = Line {
                n: count + 1,
                label: None,
                from: from.clone(),
                to: to.clone(),
                heads: (false, false),
                status: None,
                result: None,
                entries: Vec::new(),
            };
            (line, Vec::new())
        });
        match line.from == *from {
            true => line.heads.1 = true,
            false => line.heads.0 = true,
        }
        let mut carried = statuses_of(&ends.0);
        carried.extend(statuses_of(&ends.1));
        let status = match r.get("status").filter(|s| !s.is_null()) {
            Some(own) => status_of(Some(own)),
            None => CARRIED
                .into_iter()
                .find(|s| carried.iter().any(|c| *c == s)),
        };
        all.push(status);
        let says = ["says", "protocol"]
            .iter()
            .find_map(|key| r.get(*key).filter(|v| !v.is_null()))
            .map_or_else(|| "connects".into(), js::text);
        let entry = Entry {
            says,
            from: from.clone(),
            to: to.clone(),
            status,
        };
        let told = line.entries.iter().any(|e| {
            (&e.says, &e.from, &e.to, e.status)
                == (&entry.says, &entry.from, &entry.to, entry.status)
        });
        if !told {
            line.entries.push(entry);
        }
    }

    let walls = zones::firewalls(arch);
    let text_of = |value: Option<&Value>| value.filter(|v| !v.is_null()).map(js::text);
    Ok(Model {
        title: text_of(arch.get("title")).unwrap_or_else(|| "Context".into()),
        banner: text_of(arch["context"].get("banner")).filter(|b| !b.is_empty()),
        lines: lines
            .into_values()
            .map(|(mut line, all)| {
                if all.iter().all(|s| *s == all[0]) {
                    line.status = all[0];
                }
                line
            })
            .collect(),
        inner: counted(inner.into_iter()),
        walls: counted(
            listed(arch.get("nodes"))
                .into_iter()
                .filter(|n| walls.contains(&id_of(n)))
                .filter_map(|n| n.get("status")),
        ),
        errors: findings.iter().filter(|f| f["severity"] == "error").count(),
        unverified: findings.iter().filter(|f| truthy(&f["unverified"])).count(),
        boxes,
        warnings: None,
        key: None,
    })
}
