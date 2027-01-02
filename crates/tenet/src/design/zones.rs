//! Environments, network zones and the firewalls on their borders: `zones.mjs`.

use super::source::{Part, at, key};
use super::{js, listed, object, truthy};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const PLACES: &str = "tenet-zones";
const CROSSING: &str = "tenet-crossing";
/// Outside every environment: people, third parties.
pub const OUTSIDE: [&str; 2] = ["internet", "external"];
const ENVIRONMENT_KEYS: [&str; 3] = ["name", "production", "shared"];
const ZONE_KEYS: [&str; 3] = ["name", "cloud", "dmz"];
const FLAGS: [&str; 3] = ["production", "shared", "dmz"];

/// A value tenet keeps in an element's metadata, which CALM allows as one map or a list of them.
fn meta_of<'a>(element: &'a Value, name: &str) -> Option<&'a Value> {
    listed(element.get("metadata"))
        .into_iter()
        .find_map(|m| m.as_object()?.get(name))
        .filter(|v| !v.is_null())
}

fn set_meta(element: &mut Value, name: &str, value: Value) {
    let Some(element) = element.as_object_mut() else {
        return;
    };
    if let Some(Value::Object(metadata)) = element.get_mut("metadata") {
        metadata.insert(name.into(), value);
        return;
    }
    let mut list: Vec<Value> = listed(element.get("metadata"))
        .into_iter()
        .cloned()
        .collect();
    list.push(Value::Object(object([(name, value)])));
    element.insert("metadata".into(), Value::Array(list));
}

