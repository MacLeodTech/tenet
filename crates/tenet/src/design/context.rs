//! What a design says for the context view: `context.mjs`, the parts that read a design.

use super::source::{Part, at, key};
use super::{listed, zones};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const STATUSES: [&str; 6] = [
    "new",
    "retained",
    "retiring",
    "planned",
    "transitional",
    "out-of-scope",
];
pub const AREAS: [&str; 5] = ["people", "inbound", "solution", "outbound", "supporting"];
const DRAWN: [&str; 4] = ["status", "area", "notes", "says"];

fn is_text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}

/// One letter added, left out, changed or swapped with the next.
fn one_off(a: &str, b: &str) -> bool {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    if a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    let i = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let rest = |x: usize, y: usize| a.get(x..).unwrap_or(&[]) == b.get(y..).unwrap_or(&[]);
    rest(i + 1, i + 1)
        || rest(i + 1, i)
        || rest(i, i + 1)
        || (a.get(i) == b.get(i + 1) && a.get(i + 1) == b.get(i) && rest(i + 2, i + 2))
}

/// Keys of parts and connections that look like ones the page reads, so that a slip does not
/// leave something off it. Gives the element, the key and what was meant.
pub(crate) fn misspellings<'a>(
    elements: impl Iterator<Item = &'a Value>,
) -> Vec<(Value, String, &'static str)> {
    elements
        .flat_map(|element| {
            element
                .as_object()
                .into_iter()
                .flat_map(Map::keys)
                .filter(|k| !DRAWN.contains(&k.as_str()))
                .filter_map(|k| {
                    let lower = k.to_lowercase();
                    let meant = DRAWN.iter().find(|n| lower == **n || one_off(&lower, n))?;
                    Some((element["unique-id"].clone(), k.clone(), *meant))
                })
        })
        .collect()
}

type Failed = (String, Vec<Part>);

/// Refuse a value the page could not show. `data` is the design with its blocks written out. A
/// design without "context" may use these names for anything, so it is not looked at.
pub(crate) fn check(data: &Value) -> Result<(), Failed> {
    let Some(context) = data.get("context") else {
        return Ok(());
    };
    let fail = |message: String, path: &[Part]| Err((message, path.to_vec()));
    if !context.is_null() {
        let Some(context) = context.as_object() else {
            return fail(
                "\"context\" must be a map; {} is enough".into(),
                &[key("context")],
            );
        };
        if let Some(unknown) = context.keys().find(|k| *k != "banner") {
            return fail(
                format!("\"context\" has no key called '{unknown}'"),
                &[key("context"), key(unknown)],
            );
        }
        if context.get("banner").is_some_and(|b| !is_text(b)) {
            return fail(
                "\"banner\" must be text".into(),
                &[key("context"), key("banner")],
            );
        }
    }

    let one_of = |values: &[&str], spec: &Value, name: &str, what: &str, path: &[Part]| match spec
        .get(name)
    {
        Some(v) if !v.as_str().is_some_and(|s| values.contains(&s)) => {
            let mut path = path.to_vec();
            path.push(key(name));
            let message = format!("\"{name}\" of {what} is one of {}", values.join(", "));
            Err((message, path))
        }
        _ => Ok(()),
    };
    let connection = |spec: &Value, what: &str, path: &[Part]| -> Result<(), Failed> {
        if !spec.is_object() {
            return Ok(());
        }
        one_of(&STATUSES, spec, "status", what, path)?;
        if spec.get("says").is_some_and(|s| !is_text(s)) {
            let mut path = path.to_vec();
            path.push(key("says"));
            return Err((format!("\"says\" of {what} must be text"), path));
        }
        Ok(())
    };

    for (id, spec) in data["nodes"].as_object().into_iter().flatten() {
        if !spec.is_object() {
            continue;
        }
        let path = [key("nodes"), key(id)];
        let what = format!("'{id}'");
        one_of(&STATUSES, spec, "status", &what, &path)?;
        one_of(&AREAS, spec, "area", &what, &path)?;
        let notes = spec.get("notes");
        if notes.is_some_and(|n| !n.as_array().is_some_and(|n| n.iter().all(is_text))) {
            return fail(
                format!("\"notes\" of '{id}' must be a list of texts"),
                &[key("nodes"), key(id), key("notes")],
            );
        }
    }
    for (i, entry) in listed(data.get("connects")).into_iter().enumerate() {
        let first = entry.as_object().and_then(|m| m.iter().next());
        if let Some((pair, detail)) = first {
            let path = [key("connects"), at(i), key(pair)];
            connection(detail, &format!("'{pair}'"), &path)?;
        }
    }
    for (i, relationship) in listed(data.get("relationships")).into_iter().enumerate() {
        let id = relationship
            .get("unique-id")
            .map_or_else(|| "undefined".into(), super::js::text);
        let path = [key("relationships"), at(i)];
        connection(relationship, &format!("'{id}'"), &path)?;
    }
    Ok(())
}

