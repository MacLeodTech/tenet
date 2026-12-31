//! Reusable blocks, as `blocks.mjs`: a node that says `use` stands for the parts of a block
//! file. They are written into the design's data before it is converted, so that everything
//! after sees ordinary nodes and connections.

use super::library::Library;
use super::source::{Moved, Source, at, key};
use super::{DesignError, arrow, js, listed, object, truthy, within, yaml};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;

const BLOCK_KEYS: [&str; 5] = ["title", "description", "expose", "nodes", "connects"];
const USE_KEYS: [&str; 6] = [
    "use",
    "name",
    "description",
    "controls",
    "parts",
    "environment",
];
/// What the context view reads. A design that asks for that view may give these, where the
/// block gave none.
const DRAWN: [&str; 3] = ["status", "area", "notes"];
/// What a use may say of a part: its wording, more controls, and where it is deployed. Nothing
/// that relaxes a check.
const PART_KEYS: [&str; 4] = ["name", "description", "controls", "runtime"];
const DEPLOYED: [&str; 3] = [
    "compose-service",
    "terraform-address",
    "kubernetes-workload",
];

/// Where a design's blocks are.
#[derive(Clone)]
pub struct Blocks {
    pub dir: PathBuf,
    /// As the design writes it, for messages.
    pub source: String,
}

fn block_name(name: &str) -> bool {
    name.split('/').all(|part| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    })
}

fn control_id(entry: &Value) -> String {
    match entry {
        Value::String(s) => s.clone(),
        Value::Object(map) => map
            .keys()
            .next()
            .cloned()
            .unwrap_or_else(|| "undefined".into()),
        _ => "undefined".into(),
    }
}

/// The block file `name`, read and checked. `Err` is the message for the line that uses it.
fn load(name: &Value, blocks: &Blocks, library: &Library) -> Result<Map<String, Value>, String> {
    let Some(name) = name.as_str().filter(|n| block_name(n)) else {
        return Err(format!("{} is not a block name", js::stringify(name)));
    };
    let file = blocks.dir.join(format!("{name}.yaml"));
    if !file.exists() {
        return Err(format!(
            "there is no block called '{name}' in {}",
            blocks.source
        ));
    }
    // A link must not point the reading somewhere else.
    if !within(&blocks.dir, &file) {
        return Err(format!(
            "block '{name}' leads outside the blocks repository"
        ));
    }
    let wrong = |message: String| format!("block '{name}': {message}");
    let text = std::fs::read(&file).map_err(|e| wrong(format!("it cannot be read ({e})")))?;
    // Nothing of the file is printed: only where it goes wrong.
    let block = yaml::parse(&String::from_utf8_lossy(&text))
        .map_err(|e| {
            let line = e.line.map_or_else(String::new, |l| format!(" (line {l})"));
            wrong(format!("it is not valid YAML{line}"))
        })?
        .data;
    let Some((block, nodes)) = block.as_object().and_then(|b| {
        let nodes = b.get("nodes")?.as_object()?;
        Some((b, nodes))
    }) else {
        return Err(wrong("it needs \"nodes\", a map of id to part".into()));
    };
    if let Some(unknown) = block.keys().find(|k| !BLOCK_KEYS.contains(&k.as_str())) {
        return Err(wrong(format!("it has no key called '{unknown}'")));
    }
    if block.get("connects").is_some_and(|c| !c.is_array()) {
        return Err(wrong("\"connects\" must be a list".into()));
    }
    let exposed = |e: &Value| e.as_str().is_some_and(|e| nodes.contains_key(e));
    if block.get("expose").is_some_and(|e| !exposed(e)) {
        return Err(wrong("\"expose\" must name one of its parts".into()));
    }
    let known = |list: Option<&Value>| {
        if !list.is_some_and(Value::is_array) {
            return Ok(());
        }
        match listed(list)
            .into_iter()
            .map(control_id)
            .find(|id| library.control(id).is_none())
        {
            Some(id) => Err(wrong(format!("unknown control '{id}'"))),
            None => Ok(()),
        }
    };
    for (id, spec) in nodes {
        let Some(spec) = spec.as_object() else {
            return Err(wrong(format!("part '{id}' must be a map")));
        };
        if spec.contains_key("use") {
            return Err(wrong(format!(
                "part '{id}': a block inside a block is not supported"
            )));
        }
        if spec.contains_key("unique-id") {
            return Err(wrong(format!(
                "part '{id}' takes its id from its key, not from 'unique-id'"
            )));
        }
        if !spec.contains_key("type") && !spec.contains_key("node-type") {
            return Err(wrong(format!("part '{id}' has no type")));
        }
        let runtime = |m: &&Value| m.get("runtime").is_some();
        if listed(spec.get("metadata")).iter().any(runtime) {
            return Err(wrong(format!(
                "part '{id}': write its runtime under \"runtime\", not under \"metadata\""
            )));
        }
        known(spec.get("controls"))?;
    }
    for entry in listed(block.get("connects")) {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        if entry.len() != 1 {
            return Err(wrong(
                "each connection has one name and its settings indented under it; check the indentation".into(),
            ));
        }
        for detail in entry.values() {
            if detail.get("unique-id").is_some_and(|id| !id.is_string()) {
                return Err(wrong("a connection's unique-id must be text".into()));
            }
            known(detail.get("controls"))?;
        }
    }
    Ok(block.clone())
}