/// The hops of a connection across a zoned design: each pair it joins, and what stands between them.
pub fn hops_of(relationship: &Value) -> &[Value] {
    meta_of(relationship, CROSSING)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

pub fn zones_of(arch: &Value) -> Option<&Value> {
    meta_of(arch, PLACES)
}

/// The design as one environment sees it: without the parts, firewalls and connections of the others.
pub fn only_environment(arch: &Value, id: &str) -> Result<Value, String> {
    let Some(model) = zones_of(arch).filter(|m| truthy(m)) else {
        return Err("--environment needs a design with environments and zones".into());
    };
    let names: Vec<String> = listed(model.get("environments"))
        .into_iter()
        .map(|e| js::text(&e["id"]))
        .collect();
    if !names.iter().any(|name| name == id) {
        return Err(format!(
            "there is no environment called '{id}'; the design has {}",
            names.join(", ")
        ));
    }
    let nodes = listed(arch.get("nodes"));
    let mut gone: HashSet<&Value> = nodes
        .iter()
        .filter(|n| n.get("environment").is_some_and(|e| e != id))
        .map(|n| &n["unique-id"])
        .collect();

    // The members of a group, and the group.
    fn held(relationship: &Value) -> Option<(&str, &Value)> {
        let kind = &relationship["relationship-type"];
        ["composed-of", "deployed-in"]
            .into_iter()
            .find_map(|name| Some((name, kind.get(name).filter(|held| truthy(held))?)))
    }
    let mut relationships = Vec::new();
    for relationship in listed(arch.get("relationships")) {
        if let Some((kind, group)) = held(relationship) {
            let left: Vec<Value> = listed(group.get("nodes"))
                .into_iter()
                .filter(|n| !gone.contains(*n))
                .cloned()
                .collect();
            if !left.is_empty() && !gone.contains(&group["container"]) {
                let mut kept = relationship.clone();
                kept["relationship-type"][kind]["nodes"] = left.into();
                relationships.push(kept);
            }
            continue;
        }
        let kind = &relationship["relationship-type"];
        let ends: Vec<&Value> = if let Some(c) = kind.get("connects") {
            vec![&c["source"]["node"], &c["destination"]["node"]]
        } else if let Some(i) = kind.get("interacts") {
            std::iter::once(&i["actor"])
                .chain(listed(i.get("nodes")))
                .collect()
        } else {
            Vec::new()
        };
        if !ends.iter().any(|end| gone.contains(*end)) {
            relationships.push(relationship.clone());
        }
    }
    // A group of the other environments' parts only has nothing left to stand for.
    let holders = |list: &[&Value]| -> HashSet<Value> {
        list.iter()
            .filter_map(|r| held(r)?.1.get("container").cloned())
            .collect()
    };
    let before = holders(&listed(arch.get("relationships")));
    let after = holders(&relationships.iter().collect::<Vec<_>>());
    gone.extend(before.difference(&after));

    let nodes: Vec<Value> = nodes
        .iter()
        .filter(|n| !gone.contains(&n["unique-id"]))
        .map(|n| (*n).clone())
        .collect();
    let mut one = arch.clone();
    one["nodes"] = nodes.into();
    one["relationships"] = relationships.into();
    Ok(one)
}

/// The ids of the parts that sit on a border.
pub(crate) fn firewalls(arch: &Value) -> HashSet<String> {
    zones_of(arch)
        .map(|model| listed(model.get("firewalls")))
        .unwrap_or_default()
        .into_iter()
        .map(|f| js::text(&f["id"]))
        .collect()
}

/// Refuse a design that writes what only tenet may: the checks would believe it.
pub(crate) fn own_keys(arch: &Value) -> Result<(), String> {
    let elements = std::iter::once(arch)
        .chain(listed(arch.get("nodes")))
        .chain(listed(arch.get("relationships")));
    for element in elements {
        if let Some(name) = [PLACES, CROSSING]
            .into_iter()
            .find(|name| meta_of(element, name).is_some())
        {
            return Err(format!(
                "\"{name}\" in metadata is written by tenet; take it out"
            ));
        }
    }
    Ok(())
}

type Failed = (String, Vec<Part>);
/// Each declared name with its settings.
type Settings = Vec<(String, Map<String, Value>)>;

/// The environments or zones as a list, in the order written.
fn declared(written: &Value, what: &str, known: &[&str]) -> Result<Settings, Failed> {
    let list = format!("{what}s");
    let Some(map) = written.as_object().filter(|m| !m.is_empty()) else {
        let message = format!("\"{list}\" must be a map of name to settings");
        return Err((message, vec![key(&list)]));
    };
    map.iter()
        .map(|(id, settings)| {
            let fail = |message: String| Err((message, vec![key(&list), key(id)]));
            let settings = match settings {
                Value::Null => Map::new(),
                Value::Object(map) => map.clone(),
                _ => return fail(format!("the settings of {what} '{id}' must be a map")),
            };
            if let Some(unknown) = settings.keys().find(|k| !known.contains(&k.as_str())) {
                // A mistyped "production" must not quietly leave an environment unprotected.
                return fail(format!("{what} '{id}' has no key called '{unknown}'"));
            }
            if OUTSIDE.contains(&id.as_str()) {
                return fail(format!("'{id}' is built in and cannot be declared"));
            }
            for flag in FLAGS {
                if settings.get(flag).is_some_and(|v| !v.is_boolean()) {
                    return fail(format!("\"{flag}\" of {what} '{id}' is true or false"));
                }
            }
            Ok((id.clone(), settings))
        })
        .collect()
}

struct Zone {
    id: String,
    name: String,
    cloud: Option<String>,
    dmz: bool,
}

struct Environment {
    id: String,
    name: String,
    production: bool,
    shared: bool,
}

fn name_of(id: &str, settings: &Map<String, Value>) -> String {
    match settings.get("name") {
        None | Some(Value::Null) => id.to_string(),
        Some(name) => js::text(name),
    }
}

/// Read `environments` and `zones` of a design into the architecture's metadata.
pub(crate) fn apply(arch: &mut Value, written: &Value) -> Result<(), Failed> {
    let (Some(environments), Some(zones)) = (written.get("environments"), written.get("zones"))
    else {
        // The error points at the half that is written.
        let there = if written.get("zones").is_none() {
            "environments"
        } else {
            "zones"
        };
        return Err((
            "a zoned design needs both \"environments\" and \"zones\"".into(),
            vec![key(there)],
        ));
    };
    let environments: Vec<Environment> = declared(environments, "environment", &ENVIRONMENT_KEYS)?
        .into_iter()
        .map(|(id, s)| Environment {
            name: name_of(&id, &s),
            production: s.get("production") == Some(&Value::Bool(true)),
            shared: s.get("shared") == Some(&Value::Bool(true)),
            id,
        })
        .collect();
    let layers: Vec<Zone> = declared(zones, "zone", &ZONE_KEYS)?
        .into_iter()
        .map(|(id, s)| Zone {
            name: name_of(&id, &s),
            cloud: s.get("cloud").map(js::text),
            dmz: s.get("dmz") == Some(&Value::Bool(true)) || id == "dmz",
            id,
        })
        .collect();

    let mut clouds: Vec<&String> = Vec::new();
    for cloud in layers.iter().filter_map(|z| z.cloud.as_ref()) {
        if !clouds.contains(&cloud) {
            clouds.push(cloud);
        }
    }
    let all = environments
        .iter()
        .map(|e| ("an environment", e.id.as_str()))
        .chain(layers.iter().map(|z| ("a zone", z.id.as_str())))
        .chain(OUTSIDE.iter().map(|id| ("a zone", *id)))
        .chain(clouds.iter().map(|c| ("a cloud", c.as_str())));
    let mut seen: HashMap<&str, &str> = HashMap::new();
    for (what, id) in all {
        if let Some(other) = seen.insert(id, what) {
            let message = format!("'{id}' is both {other} and {what}; give them different names");
            return Err((message, vec![key("zones")]));
        }
    }

    let (places, walls) = place_parts(arch, &environments, &layers, &seen)?;
    let composed = listed(arch.get("relationships"))
        .iter()
        .filter(|r| truthy(&r["relationship-type"]["composed-of"]))
        .count();
    let wall_ids: HashSet<&str> = walls.iter().filter_map(|w| w["id"].as_str()).collect();
    let relationships = arch.get_mut("relationships").and_then(Value::as_array_mut);
    for (i, relationship) in relationships.into_iter().flatten().enumerate() {
        let kind = &relationship["relationship-type"];
        let mut ends = super::flows::ends(relationship);
        // An interaction that does not say with whom still names its actor.
        let nobody = Value::from("undefined");
        let interacts = &kind["interacts"];
        if truthy(interacts) && matches!(interacts.get("nodes"), None | Some(Value::Null)) {
            ends.push((&interacts["actor"], &nobody));
        }
        let pairs: Vec<(Value, Value)> = ends
            .into_iter()
            .map(|(a, b)| (a.clone(), b.clone()))
            .collect();
        if pairs.is_empty() && !truthy(&kind["interacts"]) {
            continue;
        }
        // Connections of "connects" come after those "contains" makes.
        let path = match i.checked_sub(composed) {
            Some(n) => vec![key("connects"), at(n)],
            None => vec![key("connects")],
        };
        let mut hops = Vec::new();
        for (a, b) in &pairs {
            for end in [a, b].map(js::text) {
                if wall_ids.contains(end.as_str()) {
                    let message =
                        format!("'{end}' sits on a border; connect the parts it separates");
                    return Err((message, path));
                }
                if !places.contains_key(&end) {
                    let message = format!("'{end}' holds other parts; connect one of them");
                    return Err((message, path));
                }
            }
        }
        for (a, b) in &pairs {
            hops.push(hop(&places, &walls, a, b));
        }
        set_meta(relationship, CROSSING, Value::Array(hops));
    }

    let environments: Vec<Value> = environments
        .iter()
        .map(
            |e| json!({"id": e.id, "name": e.name, "production": e.production, "shared": e.shared}),
        )
        .collect();
    let zones: Vec<Value> = layers
        .iter()
        .map(|z| json!({"id": z.id, "name": z.name, "cloud": z.cloud, "dmz": z.dmz}))
        .collect();
    let model = json!({"environments": environments, "zones": zones,
        "places": js::ordered(places), "firewalls": walls});
    set_meta(arch, PLACES, model);
    Ok(())
}

/// Where each part is, and which parts are firewalls. Every other part must say, so none escapes
/// a rule.
fn place_parts(
    arch: &Value,
    environments: &[Environment],
    zones: &[Zone],
    names: &HashMap<&str, &str>,
) -> Result<(Map<String, Value>, Vec<Value>), Failed> {
    let (mut places, mut walls) = (Map::new(), Vec::new());
    let holders: HashSet<String> = listed(arch.get("relationships"))
        .iter()
        .filter_map(|r| r["relationship-type"]["composed-of"].get("container"))
        .filter_map(|c| c.as_str().map(String::from))
        .collect();
    for node in listed(arch.get("nodes")) {
        let id = js::text(&node["unique-id"]);
        let fail = |message: String| Err((message, vec![key("nodes"), key(&id)]));
        let (zone, environment) = (node.get("zone"), node.get("environment"));
        let env = environment.and_then(Value::as_str);
        let found = env.and_then(|name| environments.iter().find(|e| e.id == name));
        let unknown_environment = environment
            .filter(|_| found.is_none())
            .map(|e| format!("there is no environment called '{}'", js::text(e)));
        if let Some(guards) = node.get("guards") {
            if zone.is_some() {
                return fail(format!("'{id}' guards a border, so it takes no zone"));
            }
            let two = guards.as_array().filter(|g| g.len() == 2 && g[0] != g[1]);
            let Some(guards) = two else {
                return fail(format!(
                    "\"guards\" of '{id}' names two zones, two clouds or two environments"
                ));
            };
            let what = |g: &Value| g.as_str().and_then(|g| names.get(g));
            if let Some(unknown) = guards.iter().find(|g| what(g).is_none()) {
                return fail(format!(
                    "'{id}' guards '{}', which is no zone, cloud or environment",
                    js::text(unknown)
                ));
            }
            // A zone and an environment are never the two sides of one border.
            if what(&guards[0]) != what(&guards[1]) {
                return fail(format!(
                    "\"guards\" of '{id}' names two zones, two clouds or two environments"
                ));
            }
            if let Some(message) = unknown_environment {
                return fail(message);
            }
            walls.push(json!({"id": id, "guards": guards, "environment": environment}));
        } else if node.get("contains").is_some() || holders.contains(&id) {
            if zone.is_some() || environment.is_some() {
                return fail(format!(
                    "'{id}' holds other parts, so say where each of those is instead"
                ));
            }
        } else {
            let Some(zone) = zone else {
                return fail(format!("'{id}' has no zone"));
            };
            let name = zone.as_str();
            let outside = name.is_some_and(|z| OUTSIDE.contains(&z));
            let layer = name.and_then(|z| zones.iter().find(|own| own.id == z));
            if !outside && layer.is_none() {
                return fail(format!("there is no zone called '{}'", js::text(zone)));
            }
            if !outside && environment.is_none() {
                return fail(format!("'{id}' has no environment"));
            }
            if outside && environment.is_some() {
                return fail(format!(
                    "'{id}' is in '{}', outside every environment",
                    js::text(zone)
                ));
            }
            if let Some(message) = unknown_environment {
                return fail(message);
            }
            let place = json!({"zone": zone, "environment": environment,
                "cloud": layer.and_then(|l| l.cloud.clone()),
                "production": found.is_some_and(|e| e.production),
                "shared": found.is_some_and(|e| e.shared),
                "dmz": layer.is_some_and(|l| l.dmz)});
            places.insert(id.clone(), place);
        }
    }
    Ok((places, walls))
}

/// The borders between two parts, and the firewalls that stand on one that counts.
fn hop(places: &Map<String, Value>, walls: &[Value], source: &Value, destination: &Value) -> Value {
    let end = |id: &Value| {
        // As written: a number stays a number.
        let mut end = object([("id", id.clone())]);
        end.extend(
            places
                .get(&js::text(id))
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default(),
        );
        Value::Object(end)
    };
    let (from, to) = (end(source), end(destination));
    let border = |name: &str| {
        let (a, b) = (&from[name], &to[name]);
        (!a.is_null() && !b.is_null() && a != b).then(|| json!([a, b]))
    };
    let inside: Vec<Value> = ["zone", "cloud"].into_iter().filter_map(border).collect();
    let between: Vec<Value> = border("environment").into_iter().collect();
    // A firewall inside one environment does not sit between two.
    let counting = if between.is_empty() {
        &inside
    } else {
        &between
    };
    let stands = |wall: &&Value| {
        let guards = listed(wall.get("guards"));
        counting
            .iter()
            .any(|pair| guards.contains(&&pair[0]) && guards.contains(&&pair[1]))
            && (!truthy(&wall["environment"])
                || wall["environment"] == from["environment"]
                || wall["environment"] == to["environment"])
    };
    let firewalls: Vec<&Value> = walls.iter().filter(stands).map(|w| &w["id"]).collect();
    let borders: Vec<&Value> = inside.iter().chain(&between).collect();
    json!({"from": from, "to": to, "borders": borders, "firewalls": firewalls})
}
