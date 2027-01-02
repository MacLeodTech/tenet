//! `--views` (`views.mjs`): an overview with each top-level group as one box, and a picture of each group.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regress::Regex;
use serde_json::{Value, json};

use super::context::ends_of;
use super::{Checked, Views, owned};
use crate::design::context::holder_of;
use crate::design::{js, listed, truthy};
use crate::draw::rows::Band;
use crate::draw::{Picture, picture, with_banner};
use crate::write;

const TAG: &str = "tenet-view";

/// One picture: the part of the design it shows, and what is said of it.
struct View {
    key: String,
    subtitle: String,
    arch: Value,
    findings: Vec<Value>,
    failed: HashSet<String>,
    elsewhere: usize,
    bands: Option<Vec<Band>>,
    /// The whole design, where the connections drawn stand for others.
    counted: bool,
}

fn id_of(value: &Value) -> String {
    js::text(&value["unique-id"])
}

type Links = IndexMap<String, Vec<String>>;

/// Who holds whom: the groups holding each node, in the order they were declared.
fn containment(arch: &Value) -> (Links, Links) {
    let (mut parents, mut children) = (Links::new(), Links::new());
    for r in listed(arch.get("relationships")) {
        let Some(holder) = holder_of(r) else {
            continue;
        };
        let container = js::text(&holder["container"]);
        for node in listed(holder.get("nodes")) {
            let node = js::text(node);
            parents
                .entry(node.clone())
                .or_default()
                .push(container.clone());
            children.entry(container.clone()).or_default().push(node);
        }
    }
    (parents, children)
}

fn reach<'a>(start: impl IntoIterator<Item = &'a String>, next: &'a Links) -> IndexSet<String> {
    let mut seen = IndexSet::new();
    let mut queue: Vec<&String> = start.into_iter().collect();
    while let Some(id) = queue.pop() {
        if seen.insert(id.clone()) {
            queue.extend(next.get(id).into_iter().flatten());
        }
    }
    seen
}

fn both_ends(relationship: &Value) -> impl Iterator<Item = String> {
    ends_of(relationship).into_iter().flat_map(|(a, b)| [a, b])
}

fn errors(findings: &[Value]) -> impl Iterator<Item = &Value> {
    findings.iter().filter(|f| f["severity"] == "error")
}

fn with(arch: &Value, nodes: Vec<Value>, relationships: Vec<Value>) -> Value {
    let mut arch = arch.clone();
    arch["nodes"] = nodes.into();
    arch["relationships"] = relationships.into();
    arch
}

/// The box a node is shown in: the top of its first-declared chain of groups.
fn box_of<'a>(mut id: &'a str, parents: &'a Links) -> &'a str {
    while let Some(holder) = parents.get(id).and_then(|held| held.first()) {
        id = holder;
    }
    id
}

