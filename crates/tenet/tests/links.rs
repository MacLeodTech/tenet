//! Interface definitions, and architectures that link to others.
mod common;
use common::{arch, validate};
use serde_json::{Value, json};

fn linking(to: &str) -> Value {
    let mut a = arch();
    a["nodes"][0]["details"] = json!({"detailed-architecture": to});
    a
}

#[test]
fn a_setting_that_breaks_its_interface_definition_is_an_error() {
    let mut a = arch();
    a["nodes"][0]["interfaces"] =
        json!([{"unique-id": "i", "definition-url": "def.json", "config": {"port": 500}}]);
    let definition =
        json!({"$id": "https://example.invalid/d.json", "properties": {"port": {"maximum": 100}}});
    let run = validate(&a, &[("def.json", definition)]);
    let path = "/nodes/api/interfaces/i/config/port";
    assert!(
        run.has("interface-definition-validation", path, "must be <= 100"),
        "{}",
        run.text
    );
}

#[test]
fn a_definition_that_cannot_be_loaded_is_said_not_to_be_checked() {
    let mut a = arch();
    a["nodes"][0]["interfaces"] =
        json!([{"unique-id": "i", "definition-url": "gone.json", "config": {}}]);
    let run = validate(&a, &[]);
    let warned = run.outputs.iter().any(|o| {
        o["code"] == "interface-definition-unresolved"
            && o["message"]
                .as_str()
                .unwrap()
                .ends_with("was not validated.")
    });
    assert!(warned, "{}", run.text);
}

#[test]
fn two_architectures_that_link_to_each_other_are_reported_once() {
    let run = validate(&linking("sub.json"), &[("sub.json", linking("arch.json"))]);
    assert_eq!(run.code, 1, "{}", run.text);
    let cycles = run
        .outputs
        .iter()
        .filter(|o| o["code"] == "cycle-detected")
        .count();
    assert_eq!(cycles, 1, "{}", run.text);
}

#[test]
fn an_error_in_a_linked_architecture_is_reported_under_the_node_that_links() {
    let mut sub = arch();
    sub["nodes"][0]["description"] = json!("");
    let run = validate(&linking("sub.json"), &[("sub.json", sub)]);
    let path = "/nodes/api/details/detailed-architecture/nodes/0/description";
    let message = "All properties must be set to a nonempty value.";
    assert!(
        run.has("architecture-has-no-empty-string-properties", path, message),
        "{}",
        run.text
    );
}
