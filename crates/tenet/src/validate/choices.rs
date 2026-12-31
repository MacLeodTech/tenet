//! A pattern may offer choices. An architecture answers them in relationships that have
//! `options`, and is then held only to what it chose.

use serde_json::{Value, json};

const KEYWORDS: [&str; 2] = ["oneOf", "anyOf"];
const OPTIONS: &str = "/properties/relationship-type/properties/options";

fn relationships(arch: &Value) -> &[Value] {
    arch["relationships"].as_array().map_or(&[], Vec::as_slice)
}

fn is_decision(relationship: &Value) -> bool {
    relationship["relationship-type"]["options"].is_array()
}

fn alternatives(item: &Value) -> Option<&Vec<Value>> {
    KEYWORDS
        .iter()
        .find_map(|k| item.get(k))
        .and_then(Value::as_array)
}

/// The items of a list, each choice replaced by those of its alternatives that were chosen.
fn chosen(
    items: &[Value],
    wanted: &dyn Fn(&Value) -> Result<bool, String>,
) -> Result<Vec<Value>, String> {
    let mut kept = Vec::new();
    for item in items {
        match alternatives(item) {
            None => kept.push(item.clone()),
            Some(choices) => {
                for choice in choices {
                    if wanted(choice)? {
                        kept.push(choice.clone());
                    }
                }
            }
        }
    }
    Ok(kept)
}

fn property<'a>(of: &'a Value, name: &str) -> Result<&'a Value, String> {
    of.get("properties")
        .and_then(|p| p.get(name))
        .ok_or_else(|| format!("a choice in the pattern has no {name}"))
}

fn drop_empty_prefix_items(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if map
                .get("prefixItems")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty)
            {
                map.shift_remove("prefixItems");
            }
            map.values_mut().for_each(drop_empty_prefix_items);
        }
        Value::Array(list) => list.iter_mut().for_each(drop_empty_prefix_items),
        _ => {}
    }
}

/// The pattern narrowed to the choices the architecture made.
pub fn narrowed(arch: &Value, pattern: &Value) -> Result<Value, String> {
    if !relationships(arch).iter().any(is_decision) {
        return Ok(pattern.clone());
    }
    let decisions: Vec<(&Value, &Value)> = relationships(arch)
        .iter()
        .filter(|r| is_decision(r))
        .flat_map(|r| {
            let answers = r["relationship-type"]["options"]
                .as_array()
                .into_iter()
                .flatten();
            answers.map(move |answer| (&r["unique-id"], answer))
        })
        .collect();
    let mut out = pattern.clone();
    let properties = out
        .get_mut("properties")
        .and_then(Value::as_object_mut)
        .ok_or("the pattern has no properties")?;
    for kind in ["nodes", "relationships"] {
        let ids: Vec<&Value> = decisions
            .iter()
            .flat_map(|(_, a)| a[kind].as_array().into_iter().flatten())
            .collect();
        let Some(list) = properties.get_mut(kind) else {
            continue;
        };
        let mut items = match &list["prefixItems"] {
            Value::Null => Vec::new(),
            Value::Array(items) => items.clone(),
            // JavaScript reads a string as a list of its characters.
            Value::String(text) => text.chars().map(|c| json!(c.to_string())).collect(),
            _ => {
                return Err(format!(
                    "\"prefixItems\" of {kind} in the pattern is not a list"
                ));
            }
        };
        if alternatives(&list["items"]).is_some() {
            items.push(list["items"].clone());
        }
        let wanted = |x: &Value| {
            Ok(property(x, "unique-id")?
                .get("const")
                .is_some_and(|id| ids.contains(&id)))
        };
        let items = chosen(&items, &wanted)?;
        list.as_object_mut()
            .ok_or("a list in the pattern is not an object")?
            .insert("prefixItems".into(), json!(items));
    }
    if let Some(items) = properties
        .get_mut("relationships")
        .and_then(|r| r.get_mut("prefixItems"))
    {
        for relationship in items.as_array_mut().into_iter().flatten() {
            if relationship.pointer(OPTIONS).is_none() {
                continue;
            }
            let id = relationship.pointer("/properties/unique-id/const").cloned();
            let answered: Vec<&Value> = decisions
                .iter()
                .filter(|(of, _)| Some(*of) == id.as_ref())
                .map(|(_, a)| &a["description"])
                .collect();
            let wanted = |x: &Value| {
                Ok(property(x, "description")?
                    .get("const")
                    .is_some_and(|d| answered.contains(&d)))
            };
            let options = relationship
                .pointer_mut(OPTIONS)
                .ok_or("the pattern's options cannot be read")?;
            let offered = match &options["prefixItems"] {
                Value::Null => Vec::new(),
                Value::Array(items) => items.clone(),
                _ => return Err("\"prefixItems\" of a decision's options is not a list".into()),
            };
            let kept = chosen(&offered, &wanted)?;
            options
                .as_object_mut()
                .ok_or("the pattern's options are not an object")?
                .insert("prefixItems".into(), json!(kept));
        }
    }
    drop_empty_prefix_items(&mut out);
    Ok(out)
}

/// The decisions of the pattern that offer `oneOf`.
fn one_of(pattern: &Value) -> Vec<&Value> {
    let lists = std::iter::once(pattern).chain(pattern["allOf"].as_array().into_iter().flatten());
    let relationships = lists
        .filter_map(|s| s.pointer("/properties/relationships/prefixItems"))
        .find_map(Value::as_array);
    relationships
        .into_iter()
        .flatten()
        .filter(|r| {
            let offered = r.pointer(OPTIONS).and_then(|o| o["prefixItems"].as_array());
            offered
                .into_iter()
                .flatten()
                .any(|item| item.get("oneOf").is_some())
        })
        .filter_map(|r| r.pointer("/properties/unique-id/const"))
        .collect()
}

/// The positions of the `oneOf` decisions the architecture did not answer exactly once.
pub fn without_one_answer(arch: &Value, pattern: &Value) -> Vec<(usize, String)> {
    let offered = one_of(pattern);
    relationships(arch)
        .iter()
        .enumerate()
        .filter(|(_, r)| {
            is_decision(r)
                && r["relationship-type"]["options"]
                    .as_array()
                    .map_or(0, Vec::len)
                    != 1
        })
        .filter(|(_, r)| offered.contains(&&r["unique-id"]))
        .map(|(i, r)| (i, super::walk::text(&r["unique-id"])))
        .collect()
}