fn overview(arch: &Value, findings: &[Value], parents: &Links, children: &Links) -> View {
    let all = listed(arch.get("relationships"));
    let nodes: Vec<&Value> = listed(arch.get("nodes"))
        .into_iter()
        .filter(|n| box_of(&id_of(n), parents) == id_of(n))
        .collect();

    let mut merged: IndexMap<(String, String), Vec<&Value>> = IndexMap::new();
    for r in &all {
        for (a, b) in ends_of(r) {
            let source = box_of(&a, parents).to_string();
            let destination = box_of(&b, parents).to_string();
            if source != destination {
                merged.entry((source, destination)).or_default().push(r);
            }
        }
    }
    let mut taken: HashSet<String> = all.iter().map(|r| id_of(r)).collect();
    let relationships: Vec<Value> = merged
        .into_iter()
        .map(|((source, destination), from)| {
            let mut id = format!("v-{source}-{destination}");
            let mut number = 2;
            while taken.contains(&id) {
                id = format!("v-{source}-{destination}-{number}");
                number += 1;
            }
            taken.insert(id.clone());
            let mut drawn = json!({"unique-id": id, "relationship-type":
                {"connects": {"source": {"node": source}, "destination": {"node": destination}}}});
            // Only what every one of the merged connections has: an arrow must not claim more.
            let shared = |key: &str| {
                let first = from[0].get(key);
                let all =
                    |r: &&Value| r.get(key).map(Value::to_string) == first.map(Value::to_string);
                first.filter(|v| truthy(v) && from.iter().all(all)).cloned()
            };
            for key in ["protocol", "controls"] {
                if let Some(value) = shared(key) {
                    drawn[key] = value;
                }
            }
            drawn
        })
        .collect();

    // A box is red when it, anything inside it, or a connection or containment inside it fails.
    let failing: HashSet<&str> = errors(findings)
        .filter_map(|f| f["element"].as_str())
        .collect();
    let broken = |r: &&&Value| {
        r["unique-id"]
            .as_str()
            .is_some_and(|id| failing.contains(id))
    };
    let mut failed = HashSet::new();
    for node in &nodes {
        let id = id_of(node);
        let members = reach([&id], children);
        let inside = members.iter().any(|m| failing.contains(m.as_str()))
            || all.iter().filter(broken).any(|r| match holder_of(r) {
                Some(holder) => members.contains(&js::text(&holder["container"])),
                None => both_ends(r).all(|end| members.contains(&end)),
            });
        if inside {
            failed.insert(id);
        }
    }
    // A failing connection between two boxes marks both.
    for r in all.iter().filter(broken) {
        failed.extend(both_ends(r).map(|end| box_of(&end, parents).to_string()));
    }
    let ids: Vec<String> = nodes.iter().map(|n| id_of(n)).collect();
    let bands = bands_of(&ids, &relationships, children);
    View {
        key: "overview".into(),
        subtitle: "Overview".into(),
        arch: with(arch, nodes.into_iter().cloned().collect(), relationships),
        findings: findings.to_vec(),
        failed,
        elsewhere: 0,
        bands: Some(bands),
        counted: true,
    }
}

/// The overview's rows: the front door, what it connects to, then the rest.
fn bands_of(ids: &[String], relationships: &[Value], children: &Links) -> Vec<Band> {
    let mut reached: HashMap<&str, HashSet<String>> =
        ids.iter().map(|id| (id.as_str(), HashSet::new())).collect();
    for r in relationships {
        for (a, b) in ends_of(r) {
            if let Some(all) = reached.get_mut(a.as_str()) {
                all.insert(b);
            }
        }
    }
    // The front door is a part outside every group that connects to at least three boxes: the one with the most.
    let mut doors: Vec<&String> = ids
        .iter()
        .filter(|id| !children.contains_key(*id) && reached[id.as_str()].len() >= 3)
        .collect();
    doors.sort_by_key(|id| std::cmp::Reverse(reached[id.as_str()].len()));
    let Some(door) = doors.first().copied() else {
        return vec![Band {
            caption: None,
            ids: ids.to_vec(),
        }];
    };
    let connected = &reached[door.as_str()];
    let pick = |keep: &dyn Fn(&String) -> bool| ids.iter().filter(|id| keep(id)).cloned().collect();
    [
        ("Front door", vec![door.clone()]),
        ("What it connects to", pick(&|id| connected.contains(id))),
        (
            "Everything else",
            pick(&|id| id != door && !connected.contains(id)),
        ),
    ]
    .into_iter()
    .filter(|(_, ids): &(&str, Vec<String>)| !ids.is_empty())
    .map(|(caption, ids)| Band {
        caption: Some(caption),
        ids,
    })
    .collect()
}

