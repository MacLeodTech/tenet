//! A design's data as CALM: `convert` of `yaml-to-calm.mjs`.

use super::blocks;
use super::controls::{self, Holder};
use super::library::Library;
use super::source::{Part, Source, at, key};
use super::{
    DesignError, Finding, arrow, context, flows, js, listed, map, object, truthy, yaml, zones,
};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const SCHEMA: &str = "https://calm.finos.org/release/1.2/meta/calm.json";
/// Keys of the short form; everything else at the top level is CALM and passes through.
const OWN_KEYS: [&str; 11] = [
    "approved",
    "nodes",
    "connects",
    "relationships",
    "standards",
    "blocks",
    "waivers",
    "accepted",
    "pattern",
    "environments",
    "zones",
];
const CALM_KEYS: [&str; 13] = [
    "$schema",
    "$id",
    "title",
    "description",
    "name",
    "unique-id",
    "metadata",
    "flows",
    "controls",
    "adrs",
    "timelines",
    "context",
    "flow-style",
];
/// What the design says for the checks that come later.
pub struct Meta {
    /// Node or connection id to the block that brought it in.
    pub blocks: Vec<(String, String)>,
    pub pattern: Value,
    pub waivers: Value,
    pub accepted: Value,
}

pub struct Converted {
    pub arch: Value,
    pub meta: Meta,
    pub findings: Vec<Finding>,
    pub places: Places,
}

/// Where each part and each control of a design is written.
pub struct Places {
    parts: HashMap<String, usize>,
    controls: HashMap<(String, String), usize>,
    top: usize,
}

impl Places {
    /// The line of the control's entry, else of the part, else of the title.
    pub fn at(&self, element: &Value, control: &Value) -> usize {
        let key = (element.to_string(), control.to_string());
        let part = || self.parts.get(&key.0);
        *self.controls.get(&key).or_else(part).unwrap_or(&self.top)
    }
}

/// The node ids a full-form CALM relationship names.
fn endpoints(kind: &Value) -> Vec<&Value> {
    let holder = ["composed-of", "deployed-in"]
        .iter()
        .find_map(|name| kind.get(name).filter(|v| !v.is_null()));
    let (connects, interacts) = (&kind["connects"], &kind["interacts"]);
    let one = [
        connects["source"].get("node"),
        connects["destination"].get("node"),
        interacts.get("actor"),
    ];
    fn many(value: Option<&Value>) -> Vec<&Value> {
        match value {
            Some(Value::Array(items)) => items.iter().collect(),
            Some(other) => vec![other],
            None => Vec::new(),
        }
    }
    let mut ids: Vec<&Value> = one.into_iter().flatten().collect();
    ids.extend(many(interacts.get("nodes")));
    if let Some(holder) = holder {
        ids.extend(holder.get("container"));
        ids.extend(many(holder.get("nodes")));
    }
    ids
}

fn line_error(source: &Source, message: impl Into<String>, path: &[Part]) -> DesignError {
    DesignError::new(message, source.line(path))
}

fn key_error(source: &Source, message: impl Into<String>, path: &[Part]) -> DesignError {
    DesignError::new(message, source.key_line(path))
}

#[derive(Default)]
struct Relationships {
    list: Vec<Value>,
    used: HashSet<String>,
}

impl Relationships {
    fn unique_id(&mut self, base: Value) -> Value {
        let text = js::text(&base);
        let mut id = base;
        for n in 2.. {
            if self.used.insert(id.to_string()) {
                break;
            }
            id = Value::from(format!("{text}-{n}"));
        }
        id
    }
}

pub fn convert(text: &str, library: &Library) -> Result<Converted, DesignError> {
    let document = yaml::read(text)?;
    let written = Source::new(&document);
    let (source, from) = blocks::expand(&document, library)?;
    from_source(&written, &source, library, from)
}

