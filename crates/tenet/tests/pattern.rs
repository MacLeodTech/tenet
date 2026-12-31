//! CALM's rules for patterns, one failing case each, and an architecture's choices among them.
mod common;
use common::{Run, arch, validate};
use serde_json::{Value, json};

/// A pattern the clean architecture meets: two declared nodes and their connection.
fn pattern() -> Value {
    let node = |id: &str| json!({"type": "object", "properties": {"unique-id": {"const": id}}});
    json!({"type": "object", "properties": {
        "nodes": {"type": "array", "prefixItems": [node("api"), node("db")]},
        "relationships": {"type": "array", "prefixItems": [{"type": "object", "properties": {
            "unique-id": {"const": "api-db"},
            "relationship-type": {"const": {"connects": {"source": {"node": "api"}, "destination": {"node": "db"}}}}}}]}
    }})
}

fn run(change: impl FnOnce(&mut Value)) -> Run {
    let mut p = pattern();
    change(&mut p);
    validate(&arch(), &[("pattern.json", p)])
}

fn check(change: impl FnOnce(&mut Value), code: &str, path: &str, message: &str) {
    let run = run(change);
    assert!(
        run.has(code, path, message),
        "wanted {code} at {path}: {}",
        run.text
    );
}

const NODES: &str = "/properties/nodes/prefixItems";
const RELATIONSHIPS: &str = "/properties/relationships/prefixItems";

#[test]
fn the_clean_pattern_passes() {
    let run = run(|_| {});
    assert_eq!((run.code, run.outputs.len()), (0, 0), "{}", run.text);
}

#[test]
fn a_pattern_needs_nodes_and_relationships() {
    check(
        |p| {
            p["properties"]
                .as_object_mut()
                .unwrap()
                .remove("relationships");
        },
        "pattern-has-nodes-relationships",
        "/properties",
        "Should have nodes and relationships as top level properties on the CALM document",
    );
}

#[test]
fn values_may_not_be_empty_zero_or_placeholders() {
    check(
        |p| p["title"] = json!(""),
        "pattern-has-no-empty-properties",
        "/title",
        "All properties must be set to a nonempty, nonzero value.",
    );
    check(
        |p| p["extra"] = json!(-1),
        "pattern-has-no-placeholder-properties-numerical",
        "/extra",
        "Numerical placeholder (-1) detected in architecture.",
    );
    check(
        |p| p["extra"] = json!("[[ NAME ]]"),
        "pattern-has-no-placeholder-properties-string",
        "/extra",
        "String placeholder detected in architecture.",
    );
}

#[test]
fn a_boolean_property_is_warned_about() {
    check(
        |p| p["properties"]["flag"] = json!({"type": "boolean"}),
        "avoid-boolean-properties",
        "/properties/flag/type",
        "Boolean property detected. Booleans should ideally be avoided as they are closed for extension; have you considered using an enum instead?",
    );
}

#[test]
fn a_relationship_may_only_name_declared_nodes_and_interfaces() {
    let missing = "'nope' does not refer to the unique-id of an existing node.";
    let connects = format!("{RELATIONSHIPS}/0/properties/relationship-type/const/connects");
    let set = |p: &mut Value, value: Value| {
        p["properties"]["relationships"]["prefixItems"][0]["properties"]["relationship-type"]["const"] =
            value
    };
    check(
        |p| {
            set(
                p,
                json!({"connects": {"source": {"node": "nope"}, "destination": {"node": "db"}}}),
            )
        },
        "connects-relationship-references-existing-nodes-in-pattern",
        &format!("{connects}/source/node"),
        missing,
    );
    check(
        |p| {
            set(
                p,
                json!({"composed-of": {"container": "api", "nodes": ["nope"]}}),
            )
        },
        "group-relationship-references-existing-nodes-in-pattern",
        &format!("{RELATIONSHIPS}/0/properties/relationship-type/const/composed-of/nodes/0"),
        missing,
    );
    check(
        |p| set(p, json!({"interacts": {"actor": "nope", "nodes": ["db"]}})),
        "relationship-references-existing-nodes-in-pattern",
        &format!("{RELATIONSHIPS}/0/properties/relationship-type/const/interacts/actor"),
        missing,
    );
    let interfaces = json!({"connects": {"source": {"node": "api", "interfaces": ["i"]}, "destination": {"node": "db"}}});
    check(
        |p| set(p, interfaces.clone()),
        "referenced-interfaces-defined-in-pattern",
        &format!("{connects}/source/interfaces/0"),
        "'i' does not refer to the unique-id of an existing interface.",
    );
    check(
        |p| set(p, interfaces.clone()),
        "referenced-interfaces-defined-on-correct-node-in-pattern",
        &format!("{connects}/source"),
        "Node with unique-id api has no interfaces defined, expected interfaces [i]",
    );
}

#[test]
fn declared_nodes_are_referenced_and_ids_used_once() {
    check(
        |p| {
            p["properties"]["nodes"]["prefixItems"]
                .as_array_mut()
                .unwrap()
                .push(json!({"properties": {"unique-id": {"const": "alone"}}}))
        },
        "pattern-nodes-must-be-referenced",
        &format!("{NODES}/2/properties/unique-id/const"),
        "Node with ID 'alone' is not referenced by any relationships.",
    );
    check(
        |p| {
            p["properties"]["nodes"]["prefixItems"][1]["properties"]["unique-id"]["const"] =
                json!("api")
        },
        "unique-ids-must-be-unique-in-pattern",
        &format!("{NODES}/1/properties/unique-id/const"),
        "Duplicate unique-id detected. ID: api, path: /properties/nodes/prefixItems/1/properties/unique-id/const",
    );
}

