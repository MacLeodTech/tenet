//! The tests of `tenet/test/{convert,flows,context,zones}.test.mjs` that are about reading a design.

use serde_json::{Value, json};
use tenet::design::{Converted, DesignError, convert, library::Library};

fn read(text: &str) -> Converted {
    convert(text, &Library::built_in()).unwrap_or_else(|e| panic!("{e:?} in\n{text}"))
}

fn error(text: &str) -> DesignError {
    convert(text, &Library::built_in())
        .err()
        .unwrap_or_else(|| panic!("read:\n{text}"))
}

/// The error's line, and that its message holds `part`.
fn refused(text: &str, line: usize, part: &str) {
    let e = error(text);
    assert_eq!(e.line, Some(line), "{} in\n{text}", e.message);
    assert!(
        e.message.contains(part),
        "{} does not say {part}",
        e.message
    );
}

const Y: &str = "title: Order system
nodes:
  web: {type: webclient, name: Web app}
  api: {type: service, controls: [SEC-AUTHN-01]}
  db:  {type: database}
connects:
  - web -> api: HTTPS
  - api -> db: {protocol: JDBC, controls: [SEC-TLS-01]}
";

#[test]
fn short_form() {
    let arch = read(Y).arch;
    assert_eq!(arch["title"], "Order system");
    assert_eq!(arch["nodes"][1]["name"], "api");
    assert_eq!(arch["nodes"][1]["description"], "api");
    let authn = &arch["nodes"][1]["controls"]["authn"]["requirements"][0];
    assert_eq!(authn["config"]["control-id"], "SEC-AUTHN-01");
    assert_eq!(
        arch["relationships"][0],
        json!({"unique-id": "r-web-api", "relationship-type": {"connects": {"source": {"node": "web"}, "destination": {"node": "api"}}}, "protocol": "HTTPS"})
    );
    let keys: Vec<&String> = arch.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["$schema", "title", "nodes", "relationships"]);
}

#[test]
fn contains_pairs_and_overrides() {
    let arch = read("nodes:\n  s: {type: system, contains: [a, b]}\n  a: {type: service, controls: [{SEC-LOG-01: {retention-days: 365}}]}\n  b: {type: service}\nconnects: [a -> b, a -> b]\ncontrols: [SEC-EXPOSE-01]\n").arch;
    let ids: Vec<&Value> = arch["relationships"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| &r["unique-id"])
        .collect();
    assert_eq!(ids, ["c-s", "r-a-b", "r-a-b-2"]);
    assert_eq!(
        arch["relationships"][0]["relationship-type"]["composed-of"],
        json!({"container": "s", "nodes": ["a", "b"]})
    );
    assert!(arch["nodes"][0].get("contains").is_none());
    let log = &arch["nodes"][1]["controls"]["audit"]["requirements"][0]["config"];
    assert_eq!(log["retention-days"], 365);
    assert_eq!(
        arch["controls"]["expose"]["requirements"][0]["config"]["control-id"],
        "SEC-EXPOSE-01"
    );
}

