//! The tests of `tenet/test/blocks.test.mjs` about reading blocks from a folder.

mod common;

use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use tenet::design::load::{self, Options};

const POSTGRES: &str = "title: Private PostgreSQL
expose: server
nodes:
  server: {type: database, controls: [SEC-TLS-01]}
  endpoint: {type: network}
connects:
  - endpoint -> server: TLS
";
const DESIGN: &str = "blocks: {source: ./blocks}
nodes:
  orders-db:
    use: private-postgres
    parts:
      server: {runtime: {terraform-address: module.orders.server}}
  billing-db: {use: private-postgres}
  api: {type: service}
connects:
  - api -> orders-db: TLS
  - api -> billing-db.endpoint: TLS
";

fn project(design: &str, block: &str) -> PathBuf {
    let dir = common::scratch();
    fs::create_dir_all(dir.join("blocks")).unwrap();
    fs::write(dir.join("blocks/private-postgres.yaml"), block).unwrap();
    fs::write(dir.join("design.tenet.yaml"), design).unwrap();
    dir.join("design.tenet.yaml")
}

fn read(design: &str, block: &str) -> Result<Value, (String, Option<usize>)> {
    load::design(&project(design, block), &Options::default()).map_err(load::Failed::parts)
}

fn fails(design: &str, block: &str, part: &str, line: Option<usize>) {
    let (message, at) = read(design, block).expect_err(part);
    assert!(message.contains(part), "{message} does not say {part}");
    if line.is_some() {
        assert_eq!(at, line, "{message}");
    }
}

fn ids(list: &Value) -> Vec<&str> {
    list.as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["unique-id"].as_str())
        .collect()
}

#[test]
fn each_use_becomes_a_container_holding_the_blocks_parts() {
    let report = read(DESIGN, POSTGRES).unwrap();
    let arch = &report["arch"];
    assert_eq!(
        ids(&arch["nodes"]),
        [
            "orders-db",
            "orders-db.server",
            "orders-db.endpoint",
            "billing-db",
            "billing-db.server",
            "billing-db.endpoint",
            "api"
        ]
    );
    assert_eq!(arch["nodes"][0]["name"], "Private PostgreSQL");
    assert_eq!(
        arch["nodes"][1]["metadata"],
        json!([{"runtime": {"terraform-address": "module.orders.server"}}])
    );
    let ends: Vec<String> = arch["relationships"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["relationship-type"].get("connects"))
        .map(|c| {
            format!("{} -> {}", c["source"]["node"], c["destination"]["node"]).replace('"', "")
        })
        .collect();
    assert_eq!(
        ends,
        [
            "api -> orders-db.server",
            "api -> billing-db.endpoint",
            "orders-db.endpoint -> orders-db.server",
            "billing-db.endpoint -> billing-db.server"
        ]
    );
    assert!(
        report["findings"][0]["message"]
            .as_str()
            .unwrap()
            .contains("not pinned")
    );
}

#[test]
fn mistakes_are_reported_at_the_line_in_the_design() {
    let design = |from: &str, to: &str| DESIGN.replacen(from, to, 1);
    let block = |from: &str, to: &str| POSTGRES.replacen(from, to, 1);
    let p = POSTGRES;
    fails(
        &design("use: private-postgres\n", "use: no-such\n"),
        p,
        "no block called 'no-such'",
        Some(4),
    );
    fails(
        &design("use: private-postgres\n", "use: ../design\n"),
        p,
        "not a block name",
        Some(4),
    );
    fails(
        &design("      server:", "      sever:"),
        p,
        "has no part 'sever'",
        Some(6),
    );
    fails(
        &design(
            "{use: private-postgres}",
            "{use: private-postgres, type: database}",
        ),
        p,
        "'type'",
        Some(7),
    );
    fails(
        &design("blocks: {source: ./blocks}\n", ""),
        p,
        "\"blocks\"",
        None,
    );
    fails(
        DESIGN,
        &block("expose: server\n", ""),
        "exposes no part",
        Some(10),
    );
    fails(
        DESIGN,
        &block("SEC-TLS-01", "SEC-NO-01"),
        "unknown control 'SEC-NO-01'",
        Some(4),
    );
    fails(
        DESIGN,
        &block("endpoint -> server", "gone -> server"),
        "'gone'",
        Some(4),
    );
    fails(
        DESIGN,
        &block("{type: network}", "{use: other}"),
        "inside",
        Some(4),
    );
    fails(
        DESIGN,
        &block("{type: database,", "{type: database, icon: databse,"),
        "\"icon\" of node 'orders-db.server'",
        Some(6),
    );
    fails(
        &design(
            "{runtime: {terraform-address: module.orders.server}}",
            "{type: service}",
        ),
        p,
        "cannot change it",
        Some(6),
    );
    for settings in [
        "{unique-id: other}",
        "{runtime: {external: true}}",
        "{data-classification: none}",
    ] {
        fails(
            &design(
                "{runtime: {terraform-address: module.orders.server}}",
                settings,
            ),
            p,
            "cannot be set",
            Some(6),
        );
    }
    fails(
        DESIGN,
        &block("{type: network}", "{type: network, unique-id: z}"),
        "'unique-id'",
        Some(4),
    );
    fails(
        DESIGN,
        &block(
            "  - endpoint -> server: TLS\n",
            "  - endpoint -> server: TLS\n    controls: [SEC-TLS-01]\n",
        ),
        "indentation",
        Some(4),
    );
    fails(
        &format!("{DESIGN}  - orders-db.endpoint -> orders-db.server: HTTP\n"),
        p,
        "block",
        Some(12),
    );
}