/// `written` is the file as it is, `source` the same with its blocks written out.
fn from_source(
    written: &Source,
    source: &Source,
    library: &Library,
    blocks: Vec<(String, String)>,
) -> Result<Converted, DesignError> {
    let data = &source.data;
    let empty = Map::new();
    let node_map = match data.get("nodes") {
        None => &empty,
        Some(nodes) => map(nodes).ok_or_else(|| {
            line_error(
                source,
                "\"nodes\" must be a map of id to node",
                &[key("nodes")],
            )
        })?,
    };
    let require = |id: &str, line: Option<usize>| match node_map.contains_key(id) {
        true => Ok(()),
        false => Err(DesignError::new(format!("no node called '{id}'"), line)),
    };
    let expand = |list: &Value, path: &[Part]| controls::expand(list, path, source, library);

    let mut relationships = Relationships::default();
    let mut nodes = Vec::new();
    let mut contains_of = Vec::new();
    for (id, spec) in node_map {
        let here = |more: &[&str]| {
            let mut path = vec![key("nodes"), key(id)];
            path.extend(more.iter().map(|k| key(k)));
            path
        };
        let Some(spec) = map(spec) else {
            let message = format!("node '{id}' must be a map");
            return Err(line_error(source, message, &here(&[])));
        };
        let node_type = spec.get("node-type").or_else(|| spec.get("type"));
        let Some(node_type) = node_type.filter(|t| truthy(t)) else {
            let message = format!("node '{id}' has no type");
            return Err(key_error(source, message, &here(&[])));
        };
        if !node_type.is_string() {
            let message = format!("the type of node '{id}' must be text");
            return Err(line_error(source, message, &here(&[])));
        }
        let icon = spec.get("icon");
        let known = |icon: &Value| icon.as_str().is_some_and(|i| ICONS.contains(&i));
        if icon.is_some_and(|i| !known(i)) {
            let message = format!("\"icon\" of node '{id}' is not one of {}", ICONS.join(", "));
            return Err(line_error(source, message, &here(&["icon"])));
        }
        let contains = spec.get("contains").filter(|c| truthy(c));
        let contains = match contains {
            Some(Value::Array(members)) => Some(members),
            Some(_) => {
                let message = format!("\"contains\" of node '{id}' must be a list");
                return Err(line_error(source, message, &here(&["contains"])));
            }
            None => None,
        };
        let name = spec.get("name").map_or_else(|| id.clone(), js::text);
        let description = spec.get("description").cloned();
        let mut node = object([
            ("unique-id", Value::from(id.clone())),
            ("node-type", node_type.clone()),
            ("name", Value::from(name.clone())),
            (
                "description",
                description.unwrap_or_else(|| Value::from(name)),
            ),
        ]);
        const TAKEN: [&str; 7] = [
            "type",
            "node-type",
            "name",
            "description",
            "controls",
            "contains",
            "runtime",
        ];
        for (k, v) in spec {
            if !TAKEN.contains(&k.as_str()) {
                node.insert(k.clone(), v.clone());
            }
        }
        if let Some(runtime) = spec.get("runtime") {
            if !runtime.is_object() {
                let message = format!("\"runtime\" of node '{id}' must be a map");
                return Err(line_error(source, message, &here(&["runtime"])));
            }
            // CALM keeps this in metadata, which is either a list of maps or one map.
            let metadata = match node.get("metadata") {
                Some(Value::Object(map)) => {
                    let mut map = map.clone();
                    map.insert("runtime".into(), runtime.clone());
                    Value::Object(map)
                }
                other => {
                    let mut list: Vec<Value> = listed(other).into_iter().cloned().collect();
                    list.push(json!({"runtime": runtime}));
                    Value::Array(list)
                }
            };
            node.insert("metadata".into(), metadata);
        }
        if let Some(list) = spec.get("controls").filter(|c| truthy(c)) {
            node.insert("controls".into(), expand(list, &here(&["controls"]))?);
        }
        if let Some(members) = contains {
            for (i, member) in members.iter().enumerate() {
                let mut path = here(&["contains"]);
                path.push(at(i));
                let line = source.line(&path);
                match member.as_str() {
                    Some(member) => require(member, line)?,
                    None => {
                        let message = format!("no node called '{}'", js::text(member));
                        return Err(DesignError::new(message, line));
                    }
                }
            }
            let id_of = relationships.unique_id(Value::from(format!("c-{id}")));
            contains_of.push(id.clone());
            relationships.list.push(json!({"unique-id": id_of,
                "relationship-type": {"composed-of": {"container": id, "nodes": members}}}));
        }
        nodes.push(Value::Object(node));
    }
    let composed = relationships.list.len();

    let connects = data.get("connects").filter(|v| !v.is_null());
    let is_list = written
        .data
        .get("connects")
        .is_none_or(|_| written.is_list(&[key("connects")]));
    if !is_list {
        let message = "\"connects\" must be a list";
        return Err(line_error(source, message, &[key("connects")]));
    }
    let connects: &[Value] = connects
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let mut connection_ids = Vec::new();
    for (i, entry) in connects.iter().enumerate() {
        let line = source.line(&[key("connects"), at(i)]);
        let fail = |message: String| Err(DesignError::new(message, line));
        let (pair, detail) = controls::single(entry, line, "connection")?;
        if !matches!(detail, Value::Null | Value::String(_) | Value::Object(_)) {
            return fail(format!("'{pair}' takes a protocol or a map"));
        }
        let Some((from, to)) = arrow(&pair) else {
            return fail("a connection is written \"a -> b\"".into());
        };
        require(from, line)?;
        require(to, line)?;
        let mut rest = match detail {
            Value::Object(map) => map,
            other if truthy(&other) => object([("protocol", other)]),
            _ => Map::new(),
        };
        let list = rest.shift_remove("controls");
        let id = rest.shift_remove("unique-id").filter(|v| !v.is_null());
        let id = id.unwrap_or_else(|| Value::from(format!("r-{from}-{to}")));
        let id = relationships.unique_id(id);
        let mut relationship = object([
            ("unique-id", id.clone()),
            (
                "relationship-type",
                json!({"connects": {"source": {"node": from}, "destination": {"node": to}}}),
            ),
        ]);
        relationship.extend(rest);
        if let Some(list) = list.filter(truthy) {
            let path = [key("connects"), at(i), key(&pair), key("controls")];
            relationship.insert("controls".into(), expand(&list, &path)?);
        }
        connection_ids.push((id, pair));
        relationships.list.push(Value::Object(relationship));
    }

    let full = match data.get("relationships") {
        None | Some(Value::Null) => &[] as &[Value],
        Some(Value::Array(list)) => list,
        Some(_) => {
            let message = "\"relationships\" must be a list";
            return Err(line_error(source, message, &[key("relationships")]));
        }
    };
    // Where each relationship written in full starts in the list.
    let first_full = relationships.list.len();
    for (i, relationship) in full.iter().enumerate() {
        let line = source.line(&[key("relationships"), at(i)]);
        let fail = |message: &str| Err(DesignError::new(message, line));
        let kind = relationship.get("relationship-type");
        let Some(kind) = kind.filter(|k| k.is_object()) else {
            return fail("a full relationship is a map with a \"relationship-type\"");
        };
        if !truthy(&relationship["unique-id"]) {
            return fail("a full relationship needs a \"unique-id\"");
        }
        for id in endpoints(kind) {
            require(&js::text(id), line)?;
        }
        relationships.list.push(relationship.clone());
    }
    let pattern = data.get("pattern");
    if pattern.is_some_and(|p| !p.is_string()) {
        let message = "\"pattern\" must be a file name";
        return Err(line_error(source, message, &[key("pattern")]));
    }
    for name in ["waivers", "accepted"] {
        if data.get(name).is_some_and(|v| !v.is_array()) {
            let message = format!("\"{name}\" must be a list");
            return Err(line_error(source, message, &[key(name)]));
        }
    }

    context::check(data).map_err(|(message, path)| line_error(source, message, &path))?;
    // Journeys written by the names of parts become CALM's list; one written as CALM's list
    // passes through.
    let journeys = match data.get("flows").and_then(Value::as_object) {
        Some(written) => Some(flows::convert(
            written,
            node_map,
            &relationships.list,
            &expand,
            &|path| match path.len() {
                2 => source.key_line(path),
                _ => source.line(path),
            },
        )?),
        None => None,
    };

    let mut arch = object([("$schema", Value::from(SCHEMA))]);
    for (k, v) in data.as_object().into_iter().flatten() {
        if !OWN_KEYS.contains(&k.as_str()) {
            arch.insert(k.clone(), v.clone());
        }
    }
    // The design as a whole takes the same short list as a part does.
    if let Some(list @ Value::Array(_)) = data.get("controls") {
        arch.insert("controls".into(), expand(list, &[key("controls")])?);
    }
    if let Some(context) = data.get("context") {
        let context = if context.is_null() {
            json!({})
        } else {
            context.clone()
        };
        arch.insert("context".into(), context);
    }
    let by_name = journeys.is_some();
    if let Some(journeys) = journeys {
        arch.insert("flows".into(), Value::Array(journeys));
        // Written by name, journeys are drawn without being asked to be.
        if arch.get("flow-style").is_none_or(Value::is_null) {
            arch.insert("flow-style".into(), "context".into());
        }
    }
    arch.insert("nodes".into(), Value::Array(nodes));
    arch.insert("relationships".into(), Value::Array(relationships.list));
    // Keys that are numbers come first in every map, however it was built.
    let mut arch = js::normal(Value::Object(arch));

    zones::own_keys(&arch)
        .map_err(|message| line_error(source, message, &[key("relationships")]))?;
    if data.get("environments").is_some() || data.get("zones").is_some() {
        zones::apply(&mut arch, data).map_err(|(message, path)| {
            match path.first() == Some(&key("nodes")) {
                true => key_error(source, message, &path),
                false => line_error(source, message, &path),
            }
        })?;
    }
    flows::check_style(&arch)
        .map_err(|message| key_error(source, message, &[key("flow-style")]))?;

    // Node and connection controls were checked above, with their lines; these are the other places.
    let places = locate(source, &arch, &contains_of, &connection_ids, composed);
    let elements = |name: &str| listed(arch.get(name));
    let design_line = source.line(&[key("controls")]);
    let mut holders = vec![Holder {
        value: &arch,
        element: None,
        line: design_line,
    }];
    let id_of = |v: &Value| v.get("unique-id").cloned().unwrap_or_default();
    let part = |value, line: Option<usize>| Holder {
        value,
        element: Some(id_of(value)),
        line: line.or(Some(places.at(&id_of(value), &Value::Null))),
    };
    holders.extend(elements("nodes").into_iter().map(|n| part(n, None)));
    for (i, relationship) in elements("relationships").into_iter().enumerate() {
        let line = i
            .checked_sub(first_full)
            .and_then(|n| source.line(&[key("relationships"), at(n), key("controls")]));
        holders.push(part(relationship, line));
    }
    if arch.get("flows").is_some_and(Value::is_array) {
        for (i, flow) in elements("flows").into_iter().enumerate() {
            let line = match by_name {
                true => {
                    let id = js::text(&flow["unique-id"]);
                    source.line(&[key("flows"), key(&id), key("controls")])
                }
                false => source.line(&[key("flows"), at(i), key("controls")]),
            };
            holders.push(part(flow, line));
        }
    }
    let changed = controls::review(&holders, library, &|element, id| {
        Some(places.at(element, &Value::from(id)))
    })?;

    let mut findings: Vec<Finding> = data
        .as_object()
        .into_iter()
        .flat_map(Map::keys)
        .filter(|k| !OWN_KEYS.contains(&k.as_str()) && !CALM_KEYS.contains(&k.as_str()))
        .map(|k| {
            let message =
                format!("\"{k}\" is not a known key, so it does nothing here; check the spelling");
            let mut finding = Finding::warning("validate", Value::Null, message);
            finding.line = source.key_line(&[key(k)]);
            finding
        })
        .collect();
    if arch.get("context").is_some_and(truthy) {
        let from = blocks.iter().cloned().collect();
        context::check_boxes(&arch, &from)
            .map_err(|(message, id)| key_error(source, message, &[key("nodes"), key(&id)]))?;
        let elements = listed(arch.get("nodes"))
            .into_iter()
            .chain(listed(arch.get("relationships")));
        for (element, name, meant) in context::misspellings(elements) {
            let message = format!(
                "\"{name}\" is not a key the context view reads; did you mean \"{meant}\"?"
            );
            let line = places.at(&element, &Value::Null);
            let mut finding = Finding::warning("validate", element, message);
            finding.line = Some(line);
            findings.push(finding);
        }
    }
    findings.extend(changed);

    let listed_or_empty = |name: &str| match data.get(name) {
        None | Some(Value::Null) => json!([]),
        Some(list) => list.clone(),
    };
    let meta = Meta {
        blocks,
        pattern: pattern.cloned().unwrap_or_default(),
        waivers: listed_or_empty("waivers"),
        accepted: listed_or_empty("accepted"),
    };
    Ok(Converted {
        arch,
        meta,
        findings,
        places,
    })
}

