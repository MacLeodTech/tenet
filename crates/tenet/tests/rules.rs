//! CALM's hand-written rules for architectures, one failing case each. The clean architecture
//! passing all of them is the other half.
mod common;
use common::{arch, validate};
use serde_json::{Value, json};

fn check(change: impl FnOnce(&mut Value), code: &str, path: &str, message: &str) {
    let mut a = arch();
    change(&mut a);
    let run = validate(&a, &[]);
    assert!(
        run.has(code, path, message),
        "wanted {code} at {path}: {}",
        run.text
    );
}

#[test]
fn nodes_and_relationships_are_required() {
    check(
        |a| {
            a.as_object_mut().unwrap().remove("relationships");
        },
        "architecture-has-nodes-relationships",
        "/",
        "Should have nodes and relationships as top level properties on the CALM document",
    );
}

#[test]
fn a_string_may_not_be_empty() {
    check(
        |a| a["nodes"][0]["description"] = json!(""),
        "architecture-has-no-empty-string-properties",
        "/nodes/api/description",
        "All properties must be set to a nonempty value.",
    );
}

#[test]
fn placeholders_are_warned_about() {
    let cases = [
        (
            json!(-1),
            "architecture-has-no-placeholder-properties-numerical",
            "Numerical placeholder (-1) detected in architecture.",
        ),
        (
            json!("[[ NAME ]]"),
            "architecture-has-no-placeholder-properties-string",
            "String placeholder detected in architecture.",
        ),
        (
            json!("[[ BOOLEAN_ON ]]"),
            "architecture-has-no-placeholder-properties-boolean",
            "Boolean placeholder detected in architecture.",
        ),
    ];
    for (value, code, message) in cases {
        check(
            |a| a["nodes"][0]["extra"] = value,
            code,
            "/nodes/api/extra",
            message,
        );
    }
}

#[test]
fn a_connection_must_reach_a_node_that_exists() {
    check(
        |a| {
            a["relationships"][0]["relationship-type"]["connects"]["source"]["node"] = json!("nope")
        },
        "connects-relationship-references-existing-nodes-in-architecture",
        "/relationships/api-db/relationship-type/connects/source/node",
        "'nope' does not refer to the unique-id of an existing node.",
    );
}

#[test]
fn an_actor_must_exist() {
    check(
        |a| {
            a["relationships"][0]["relationship-type"] =
                json!({"interacts": {"actor": "nope", "nodes": ["api", "db"]}})
        },
        "relationship-references-existing-nodes-in-architecture",
        "/relationships/api-db/relationship-type/interacts/actor",
        "'nope' does not refer to the unique-id of an existing node.",
    );
}

#[test]
fn what_a_container_holds_must_exist() {
    check(
        |a| {
            a["relationships"][0]["relationship-type"] =
                json!({"composed-of": {"container": "api", "nodes": ["db", "nope"]}})
        },
        "composition-relationships-reference-existing-nodes-in-architecture",
        "/relationships/api-db/relationship-type/composed-of/nodes/1",
        "'nope' does not refer to the unique-id of an existing node.",
    );
}

#[test]
fn an_actor_cannot_be_a_container() {
    check(
        |a| {
            a["nodes"][0]["node-type"] = json!("actor");
            a["relationships"][0]["relationship-type"] =
                json!({"deployed-in": {"container": "api", "nodes": ["db"]}});
        },
        "containers-must-not-be-actors-in-architecture",
        "/relationships/api-db/relationship-type/deployed-in/container",
        "'api' is an actor and cannot be the container of a composed-of or deployed-in relationship.",
    );
}

#[test]
fn a_named_interface_must_exist_on_its_node() {
    let interfaces = |a: &mut Value| {
        a["relationships"][0]["relationship-type"]["connects"]["source"]["interfaces"] =
            json!(["i"])
    };
    check(
        interfaces,
        "referenced-interfaces-defined-in-architecture",
        "/relationships/api-db/relationship-type/connects/source/interfaces/0",
        "'i' does not refer to the unique-id of an existing interface.",
    );
    check(
        interfaces,
        "referenced-interfaces-defined-on-correct-node-in-architecture",
        "/relationships/api-db/relationship-type/connects/source",
        "Node with unique-id api has no interfaces defined, expected interfaces [i].",
    );
    check(
        |a| {
            interfaces(a);
            a["nodes"][0]["interfaces"] = json!([{"unique-id": "other", "port": 1}]);
        },
        "referenced-interfaces-defined-on-correct-node-in-architecture",
        "/relationships/api-db/relationship-type/connects/source",
        "Referenced interface with ID 'i' was not defined on the node with ID 'api'.",
    );
}

#[test]
fn an_unconnected_node_is_warned_about() {
    check(
        |a| a["relationships"] = json!([]),
        "architecture-nodes-must-be-referenced",
        "/nodes/api/unique-id",
        "Node with ID 'api' is not referenced by any relationships.",
    );
}

#[test]
fn an_id_is_used_once() {
    check(
        |a| a["nodes"][1]["unique-id"] = json!("api"),
        "unique-ids-must-be-unique-in-architecture",
        "/nodes/api/unique-id",
        "Duplicate unique-id detected. ID: api, path: /nodes/1/unique-id",
    );
}

#[test]
fn a_flow_follows_relationships_that_exist() {
    check(
        |a| {
            a["flows"] = json!([{"unique-id": "f", "name": "f", "description": "d", "transitions": [
            {"relationship-unique-id": "nope", "sequence-number": 1, "description": "d"}]}])
        },
        "flow-transitions-references-existing-relationship-in-architecture",
        "/flows/f/transitions/0/relationship-unique-id",
        "'nope' does not refer to the unique-id of an existing relationship.",
    );
}

#[test]
fn an_id_with_a_quote_mark_in_it_is_still_checked() {
    check(
        |a| {
            a["nodes"][0]["unique-id"] = json!("a'pi");
            a["relationships"][0]["relationship-type"]["connects"]["source"] =
                json!({"node": "a'pi", "interfaces": ["i"]});
        },
        "referenced-interfaces-defined-on-correct-node-in-architecture",
        "/relationships/api-db/relationship-type/connects/source",
        "Node with unique-id a'pi has no interfaces defined, expected interfaces [i].",
    );
}