#[test]
fn a_path_rule_in_a_block_speaks_of_that_uses_own_parts() {
    let block = "expose: db
nodes:
  user: {type: actor}
  db:
    type: database
    controls:
      - SEC-NET-01: {enforcement: [{check: paths-must-traverse, from: user, to: db, must-pass-id: [user, shared-waf], message: m}]}
connects:
  - user -> db: TLS
";
    let report = read(
        "blocks: {source: ./blocks}\nnodes:\n  a: {use: private-postgres}\n",
        block,
    )
    .unwrap();
    let db = &report["arch"]["nodes"][2];
    let check = &db["controls"]["network"]["requirements"][0]["config"]["enforcement"][0];
    assert_eq!(
        (&check["from"], &check["to"], &check["must-pass-id"]),
        (
            &json!("a.user"),
            &json!("a.db"),
            &json!(["a.user", "shared-waf"])
        )
    );
}

#[test]
fn a_full_relationship_to_a_use_lands_on_the_exposed_part() {
    let design = format!(
        "{DESIGN}relationships:\n  - unique-id: full\n    relationship-type: {{connects: {{source: {{node: api}}, destination: {{node: billing-db}}}}}}\n"
    );
    let report = read(&design, POSTGRES).unwrap();
    let full = report["arch"]["relationships"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["unique-id"] == "full")
        .unwrap();
    assert_eq!(
        full["relationship-type"]["connects"]["destination"]["node"],
        "billing-db.server"
    );
}

#[test]
fn a_block_file_cannot_lead_out_of_its_folder_and_its_lines_are_not_printed() {
    let file = project(
        "blocks: {source: ./blocks}\nnodes:\n  a: {use: bad}\n",
        "TOKEN: s3cret : oops\n",
    );
    let blocks = file.parent().unwrap().join("blocks");
    fs::rename(
        blocks.join("private-postgres.yaml"),
        blocks.join("bad.yaml"),
    )
    .unwrap();
    let message = load::design(&file, &Options::default())
        .map_err(load::Failed::parts)
        .unwrap_err()
        .0;
    assert!(
        message.starts_with("block 'bad'") && !message.contains("s3cret"),
        "{message}"
    );
    #[cfg(unix)]
    {
        let secret = file.parent().unwrap().join("secret.txt");
        fs::write(&secret, "TOKEN: s3cret\n").unwrap();
        std::os::unix::fs::symlink(&secret, blocks.join("linked.yaml")).unwrap();
        fs::write(
            &file,
            "blocks: {source: ./blocks}\nnodes:\n  a: {use: linked}\n",
        )
        .unwrap();
        let message = load::design(&file, &Options::default())
            .map_err(load::Failed::parts)
            .unwrap_err()
            .0;
        assert!(
            message.contains("outside") && !message.contains("s3cret"),
            "{message}"
        );
    }
    fs::write(
        &file,
        format!(
            "blocks: {{source: {:?}}}\nnodes:\n  a: {{use: bad}}\n",
            blocks
        ),
    )
    .unwrap();
    let message = load::design(&file, &Options::default())
        .map_err(load::Failed::parts)
        .unwrap_err()
        .0;
    assert!(message.contains("starting with \"./\""), "{message}");
    fs::write(
        &file,
        "blocks: {source: ./blocks, version: v1}\nnodes:\n  a: {use: bad}\n",
    )
    .unwrap();
    let message = load::design(&file, &Options::default())
        .map_err(load::Failed::parts)
        .unwrap_err()
        .0;
    assert!(message.contains("takes no version"), "{message}");
}

// From the review: in a design with blocks, only text is moved; a list around a name stays, for validation to refuse.
#[test]
fn a_relationship_end_that_is_not_text_is_left_as_written() {
    let text = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../examples/reusable-blocks/design.tenet.yaml"),
    )
    .unwrap();
    let dir = common::scratch();
    let blocks =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/reusable-blocks/blocks");
    for entry in walk(&blocks) {
        let to = dir
            .join("blocks")
            .join(entry.strip_prefix(&blocks).unwrap());
        fs::create_dir_all(to.parent().unwrap()).unwrap();
        fs::copy(&entry, to).unwrap();
    }
    let design = dir.join("design.tenet.yaml");
    let extra = "\nrelationships:\n  - {unique-id: odd, relationship-type: {interacts: {actor: [customer], nodes: [[customer]]}}}\n";
    fs::write(&design, format!("{text}{extra}")).unwrap();
    let report = load::design(&design, &Options::default())
        .map_err(|e| e.parts())
        .unwrap();
    let odd = report["arch"]["relationships"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["unique-id"] == "odd")
        .unwrap()
        .clone();
    assert_eq!(
        odd["relationship-type"]["interacts"],
        json!({"actor": ["customer"], "nodes": [["customer"]]})
    );
}

fn walk(dir: &Path) -> Vec<std::path::PathBuf> {
    fs::read_dir(dir)
        .unwrap()
        .flat_map(|e| {
            let path = e.unwrap().path();
            if path.is_dir() {
                walk(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}