/// The values of `icon:`, as `kinds.mjs` lists them.
const ICONS: [&str; 24] = [
    "person",
    "webapp",
    "service",
    "function",
    "database",
    "cache",
    "storage",
    "queue",
    "gateway",
    "secrets",
    "logs",
    "cluster",
    "directory",
    "data",
    "network",
    "router",
    "switch",
    "firewall",
    "identity",
    "registry",
    "dns",
    "vpn",
    "job",
    "system",
];

/// The controls written at a path, in the short list form or CALM's map form.
fn note(places: &mut Places, source: &Source, element: &Value, path: &[Part], written: &Value) {
    let mut put = |id: &Value, more: &[Part]| {
        let mut full = path.to_vec();
        full.extend_from_slice(more);
        if let Some(line) = source.line(&full) {
            places
                .controls
                .entry((element.to_string(), id.to_string()))
                .or_insert(line);
        }
    };
    match written {
        Value::Array(entries) => {
            for (i, entry) in entries.iter().enumerate() {
                let id = match entry {
                    Value::String(id) => Some(id.clone()),
                    Value::Object(map) => map.keys().next().cloned(),
                    _ => None,
                };
                if let Some(id) = id {
                    put(&Value::from(id), &[at(i)]);
                }
            }
        }
        Value::Object(domains) => {
            for (name, domain) in domains {
                for (i, requirement) in listed(domain.get("requirements")).into_iter().enumerate() {
                    if let Some(id) = requirement["config"].get("control-id") {
                        put(id, &[key(name), key("requirements"), at(i)]);
                    }
                }
            }
        }
        _ => {}
    }
}