fn detail(
    arch: &Value,
    findings: &[Value],
    (parents, children): (&Links, &Links),
    group: &String,
    key: String,
) -> View {
    let members = reach([group], children);
    let all = listed(arch.get("relationships"));
    let is_connection = |r: &Value| both_ends(r).any(|end| members.contains(&end));
    let touched: Vec<String> = all
        .iter()
        .filter(|r| is_connection(r))
        .flat_map(|r| both_ends(r))
        .collect();
    let mut keep = members.clone();
    keep.extend(reach(&touched, parents));
    let relationships: Vec<Value> = all
        .iter()
        .filter_map(|r| {
            let Some(holder) = holder_of(r) else {
                return is_connection(r).then(|| (*r).clone());
            };
            let nodes: Vec<Value> = listed(holder.get("nodes"))
                .into_iter()
                .filter(|n| keep.contains(&js::text(n)))
                .cloned()
                .collect();
            if !keep.contains(&js::text(&holder["container"])) || nodes.is_empty() {
                return None;
            }
            let kind = r["relationship-type"].as_object()?.keys().next()?;
            let mut held = holder.clone();
            held["nodes"] = nodes.into();
            let mut drawn = (*r).clone();
            let mut types = serde_json::Map::new();
            types.insert(kind.clone(), held);
            drawn["relationship-type"] = types.into();
            Some(drawn)
        })
        .collect();
    let mut shown: HashSet<String> = keep.iter().cloned().collect();
    shown.extend(relationships.iter().map(id_of));
    let about = |f: &Value| {
        !truthy(&f["element"]) || f["element"].as_str().is_some_and(|e| shown.contains(e))
    };
    let here: Vec<Value> = findings.iter().filter(|f| about(f)).cloned().collect();
    let elsewhere = errors(findings).filter(|f| !about(f)).count();
    let nodes = listed(arch.get("nodes"));
    let subtitle = nodes
        .iter()
        .find(|n| id_of(n) == *group)
        .and_then(|n| n.get("name"))
        .filter(|name| !name.is_null())
        .map_or_else(|| group.clone(), js::text);
    let nodes = nodes
        .into_iter()
        .filter(|n| keep.contains(&id_of(n)))
        .cloned()
        .collect();
    View {
        key,
        subtitle,
        arch: with(arch, nodes, relationships),
        findings: here,
        failed: HashSet::new(),
        elsewhere,
        bands: None,
        counted: false,
    }
}

/// What cannot be part of a file's name.
static UNNAMEABLE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::with_flags(r"[^\p{L}\p{M}\p{N}._-]+", "u").ok());

fn file_name(group: &str) -> String {
    let mut name = String::new();
    let mut at = 0;
    for found in UNNAMEABLE.iter().flat_map(|r| r.find_iter(group)) {
        name.push_str(&group[at..found.start()]);
        name.push('-');
        at = found.end();
    }
    name.push_str(&group[at..]);
    format!("view-{name}")
}

/// The overview and a picture of each group. None without groups.
fn views_of(arch: &Value, findings: &[Value]) -> Result<Vec<View>, String> {
    let (parents, children) = containment(arch);
    let inside = |id: &String| reach(children.get(id).into_iter().flatten(), &children);
    for group in children.keys() {
        let within = inside(group);
        if !within.contains(group) {
            continue;
        }
        let other = within
            .iter()
            .find(|id| *id != group && inside(id).contains(group))
            .unwrap_or(group);
        return Err(format!(
            "the groups '{group}' and '{other}' contain each other, so there are no views of them"
        ));
    }
    let groups: Vec<String> = listed(arch.get("nodes"))
        .into_iter()
        .map(id_of)
        .filter(|id| children.contains_key(id) && !parents.contains_key(id))
        .collect();
    if groups.is_empty() {
        return Ok(Vec::new());
    }
    let mut keys: IndexMap<String, (String, String)> = IndexMap::new();
    for group in groups {
        let key = file_name(&group);
        if let Some((other, _)) = keys.get(&key.to_lowercase()) {
            return Err(format!(
                "the groups '{other}' and '{group}' give their views the same file name; rename one"
            ));
        }
        keys.insert(key.to_lowercase(), (group, key));
    }
    let mut views = vec![overview(arch, findings, &parents, &children)];
    for (group, key) in keys.into_values() {
        views.push(detail(arch, findings, (&parents, &children), &group, key));
    }
    Ok(views)
}