#[test]
fn mistakes_name_their_line() {
    refused(
        "nodes:\n  a: {type: service, controls: [NOPE]}",
        2,
        "unknown control 'NOPE'; the library has SEC-AUTHN-01, ",
    );
    refused(
        "nodes: {a: {type: service}}\nconnects: [a -> b]",
        2,
        "no node called 'b'",
    );
    refused(
        "nodes: {s: {type: system, contains: [zz]}}",
        1,
        "no node called 'zz'",
    );
    refused("nodes: {a: {}}", 1, "node 'a' has no type");
    refused(
        "title: x\nnodes:\n",
        2,
        "\"nodes\" must be a map of id to node",
    );
    refused(
        "nodes: {a: {type: 7}}",
        1,
        "the type of node 'a' must be text",
    );
    refused(
        "nodes: {s: {type: system, contains: s}}",
        1,
        "\"contains\" of node 's' must be a list",
    );
    refused(
        "nodes: {a: {type: service, controls: SEC-TLS-01}}",
        1,
        "\"controls\" must be a list",
    );
    refused(
        "nodes: {a: {type: service}}\nrelationships: {x: 1}",
        2,
        "\"relationships\" must be a list",
    );
    refused(
        "nodes: {a: {type: service}}\nrelationships: [5]",
        2,
        "a map with a \"relationship-type\"",
    );
    refused(
        "nodes: {a: {type: service}}\npattern: 5",
        2,
        "\"pattern\" must be a file name",
    );
    refused(
        "nodes: {a: {type: service}}\nconnects:\n",
        2,
        "\"connects\" must be a list",
    );
    refused(
        "nodes: {a: {type: service}, b: {type: service}}\nconnects:\n  - a -> b:\n    protocol: HTTP\n",
        3,
        "check the indentation",
    );
    refused(
        "nodes:\n  a:\n    type: service\n    controls:\n      - SEC-LOG-01:\n        retention-days: 10\n",
        5,
        "check the indentation",
    );
    refused(
        "nodes: {a: {type: service, controls: [{SEC-LOG-01: 1}]}}",
        1,
        "the settings of 'SEC-LOG-01' must be a map",
    );
    refused(
        "nodes: {a: {type: service, controls: [SEC-FW-01]}}",
        1,
        "SEC-FW-01 is not put on a part",
    );
    refused(
        "nodes:\n  a:\n    type: service\n    controls: {x: 1}\n",
        4,
        "needs a list called \"requirements\"",
    );
    refused(
        "nodes:\n  a:\n    type: service\n    icon: toString\n",
        4,
        "\"icon\" of node 'a' is not one of person, webapp, ",
    );
    for kind in [
        "connects: {source: {node: a}, destination: {node: ghost}}",
        "composed-of: {container: a, nodes: [ghost]}",
        "deployed-in: {container: ghost, nodes: [a]}",
        "interacts: {actor: ghost, nodes: [a]}",
    ] {
        let text = format!(
            "nodes: {{a: {{type: service}}}}\nrelationships:\n  - {{unique-id: x, relationship-type: {{{kind}}}}}\n"
        );
        refused(&text, 3, "ghost");
    }
}

#[test]
fn a_library_control_keeps_its_requirement_and_shows_what_changed() {
    let bad = r#"{x: {description: x, requirements: [{requirement-url: "https://controls.example.invalid/other", config: {control-id: SEC-LOG-01}}]}}"#;
    for design in [
        format!("nodes: {{a: {{type: service, controls: {bad}}}}}"),
        format!("nodes: {{}}\ncontrols: {bad}"),
    ] {
        assert!(
            error(&design)
                .message
                .contains("must use the library's requirement-url")
        );
    }
    let c = read(
        "nodes:\n  api:\n    type: service\n    controls:\n      - SEC-TLS-01: {enforcement: [{check: forbid-file, paths: [x], message: m}]}\n",
    );
    let found = &c.findings[0];
    assert_eq!(
        (found.severity, &found.element, &found.control),
        ("warning", &json!("api"), &json!("SEC-TLS-01"))
    );
    assert_eq!(
        found.message,
        "not checked as the library defines it: forbid-pattern check removed"
    );
    assert_eq!(found.line, None);
}

#[test]
fn keys_that_do_nothing_and_slips_are_warned_about() {
    let c = read("nodes: {a: {type: service}}\nconnections: [a -> a]\nconection: []\n");
    let found: Vec<(&str, Option<usize>)> =
        c.findings.iter().map(|f| (f.severity, f.line)).collect();
    assert_eq!(found, [("warning", Some(2)), ("warning", Some(3))]);
    let c = read("context: {}\nnodes:\n  a: {type: service, staus: new}\n");
    assert_eq!(
        c.findings[0].message,
        "\"staus\" is not a key the context view reads; did you mean \"status\"?"
    );
    assert_eq!(c.findings[0].line, Some(3));
}