fn locate(
    source: &Source,
    arch: &Value,
    contains_of: &[String],
    connection_ids: &[(Value, String)],
    composed: usize,
) -> Places {
    let data = &source.data;
    let mut places = Places {
        parts: HashMap::new(),
        controls: HashMap::new(),
        top: 1,
    };
    let part = |places: &mut Places, id: &Value, line: Option<usize>| {
        if let Some(line) = line {
            places.parts.insert(id.to_string(), line);
        }
    };
    for (id, spec) in data["nodes"].as_object().into_iter().flatten() {
        let element = Value::from(id.clone());
        part(
            &mut places,
            &element,
            source.key_line(&[key("nodes"), key(id)]),
        );
        if let Some(written) = spec.get("controls") {
            let path = [key("nodes"), key(id), key("controls")];
            note(&mut places, source, &element, &path, written);
        }
    }
    // Connections come out in this order: what "contains" makes, "connects", "relationships".
    let relationships = listed(arch.get("relationships"));
    for (id, relationship) in contains_of.iter().zip(&relationships) {
        let line = source.key_line(&[key("nodes"), key(id), key("contains")]);
        part(&mut places, &relationship["unique-id"], line);
    }
    debug_assert_eq!(contains_of.len(), composed);
    let connects = listed(data.get("connects"));
    for (i, ((id, pair), entry)) in connection_ids.iter().zip(&connects).enumerate() {
        part(&mut places, id, source.line(&[key("connects"), at(i)]));
        if let Some(written) = entry.get(pair).and_then(|d| d.get("controls")) {
            let path = [key("connects"), at(i), key(pair), key("controls")];
            note(&mut places, source, id, &path, written);
        }
    }
    for list in ["relationships", "flows"] {
        let items = data.get(list).and_then(Value::as_array);
        for (i, item) in items.into_iter().flatten().enumerate() {
            let Some(id) = item.get("unique-id") else {
                continue;
            };
            part(&mut places, id, source.line(&[key(list), at(i)]));
            if let Some(written) = item.get("controls") {
                let path = [key(list), at(i), key("controls")];
                note(&mut places, source, id, &path, written);
            }
        }
    }
    for (id, journey) in data["flows"].as_object().into_iter().flatten() {
        let element = Value::from(id.clone());
        part(
            &mut places,
            &element,
            source.key_line(&[key("flows"), key(id)]),
        );
        if let Some(written) = journey.get("controls") {
            let path = [key("flows"), key(id), key("controls")];
            note(&mut places, source, &element, &path, written);
        }
    }
    if let Some(written) = data.get("controls") {
        note(
            &mut places,
            source,
            &Value::Null,
            &[key("controls")],
            written,
        );
    }
    places.top = match data.get("title") {
        Some(_) => source.key_line(&[key("title")]),
        None => source.line(&[]),
    }
    .unwrap_or(1);
    places
}