/// A block's part with what one use adds to it. Nothing the block says can be changed. The
/// error carries the path into "parts" it belongs to.
fn added(
    part: &Map<String, Value>,
    extra: &Value,
    id: &str,
    name: &str,
    drawn: bool,
) -> Result<Map<String, Value>, String> {
    let Some(extra) = extra.as_object() else {
        return Err(format!("the settings of '{id}' must be a map"));
    };
    let mut out = part.clone();
    let taken = |key: &str| {
        format!("'{key}' of '{id}' is set by block '{name}', and a design cannot change it")
    };
    let refused = |key: &str| {
        format!(
            "'{key}' of '{id}' cannot be set by a design: a use may give a part {}, and under runtime {}",
            PART_KEYS.join(", "),
            DEPLOYED.join(", ")
        )
    };
    for (key, value) in extra {
        let view = drawn && DRAWN.contains(&key.as_str());
        if view && part.contains_key(key) {
            return Err(taken(key));
        }
        if !PART_KEYS.contains(&key.as_str()) && !view {
            if part.contains_key(key) || key == "type" || key == "node-type" {
                return Err(taken(key));
            }
            return Err(refused(key));
        }
        if key == "controls" {
            let theirs = part.get("controls");
            let (Some(more), true) = (value.as_array(), theirs.is_none_or(Value::is_array)) else {
                return Err(format!(
                    "controls added to '{id}' of block '{name}' are written as a list, as the block's must be"
                ));
            };
            let mut all: Vec<Value> = listed(theirs).into_iter().cloned().collect();
            all.extend(more.clone());
            out.insert("controls".into(), Value::Array(all));
        } else if key == "runtime" {
            let theirs = part.get("runtime");
            let (Some(more), true) = (value.as_object(), theirs.is_none_or(Value::is_object))
            else {
                return Err(format!("\"runtime\" of '{id}' must be a map"));
            };
            let mut all = theirs
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for inner in more.keys() {
                if all.contains_key(inner) {
                    return Err(taken(inner));
                }
                if !DEPLOYED.contains(&inner.as_str()) {
                    return Err(refused(inner));
                }
            }
            all.extend(more.clone());
            out.insert("runtime".into(), Value::Object(all));
        } else {
            out.insert(key.clone(), value.clone());
        }
    }
    Ok(out)
}