const FLOWS: &str = "title: Orders
flows:
  order:
    name: A customer orders
    steps:
      - buyer -> web: Places the order
      - web -> api: {says: Sends it on, protocol: https}
      - api -> buyer: Emails a receipt
nodes:
  buyer: {type: actor}
  web: {type: webclient}
  api: {type: service}
connects:
  - buyer -> web: HTTPS
  - web -> api: HTTPS
  - web -> api: SFTP
  - buyer -> api
";

#[test]
fn journeys_become_calm_flows() {
    let arch = read(FLOWS).arch;
    assert_eq!(arch["flow-style"], "context");
    assert_eq!(
        arch["flows"][0]["transitions"][2],
        json!({"relationship-unique-id": "r-buyer-api", "sequence-number": 3, "description": "Emails a receipt", "direction": "destination-to-source"})
    );
    for (from, to, line, part) in [
        (
            "buyer -> web: Places the order",
            "web -> web: Places the order",
            6,
            "no connection between 'web' and 'web'",
        ),
        (
            "{says: Sends it on, protocol: https}",
            "Sends it on",
            7,
            "say which with \"protocol\"",
        ),
        ("protocol: https", "protocol: ftp", 7, "with protocol 'ftp'"),
        (
            "buyer -> web: Places",
            "byer -> web: Places",
            6,
            "no node called 'byer'",
        ),
        (
            "buyer -> web: Places the order",
            "buyer -> web",
            6,
            "says what happens",
        ),
        (
            "name: A customer orders",
            "nmae: A customer orders",
            4,
            "journey 'order' has no key called 'nmae'",
        ),
        (
            "title: Orders",
            "title: Orders\nflow-style: sideways",
            2,
            "\"flow-style\" is context, steps or zones",
        ),
        (
            "title: Orders",
            "title: Orders\nflow-style: [context, zones]",
            2,
            "needs environments and zones",
        ),
        (
            "  order:",
            "  ../order:",
            3,
            "'../order' cannot name a file",
        ),
    ] {
        refused(&FLOWS.replacen(from, to, 1), line, part);
    }
}

#[test]
fn what_the_context_view_could_not_show_is_refused() {
    let design = "title: Orders\ncontext: {banner: Proposed}\nnodes:\n  support: {type: actor}\n  orders: {type: system, status: new, area: solution, notes: [Web shop]}\nconnects:\n  - support -> orders: {says: Sends, status: transitional}\n";
    assert_eq!(read(design).arch["context"], json!({"banner": "Proposed"}));
    for (from, to, line, part) in [
        (
            "status: new",
            "status: brand-new",
            5,
            "\"status\" of 'orders' is one of new, ",
        ),
        (
            "area: solution",
            "area: middle",
            5,
            "\"area\" of 'orders' is one of people, ",
        ),
        (
            "notes: [Web shop]",
            "notes: [3]",
            5,
            "must be a list of texts",
        ),
        (
            "status: transitional",
            "status: old",
            7,
            "'support -> orders'",
        ),
        ("says: Sends", "says: 3", 7, "must be text"),
        (
            "{banner: Proposed}",
            "{baner: Proposed}",
            2,
            "\"context\" has no key called 'baner'",
        ),
        (
            "{banner: Proposed}",
            "yes please",
            2,
            "\"context\" must be a map",
        ),
    ] {
        refused(&design.replacen(from, to, 1), line, part);
    }
}

const ZONED: &str = "environments:
  staging: {}
  prod: {production: true}
zones:
  app: {cloud: azure}
  data: {cloud: azure}
nodes:
  web: {type: webclient, zone: app, environment: prod}
  db: {type: database, zone: data, environment: prod}
  wall: {type: network, guards: [app, data]}
connects:
  - web -> db: TLS
";