pub(crate) fn holder_of(relationship: &Value) -> Option<&Value> {
    let kind = &relationship["relationship-type"];
    ["composed-of", "deployed-in"]
        .iter()
        .find_map(|name| kind.get(name).filter(|v| !v.is_null()))
}

/// One holder of parts on the context view, with all it shows.
#[derive(Clone)]
pub(crate) struct Top<'a> {
    pub node: &'a Value,
    /// The parts shown by it.
    pub members: Vec<&'a Value>,
    /// Everything inside, however many hold it: what a box says is inside it.
    pub within: Vec<&'a Value>,
}

/// One box of the context view.
pub(crate) struct Group<'a> {
    pub id: String,
    pub name: Value,
    pub area: Option<&'a Value>,
    /// The uses of one block in different environments are one box: `uses` has each.
    pub uses: Vec<Top<'a>>,
}

/// The page's boxes: one for each part no other holds, with the copies of one block in different environments as
/// one. Firewalls are left out. `blocks` is node id to block name. What cannot be boxed comes with its part's id.
pub(crate) fn group_boxes<'a>(
    arch: &'a Value,
    blocks: &HashMap<String, String>,
) -> Result<Vec<Group<'a>>, (String, String)> {
    let id_of = |node: &Value| super::js::text(&node["unique-id"]);
    let walls: HashSet<String> = zones::firewalls(arch);
    let nodes: Vec<&Value> = listed(arch.get("nodes"));
    let by_id: HashMap<String, &Value> = nodes.iter().map(|n| (id_of(n), *n)).collect();
    let mut children: HashMap<String, Vec<&Value>> = HashMap::new();
    let mut all: HashMap<String, Vec<String>> = HashMap::new();
    let mut held = HashSet::new();
    for relationship in listed(arch.get("relationships")) {
        let Some(holder) = holder_of(relationship) else {
            continue;
        };
        let container = super::js::text(&holder["container"]);
        // What a firewall holds has a box of its own, since the firewall has none.
        if walls.contains(&container) {
            continue;
        }
        for member in listed(holder.get("nodes")) {
            let member = super::js::text(member);
            if let Some(node) = by_id.get(&member) {
                all.entry(container.clone())
                    .or_default()
                    .push(member.clone());
                // A part held twice is shown by the first to hold it.
                if held.insert(member) {
                    children.entry(container.clone()).or_default().push(node);
                }
            }
        }
    }
    let within = |id: &str| -> Vec<&'a Value> {
        let mut found = HashSet::new();
        let mut waiting: Vec<&String> = all.get(id).into_iter().flatten().collect();
        while let Some(next) = waiting.pop() {
            if found.insert(next.clone()) {
                waiting.extend(all.get(next).into_iter().flatten());
            }
        }
        nodes
            .iter()
            .copied()
            .filter(|n| found.contains(&id_of(n)) && !walls.contains(&id_of(n)))
            .collect()
    };
    let mut seen = HashSet::new();
    let mut tops = Vec::new();
    for node in &nodes {
        let id = id_of(node);
        if held.contains(&id) || walls.contains(&id) {
            continue;
        }
        let mut members = Vec::new();
        let mut waiting = vec![id.clone()];
        while let Some(next) = waiting.pop() {
            for child in children.get(&next).into_iter().flatten() {
                if seen.insert(id_of(child)) {
                    if !walls.contains(&id_of(child)) {
                        members.push(*child);
                    }
                    waiting.push(id_of(child));
                }
            }
        }
        tops.push(Top {
            node,
            members,
            within: within(&id),
        });
    }
    if let Some(lost) = nodes
        .iter()
        .map(|n| id_of(n))
        .find(|id| held.contains(id) && !seen.contains(id))
    {
        let message = format!(
            "'{lost}' is in parts that hold each other, so it has no box on the context view"
        );
        return Err((message, lost));
    }

    // Where a use of a block runs: the one environment its parts name.
    let mut uses: Vec<(&String, Vec<(usize, &Value)>)> = Vec::new();
    for (i, top) in tops.iter().enumerate() {
        let places: Vec<&Value> = top
            .members
            .iter()
            .filter_map(|m| m.get("environment"))
            .collect();
        if let Some(block) = blocks.get(&id_of(top.node)).filter(|b| !b.is_empty())
            && places
                .first()
                .is_some_and(|first| places.iter().all(|p| p == first))
        {
            match uses.iter_mut().find(|(own, _)| *own == block) {
                Some((_, list)) => list.push((i, places[0])),
                None => uses.push((block, vec![(i, places[0])])),
            }
        }
    }
    let mut merged: HashMap<usize, (&String, Vec<usize>)> = HashMap::new();
    for (block, list) in uses {
        // Two in one environment are two things, such as two databases from one block.
        let apart = list
            .iter()
            .enumerate()
            .all(|(i, (_, env))| !list[..i].iter().any(|(_, other)| other == env));
        if apart {
            let together: Vec<usize> = list.iter().map(|(i, _)| *i).collect();
            for &i in &together {
                merged.insert(i, (block, together.clone()));
            }
        }
    }
    let mut groups = Vec::new();
    for i in 0..tops.len() {
        let (block, together) = match merged.get(&i) {
            Some((block, together)) => (Some(*block), together.clone()),
            None => (None, vec![i]),
        };
        if together[0] != i {
            continue;
        }
        let holders: Vec<&'a Value> = together.iter().map(|&t| tops[t].node).collect();
        let mut areas: Vec<&'a Value> = Vec::new();
        for node in &holders {
            if let Some(area) = node.get("area")
                && !areas.contains(&area)
            {
                areas.push(area);
                if areas.len() > 1 {
                    let message = format!(
                        "the uses of block '{}' are one box on the context view, so they cannot name different \"area\"s",
                        block.map_or("", String::as_str)
                    );
                    return Err((message, id_of(node)));
                }
            }
        }
        let first = holders[0].get("name");
        let same = holders.iter().all(|n| n.get("name") == first);
        let name = match (same, block) {
            (false, Some(block)) => Value::from(block.as_str()),
            _ => first.cloned().unwrap_or(Value::Null),
        };
        groups.push(Group {
            id: id_of(holders[0]),
            name,
            area: areas.first().copied(),
            uses: together.iter().map(|&t| tops[t].clone()).collect(),
        });
    }
    Ok(groups)
}

/// Refuses parts the context view could not put in boxes: [`group_boxes`], for its errors.
pub(crate) fn check_boxes(
    arch: &Value,
    blocks: &HashMap<String, String>,
) -> Result<(), (String, String)> {
    group_boxes(arch, blocks).map(|_| ())
}
