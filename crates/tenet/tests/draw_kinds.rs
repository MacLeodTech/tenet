//! The kind of part a box is drawn as (`kinds.mjs`, and `kinds.test.mjs`).

use serde_json::{Value, json};
use tenet::draw::kinds::{KINDS, Picked, kind_of};

fn part(node_type: &str, more: Value) -> Value {
    let mut node = json!({"unique-id": "x", "node-type": node_type, "name": "x"});
    let more = more.as_object().unwrap().clone();
    node.as_object_mut().unwrap().extend(more);
    node
}

fn picked(kind: Option<&'static str>, word: &str, external: bool) -> Picked {
    Picked {
        kind,
        word: word.into(),
        external,
    }
}

fn at(address: Value) -> Option<&'static str> {
    let metadata = json!({"metadata": [{"runtime": {"terraform-address": address}}]});
    kind_of(&part("service", metadata)).kind
}

#[test]
fn a_kind_from_the_type() {
    for (node_type, kind, word) in [
        ("actor", "person", "Person"),
        ("webclient", "webapp", "Web app"),
        ("service", "service", "Service"),
        ("database", "database", "Database"),
        ("ldap", "directory", "Directory"),
        ("data-asset", "data", "Data"),
        ("network", "network", "Network"),
        ("system", "system", "System"),
        ("ecosystem", "system", "System"),
    ] {
        assert_eq!(
            kind_of(&part(node_type, json!({}))),
            picked(Some(kind), word, false)
        );
    }
    assert_eq!(
        kind_of(&part("mainframe", json!({}))),
        picked(None, "mainframe", false)
    );
    assert_eq!(kind_of(&part("toString", json!({}))).kind, None);
}

/// Every resource type tenet compares or discovers, and a few more, has a kind.
#[test]
fn every_resource_type_has_a_kind() {
    let python = |name: &str| {
        let path = format!("{}/../../tools/{name}", env!("CARGO_MANIFEST_DIR"));
        std::fs::read_to_string(path).unwrap()
    };
    let types = |source: &str, name: &str| {
        let start = source.find(&format!("\n{name} = (")).unwrap();
        let body = &source[start..];
        let body = &body[..body.find(")\n").unwrap()];
        body.split('"')
            .skip(1)
            .step_by(2)
            .map(String::from)
            .collect::<Vec<_>>()
    };
    let discover = python("discover_deploy.py");
    let mut all = types(&python("drift.py"), "TF_TYPES");
    all.extend(types(&discover, "EXTRA_SERVICES"));
    all.extend(types(&discover, "EXTRA_STORES"));
    assert!(all.len() > 60, "{}", all.len());
    for resource in all {
        let metadata =
            json!({"metadata": [{"runtime": {"terraform-address": format!("{resource}.x")}}]});
        assert!(
            kind_of(&part("mainframe", metadata)).kind.is_some(),
            "{resource}"
        );
    }
}

#[test]
fn icon_beats_terraform_beats_type() {
    let metadata = json!([{"runtime": {"terraform-address": "azurerm_redis_cache.c"}}]);
    let kind = |more| kind_of(&part("database", more)).kind;
    assert_eq!(kind(json!({"metadata": metadata})), Some("cache"));
    assert_eq!(
        kind(json!({"metadata": metadata, "icon": "queue"})),
        Some("queue")
    );
    assert_eq!(kind(json!({"icon": "no-such"})), Some("database"));
}

#[test]
fn any_form_of_address() {
    assert_eq!(
        at(json!([
            "azurerm_user_assigned_identity.x",
            "azurerm_key_vault.v"
        ])),
        Some("secrets")
    );
    assert_eq!(
        at(json!("module.db.aws_db_instance.this[0]")),
        Some("database")
    );
    assert_eq!(
        at(json!(r#"module.a["x.y"].aws_s3_bucket.b["p.q]"]"#)),
        Some("storage")
    );
    for address in [
        json!(7),
        json!(null),
        json!(""),
        json!("nothing"),
        json!([null, {}]),
        json!({"a": 1}),
    ] {
        assert_eq!(at(address.clone()), Some("service"), "{address}");
    }
    let node = part(
        "service",
        json!({"metadata": {"runtime": {"terraform-address": "aws_sqs_queue.q"}}}),
    );
    assert_eq!(kind_of(&node).kind, Some("queue"));
    let node = part("service", json!({"metadata": [null, "x", {"owner": "me"}]}));
    assert_eq!(kind_of(&node).kind, Some("service"));
}

#[test]
fn a_system_that_is_not_ours() {
    let outside = |node_type| {
        kind_of(&part(
            node_type,
            json!({"metadata": [{"runtime": {"external": true}}]}),
        ))
    };
    assert_eq!(
        outside("system"),
        picked(Some("system"), "Outside system", true)
    );
    assert_eq!(outside("database").word, "Database, outside");
    assert_eq!(outside("mainframe").word, "mainframe, outside");
}

fn luminance(hex: &str) -> f64 {
    [1, 3, 5]
        .iter()
        .zip([0.2126, 0.7152, 0.0722])
        .map(|(&i, weight)| {
            let c = f64::from(u8::from_str_radix(&hex[i..i + 2], 16).unwrap()) / 255.0;
            let c = if c <= 0.03928 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            };
            c * weight
        })
        .sum()
}

#[test]
fn every_kind_can_be_read_on_its_own_colour() {
    let contrast = |a, b| {
        let (a, b) = (luminance(a), luminance(b));
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    };
    assert_eq!(KINDS.len(), 24);
    for style in KINDS {
        assert!(!style.word.is_empty());
        assert!(contrast(style.edge, style.fill) >= 4.5, "{}", style.kind);
        assert!(contrast("#1C1C1C", style.fill) >= 4.5, "{}", style.kind);
    }
}