#[test]
fn each_part_has_a_place_and_each_connection_its_borders() {
    let arch = read(ZONED).arch;
    let zones = &arch["metadata"][0]["tenet-zones"];
    assert_eq!(
        zones["places"]["db"],
        json!({"zone": "data", "environment": "prod", "cloud": "azure", "production": true, "shared": false, "dmz": false})
    );
    let hop = &arch["relationships"][0]["metadata"][0]["tenet-crossing"][0];
    assert_eq!(hop["borders"], json!([["app", "data"]]));
    assert_eq!(hop["firewalls"], json!(["wall"]));
    for (from, to, part) in [
        (
            "zone: data, environment: prod}",
            "zone: dataa, environment: prod}",
            "no zone called 'dataa'",
        ),
        (
            "zone: data, environment: prod}",
            "zone: data, environment: pord}",
            "no environment called 'pord'",
        ),
        (
            "zone: app, environment: prod}",
            "environment: prod}",
            "'web' has no zone",
        ),
        ("[app, data]", "[app]", "\"guards\" of 'wall' names two"),
        (
            "[app, data]",
            "[app, prod]",
            "two zones, two clouds or two environments",
        ),
        ("staging: {}", "app: {}", "'app' is both"),
        (
            "web -> db: TLS",
            "web -> wall: TLS",
            "'wall' sits on a border",
        ),
        (
            "production: true",
            "prodution: true",
            "has no key called 'prodution'",
        ),
        (
            "nodes:",
            "metadata: [{tenet-zones: {}}]\nnodes:",
            "is written by tenet",
        ),
    ] {
        let e = error(&ZONED.replacen(from, to, 1));
        assert!(
            e.message.contains(part),
            "{} does not say {part}",
            e.message
        );
    }
}

#[test]
fn a_design_with_only_half_of_its_zones_names_the_half_written() {
    refused("title: x\nzones: {app: {}}\nnodes: {}\n", 2, "needs both");
    refused(
        "title: x\n\nenvironments: {prod: {}}\nnodes: {}\n",
        3,
        "needs both",
    );
}

#[test]
fn the_library_inside_is_the_one_in_the_repository() {
    let controls = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../controls");
    let on_disk = tenet::design::library::load(&[controls]).unwrap();
    let inside = Library::built_in();
    let ids = |l: &Library| {
        l.controls
            .iter()
            .map(|(id, c)| {
                (
                    id.clone(),
                    c.config.clone(),
                    c.requirement_url.clone(),
                    c.domain.clone(),
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&inside), ids(&on_disk));
    assert_eq!(inside.limits, on_disk.limits);
    let urls = |l: &Library| {
        l.url_map
            .iter()
            .map(|(url, _)| url.clone())
            .collect::<Vec<_>>()
    };
    let (mut a, mut b) = (urls(&inside), urls(&on_disk));
    a.sort();
    b.sort();
    assert_eq!(a, b);
}

// From the review.
#[test]
fn an_interaction_with_no_one_on_the_other_side_is_refused_in_a_zoned_design() {
    let design = format!(
        "{ZONED}relationships:\n  - {{unique-id: x, relationship-type: {{interacts: {{actor: web}}}}}}\n"
    );
    assert!(error(&design).message.contains("holds other parts"));
    let design = format!(
        "{ZONED}relationships:\n  - {{unique-id: x, relationship-type: {{interacts: {{actor: wall}}}}}}\n"
    );
    assert!(error(&design).message.contains("sits on a border"));
}

#[test]
fn keys_that_are_numbers_come_first_inside_parts_and_connections_too() {
    let arch = read("nodes:\n  a: {type: service, z: 1, '7': x}\n  b: {type: service}\nconnects:\n  - a -> b: {z: 1, '7': x}\n").arch;
    for part in [&arch["nodes"][0], &arch["relationships"][0]] {
        assert_eq!(
            part.as_object().unwrap().keys().next().unwrap(),
            "7",
            "{part}"
        );
    }
}