/// A block's controls with the ids its path rules name turned into this use's ids.
fn scoped(controls: &Value, nodes: &Map<String, Value>, inside: &dyn Fn(&str) -> String) -> Value {
    let Some(entries) = controls.as_array() else {
        return controls.clone();
    };
    let own = |id: &Value| match id.as_str() {
        Some(part) if nodes.contains_key(part) => Value::from(inside(part)),
        _ => id.clone(),
    };
    let check = |check: &Value| {
        let mut check = check.clone();
        if let Some(map) = check.as_object_mut() {
            for end in ["from", "to"] {
                if let Some(id) = map.get_mut(end) {
                    *id = own(id);
                }
            }
            if let Some(Value::Array(ids)) = map.get_mut("must-pass-id") {
                ids.iter_mut().for_each(|id| *id = own(id));
            }
        }
        check
    };
    entries
        .iter()
        .map(|entry| {
            let mut entry = entry.clone();
            for settings in entry.as_object_mut().into_iter().flat_map(Map::values_mut) {
                if let Some(Value::Array(checks)) = settings.get_mut("enforcement") {
                    *checks = checks.iter().map(check).collect();
                }
            }
            entry
        })
        .collect()
}

/// A connection of a block, in the design's terms.
struct Inner {
    entry: Value,
    owner: String,
    block: String,
    id: String,
}

/// The first key and value of a connection written as a map.
fn first(entry: &Value) -> Option<(&String, &Value)> {
    entry.as_object()?.iter().next()
}