/// The pattern with a decision whose options block is the value given.
fn deciding(options: Value) -> impl FnOnce(&mut Value) {
    move |p| {
        p["properties"]["relationships"]["prefixItems"].as_array_mut().unwrap().push(json!({
            "properties": {"unique-id": {"const": "pick"}, "relationship-type": {"properties": {"options": options}}}}))
    }
}

#[test]
fn a_decision_offers_oneof_or_anyof_of_declared_things() {
    let options = format!("{RELATIONSHIPS}/1/properties/relationship-type/properties/options");
    let choice = json!({"properties": {"description": {"const": "a"}, "nodes": {"const": ["api"]}, "relationships": {"const": ["api-db"]}}});
    let one = json!({"prefixItems": [{"oneOf": [choice]}]});
    for (calm, code) in [
        (
            "nodes",
            "nodes-referenced-in-pattern-decision-must-be-in-oneof-or-anyof-block",
        ),
        (
            "relationships",
            "relationships-referenced-in-pattern-decision-must-be-in-oneof-or-anyof-block",
        ),
    ] {
        let id = if calm == "nodes" { "api" } else { "api-db" };
        check(
            deciding(one.clone()),
            code,
            &format!("{options}/prefixItems/0/oneOf/0/properties/{calm}/const/0"),
            &format!(
                "'{id}' is part of a pattern option and must be defined in a oneOf or anyOf block."
            ),
        );
    }
    check(
        deciding(json!({"prefixItems": [{"x": 1}]})),
        "pattern-option-relationship-must-only-have-oneof-or-anyof-items",
        &format!("{options}/prefixItems/0"),
        "At least one of \"oneOf\" or \"anyOf\" must be defined",
    );
    check(
        deciding(json!({"prefixItems": [{"oneOf": [], "anyOf": []}]})),
        "pattern-option-relationship-must-only-have-oneof-or-anyof-items",
        &format!("{options}/prefixItems/0"),
        "Just one of \"oneOf\" and \"anyOf\" must be defined",
    );
    check(
        deciding(json!({"prefixItems": [{"oneOf": []}, {"oneOf": []}]})),
        "pattern-option-relationship-must-have-max-one-item",
        &format!("{options}/prefixItems"),
        "\"prefixItems\" property must be shorter than 1",
    );
    check(
        deciding(json!({"items": {"a": 1}})),
        "pattern-decision-options-must-be-declared-in-prefix-items",
        &format!("{options}/items"),
        "Declare decision options in options prefixItems. calm generate reads prefixItems only, so an options block declared in items is never built.",
    );
}

#[test]
fn declarations_in_items_are_held_to_their_rules() {
    check(
        |p| {
            p["properties"]["nodes"]["maxItems"] = json!(2);
            p["properties"]["nodes"]["items"] =
                json!({"oneOf": [{"properties": {"unique-id": {"const": "x"}}}]});
        },
        "pattern-items-must-fit-within-max-items",
        "/properties/nodes",
        "maxItems is 2 and 2 prefixItems entries already fill it, so no items member can ever be built. Raise maxItems or remove items.",
    );
    check(
        |p| {
            p["properties"]["relationships"]["items"] = json!({"anyOf": [{"properties": {"unique-id": {"const": "d"},
            "relationship-type": {"properties": {"options": {}}}}}]})
        },
        "pattern-decision-must-be-declared-in-prefix-items",
        "/properties/relationships/items/anyOf/0",
        "The decision 'd' is declared in items. Declare a decision in relationships prefixItems, so that an answer can decline it.",
    );
    check(
        |p| p["properties"]["nodes"]["prefixItems"][0] = json!({"oneOf": [true], "anyOf": [true]}),
        "pattern-choice-must-declare-one-keyword",
        &format!("{NODES}/0"),
        "A choice declares both 'oneOf' and 'anyOf'. An element must satisfy both, so some alternatives can never be selected. Declare one keyword.",
    );
}

#[test]
fn an_architecture_answers_a_oneof_decision_once() {
    let choice = |d: &str| json!({"properties": {"description": {"const": d}, "nodes": {"const": []}, "relationships": {"const": ["api-db"]}}});
    let mut p = pattern();
    p["properties"]["relationships"] = json!({"type": "array", "prefixItems": [
        {"properties": {"unique-id": {"const": "pick"}, "relationship-type": {"type": "object", "properties": {
            "options": {"type": "array", "prefixItems": [{"oneOf": [choice("a"), choice("b")]}]}}}}}]});
    let mut a = arch();
    let answer = |d: &str| json!({"description": d, "nodes": [], "relationships": ["api-db"]});
    a["relationships"].as_array_mut().unwrap().insert(
        0,
        json!({"unique-id": "pick", "relationship-type": {"options": [answer("a"), answer("b")]}}),
    );
    let run = validate(&a, &[("pattern.json", p)]);
    let twice = run
        .outputs
        .iter()
        .any(|o| o["path"] == "/relationships/pick/relationship-type/options");
    assert!(twice, "{}", run.text);
}