/// Written into each view: whose it is and which, so a copy or another design's view is never taken for it.
fn marker(file: &Path, key: &str) -> String {
    format!(
        "<!--{TAG} {} {}-->",
        owned::encoded(&owned::stem(file)),
        owned::encoded(key)
    )
}

/// The view files of a design that tenet wrote itself: path, key and what is in them.
fn owned_views(file: &Path) -> Result<Vec<(PathBuf, String, String)>, String> {
    let folder = file
        .parent()
        .filter(|f| !f.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let stem = owned::stem(file);
    let cannot = |e| format!("cannot read {}: {e}", folder.display());
    let mut found = Vec::new();
    for entry in std::fs::read_dir(folder).map_err(cannot)? {
        let entry = entry.map_err(cannot)?;
        // A link is no file here: it is never read or removed.
        if !entry.file_type().map_err(cannot)?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let key = name
            .to_str()
            .and_then(|n| n.strip_prefix(&stem))
            .and_then(|rest| rest.strip_prefix('.'))
            .and_then(|rest| rest.strip_suffix(".svg"))
            .filter(|key| *key == "overview" || key.len() > 5 && key.starts_with("view-"));
        let Some(key) = key else { continue };
        let path = entry.path();
        // Unreadable, so not shown to be ours.
        let Ok(text) = std::fs::read(&path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&text).into_owned();
        if text.contains(&marker(file, key)) {
            found.push((file.with_file_name(&name), key.to_string(), text));
        }
    }
    Ok(found)
}

/// Draws every view beside the design, removes those of groups that have gone, and says how many there are.
pub(super) fn write(file: &Path, checked: &Checked) -> Result<Views, String> {
    let views = views_of(checked.arch, checked.findings)?;
    let mine = owned_views(file)?;
    // Removed first: on a file system that ignores case, a renamed group's old view is the new one's file.
    for (path, key, _) in &mine {
        if !views.iter().any(|v| v.key == *key) {
            owned::remove(path)?;
        }
    }
    let mut left_alone = None;
    for view in &views {
        let told = errors(&view.findings).next().is_some();
        let note = (view.elsewhere > 0 && !told).then(|| {
            let s = if view.elsewhere > 1 { "s" } else { "" };
            format!("✖ {} error{s} elsewhere in the design", view.elsewhere)
        });
        let path = write::beside(file, &format!(".{}.svg", view.key));
        let theirs = std::fs::symlink_metadata(&path)
            .is_ok_and(|found| !found.file_type().is_symlink())
            && !mine.iter().any(|(own, ..)| *own == path);
        if theirs {
            left_alone.get_or_insert_with(|| owned::left_alone(&path));
            continue;
        }
        let options = Picture {
            checked: checked.ran,
            subtitle: Some(&view.subtitle),
            failed: Some(&view.failed),
            labels: Some(checked.arch),
            counted: view.counted.then_some(checked.arch),
            note: note.as_deref(),
            bands: view.bands.as_deref(),
            ..Picture::default()
        };
        let svg = picture(&view.arch, &view.findings, &options).map_err(|why| why.to_string())?;
        let svg = owned::marked(&svg, &marker(file, &view.key));
        write::named(&path, svg.as_bytes())?;
    }
    Ok(Views {
        drawn: views.len(),
        left_alone,
    })
}

/// Says on the existing views that they are out of date.
pub(super) fn stale(file: &Path, message: &str) -> Result<(), String> {
    for (path, key, text) in owned_views(file)? {
        let marker = marker(file, &key);
        let clean = text.replacen(&format!("{marker}\n"), "", 1);
        let bannered = with_banner(Some(&clean), &[message.to_string()]);
        write::named(&path, owned::marked(&bannered, &marker).as_bytes())?;
    }
    Ok(())
}