/// The design with every use written out, and the block of each new node and connection.
pub(crate) fn expand<'d>(
    document: &'d yaml::Document,
    library: &Library,
) -> Result<(Source<'d>, Vec<(String, String)>), DesignError> {
    let plain = Source::new(document);
    let data = &plain.data;
    let empty = Map::new();
    let written = data
        .get("nodes")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let uses = |spec: &Value| spec.as_object().is_some_and(|s| s.contains_key("use"));
    let Some((user, _)) = written.iter().find(|(_, spec)| uses(spec)) else {
        return Ok((plain, Vec::new()));
    };
    let Some(blocks) = &library.blocks else {
        let message = "a node with \"use\" needs \"blocks\", which says where blocks are";
        let line = plain.line(&[key("nodes"), key(user), key("use")]);
        return Err(DesignError::new(message, line));
    };
    let connects = data.get("connects").filter(|c| !c.is_null());
    if connects.is_some_and(|c| !c.is_array()) {
        let line = plain.line(&[key("connects")]);
        return Err(DesignError::new("\"connects\" must be a list", line));
    }

    let drawn = data.get("context").is_some();
    let mut moved = Moved::default();
    let mut nodes: Map<String, Value> = Map::new();
    let mut exposed: HashMap<String, (Option<String>, String)> = HashMap::new();
    let mut inner: Vec<Inner> = Vec::new();
    let mut from: Vec<(String, String)> = Vec::new();
    let brought = |from: &mut Vec<(String, String)>, id: &str, block: &str| match from
        .iter_mut()
        .find(|(own, _)| own == id)
    {
        Some(found) => found.1 = block.to_string(),
        None => from.push((id.to_string(), block.to_string())),
    };

    for (id, spec) in written {
        if !uses(spec) {
            if nodes.contains_key(id) {
                let message = format!("'{id}' is also a part of a block");
                return Err(DesignError::new(
                    message,
                    plain.line(&[key("nodes"), key(id)]),
                ));
            }
            nodes.insert(id.clone(), spec.clone());
            continue;
        }
        let spec = spec.as_object().cloned().unwrap_or_default();
        let fail_at = |path: &[&str], message: String| {
            let mut full = vec![key("nodes"), key(id)];
            full.extend(path.iter().map(|p| key(p)));
            DesignError::new(message, plain.key_line(&full))
        };
        let fail = |message: String| fail_at(&["use"], message);
        let allowed = |k: &str| USE_KEYS.contains(&k) || drawn && DRAWN.contains(&k);
        if let Some(unknown) = spec.keys().find(|k| !allowed(k)) {
            return Err(fail_at(
                &[unknown],
                format!(
                    "'{id}' uses a block, so it takes no '{unknown}'; put a part's settings under \"parts\""
                ),
            ));
        }
        let name = spec.get("use").cloned().unwrap_or_default();
        let block = load(&name, blocks, library).map_err(fail)?;
        let name = js::text(&name);
        let parts = spec.get("parts").filter(|p| !p.is_null());
        let empty_parts = Map::new();
        let parts = match parts {
            Some(parts) => parts.as_object().ok_or_else(|| {
                fail_at(
                    &["parts"],
                    "\"parts\" must be a map of part to settings".into(),
                )
            })?,
            None => &empty_parts,
        };
        let theirs = block
            .get("nodes")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(part) = parts.keys().find(|p| !theirs.contains_key(*p)) {
            let message = format!("block '{name}' has no part '{part}'");
            return Err(fail_at(&["parts", part], message));
        }

        let inside = |part: &str| format!("{id}.{part}");
        let given = |k: &str| spec.get(k).filter(|v| !v.is_null());
        let called = given("name")
            .or_else(|| block.get("title").filter(|v| !v.is_null()))
            .cloned()
            .unwrap_or_else(|| Value::from(id.clone()));
        let mut holder = object([("type", "system".into()), ("name", called)]);
        let description = given("description").or_else(|| block.get("description"));
        if let Some(description) = description.filter(|d| truthy(d)) {
            holder.insert("description".into(), description.clone());
        }
        if let Some(controls) = spec.get("controls").filter(|c| truthy(c)) {
            holder.insert("controls".into(), controls.clone());
        }
        for k in DRAWN {
            if let Some(value) = spec.get(k) {
                holder.insert(k.into(), value.clone());
            }
        }
        let members: Vec<String> = theirs.keys().map(|p| inside(p)).collect();
        holder.insert("contains".into(), json!(members));
        nodes.insert(id.clone(), Value::Object(holder));

        for (part, written_part) in &theirs {
            let full = inside(part);
            if written.contains_key(&full) || nodes.contains_key(&full) {
                return Err(fail(format!(
                    "'{full}' is already a node, and block '{name}' has a part of that name"
                )));
            }
            let mut theirs_part = written_part.as_object().cloned().unwrap_or_default();
            if let Some(controls) = theirs_part.get("controls").filter(|c| truthy(c)) {
                let controls = scoped(controls, &theirs, &inside);
                theirs_part.insert("controls".into(), controls);
            }
            let mut own = match parts.get(part) {
                Some(extra) => added(&theirs_part, extra, part, &name, drawn)
                    .map_err(|message| fail_at(&["parts", part], message))?,
                None => theirs_part,
            };
            if let Some(contains) = own.get("contains").filter(|c| truthy(c)) {
                let contains: Vec<Value> = listed(Some(contains))
                    .into_iter()
                    .map(|c| Value::from(inside(&js::text(c))))
                    .collect();
                own.insert("contains".into(), Value::Array(contains));
            }
            // Where this use runs: each of its parts is there.
            if let Some(environment) = spec.get("environment") {
                if own.contains_key("environment") {
                    return Err(fail(format!(
                        "block '{name}' already says where '{part}' runs"
                    )));
                }
                own.insert("environment".into(), environment.clone());
            }
            nodes.insert(full.clone(), Value::Object(own));
            brought(&mut from, &full, &name);
            let origin = match parts.contains_key(part) {
                true => vec![key("nodes"), key(id), key("parts"), key(part)],
                false => vec![key("nodes"), key(id), key("use")],
            };
            moved.origins.insert(full, origin);
        }

        for entry in listed(block.get("connects")) {
            let (pair, detail) = match entry {
                Value::String(pair) => (pair.as_str(), Value::Null),
                other => first(other).map_or(("", Value::Null), |(k, v)| (k.as_str(), v.clone())),
            };
            let Some((source, destination)) = arrow(pair) else {
                return Err(fail(format!(
                    "block '{name}': a connection is written \"a -> b\""
                )));
            };
            if let Some(end) = [source, destination]
                .into_iter()
                .find(|e| !theirs.contains_key(*e))
            {
                return Err(fail(format!(
                    "block '{name}' connects '{end}', which it does not have"
                )));
            }
            let joined = format!("{} -> {}", inside(source), inside(destination));
            let mut settings = detail;
            if let Some(map) = settings.as_object_mut() {
                if let Some(own) = map.get("unique-id").filter(|v| truthy(v)) {
                    let own = Value::from(inside(&js::text(own)));
                    map.insert("unique-id".into(), own);
                }
                if let Some(controls) = map.get("controls").filter(|c| truthy(c)) {
                    let controls = scoped(controls, &theirs, &inside);
                    map.insert("controls".into(), controls);
                }
            }
            let own_id = settings
                .get("unique-id")
                .filter(|v| !v.is_null())
                .map_or_else(
                    || format!("r-{}-{}", inside(source), inside(destination)),
                    js::text,
                );
            let entry = match settings {
                Value::Null => Value::from(joined),
                settings => Value::Object(object([(joined.as_str(), settings)])),
            };
            inner.push(Inner {
                entry,
                owner: id.clone(),
                block: name.clone(),
                id: own_id,
            });
        }
        let expose = block.get("expose").map(|e| inside(&js::text(e)));
        exposed.insert(id.clone(), (expose, name.clone()));
        moved.uses.push(id.clone());
        brought(&mut from, id, &name);
    }

    // Where a connection to this end lands: on the exposed part when the end is a use.
    let land = |end: &str, line: Option<usize>| match exposed.get(end) {
        None => Ok(end.to_string()),
        Some((Some(part), _)) => Ok(part.clone()),
        Some((None, block)) => Err(DesignError::new(
            format!("block '{block}' exposes no part, so name one, as in '{end}.<part>'"),
            line,
        )),
    };
    let mut joins: Vec<Value> = Vec::new();
    for (i, entry) in listed(connects).into_iter().enumerate() {
        let pair = match entry {
            Value::String(pair) => Some(pair),
            other => first(other).map(|(k, _)| k),
        };
        let one = entry.is_string() || entry.as_object().is_some_and(|m| m.len() == 1);
        // More than one key is a mistake in the indentation: left as written, for the
        // conversion to say so.
        let ends = pair.and_then(|p| arrow(p)).filter(|_| one);
        let (Some(pair), Some((a, b))) = (pair, ends) else {
            joins.push(entry.clone());
            continue;
        };
        let line = plain.line(&[key("connects"), at(i)]);
        let became = format!("{} -> {}", land(a, line)?, land(b, line)?);
        if became == format!("{a} -> {b}") {
            joins.push(entry.clone());
            continue;
        }
        moved.rewritten.insert(i, (pair.clone(), became.clone()));
        joins.push(match entry {
            Value::String(_) => Value::from(became),
            other => Value::Object(object([(became.as_str(), other[pair.as_str()].clone())])),
        });
    }
    // A connection of a block keeps its id: nothing written in the design may take it, or its
    // label and waivers would move.
    let theirs: HashMap<&str, &str> = inner
        .iter()
        .map(|one| (one.id.as_str(), one.block.as_str()))
        .collect();
    let taken = |id: &str, line: Option<usize>| match theirs.get(id) {
        Some(block) => Err(DesignError::new(
            format!("'{id}' is a connection block '{block}' already makes"),
            line,
        )),
        None => Ok(()),
    };
    for (i, entry) in joins.iter().enumerate() {
        let (pair, detail) = match entry {
            Value::String(pair) => (Some(pair), None),
            other => first(other).map_or((None, None), |(k, v)| (Some(k), Some(v))),
        };
        if let Some((a, b)) = pair.and_then(|p| arrow(p)) {
            let own = detail
                .and_then(|d| d.get("unique-id"))
                .filter(|v| !v.is_null())
                .map_or_else(|| format!("r-{a}-{b}"), js::text);
            taken(&own, plain.line(&[key("connects"), at(i)]))?;
        }
    }

    // A full relationship that connects a use, moved to its exposed part.
    let relationships = match data.get("relationships") {
        Some(Value::Array(list)) => {
            let mut out = Vec::new();
            for (i, relationship) in list.iter().enumerate() {
                let line = plain.line(&[key("relationships"), at(i)]);
                if let Some(id) = relationship.get("unique-id").and_then(Value::as_str) {
                    taken(id, line)?;
                }
                let mut relationship = relationship.clone();
                if let Some(kind) = relationship.get_mut("relationship-type") {
                    let move_to = |node: &mut Value| -> Result<(), DesignError> {
                        // Only a name can be a use of a block; anything else stays as written.
                        if let Some(name) = node.as_str() {
                            *node = Value::from(land(name, line)?);
                        }
                        Ok(())
                    };
                    if let Some(joined) = kind.get_mut("connects") {
                        for side in ["source", "destination"] {
                            if let Some(node) = joined.get_mut(side).and_then(|s| s.get_mut("node"))
                            {
                                move_to(node)?;
                            }
                        }
                    }
                    if let Some(interacts) =
                        kind.get_mut("interacts").and_then(Value::as_object_mut)
                    {
                        if let Some(actor) = interacts.get_mut("actor") {
                            move_to(actor)?;
                        }
                        if let Some(nodes) = interacts.get_mut("nodes") {
                            let mut all: Vec<Value> =
                                listed(Some(nodes)).into_iter().cloned().collect();
                            all.iter_mut().try_for_each(move_to)?;
                            *nodes = Value::Array(all);
                        }
                    }
                }
                out.push(relationship);
            }
            Some(Value::Array(out))
        }
        _ => None,
    };
    moved.first = joins.len();
    for one in &inner {
        brought(&mut from, &one.id, &one.block);
        joins.push(one.entry.clone());
        moved.added.push(one.owner.clone());
    }

    // A step of a journey that names a use, moved to its exposed part as a connection would be.
    let flows = match data.get("flows").and_then(Value::as_object) {
        Some(journeys) => {
            let mut journeys = journeys.clone();
            for (id, journey) in journeys.iter_mut() {
                let Some(Value::Array(steps)) = journey.get_mut("steps") else {
                    continue;
                };
                for (i, step) in steps.iter_mut().enumerate() {
                    let Some(map) = step.as_object().filter(|m| m.len() == 1) else {
                        continue;
                    };
                    let Some((pair, detail)) = map.iter().next() else {
                        continue;
                    };
                    let Some((a, b)) = arrow(pair) else {
                        continue;
                    };
                    let line = plain.line(&[key("flows"), key(id), key("steps"), at(i)]);
                    let became = format!("{} -> {}", land(a, line)?, land(b, line)?);
                    *step = Value::Object(object([(became.as_str(), detail.clone())]));
                }
            }
            Some(Value::Object(journeys))
        }
        None => None,
    };

    let mut data = data.as_object().cloned().unwrap_or_default();
    data.insert("nodes".into(), Value::Object(js::ordered(nodes)));
    if !joins.is_empty() {
        data.insert("connects".into(), Value::Array(joins));
    }
    if let Some(relationships) = relationships {
        data.insert("relationships".into(), relationships);
    }
    if let Some(flows) = flows {
        data.insert("flows".into(), flows);
    }
    Ok((Source::moved(document, Value::Object(data), moved), from))
}
