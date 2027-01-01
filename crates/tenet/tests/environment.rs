//! A design as one environment sees it (`onlyEnvironment` of `zones.mjs`).

use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;
use tenet::check;
use tenet::design::load::Options;
use tenet::design::zones::only_environment;

fn landing_zones() -> Value {
    let design = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/landing-zones/design.tenet.yaml");
    let Ok(outcome) = check::run(
        &design,
        &Options::default(),
        &check::Against::Design,
        &mut |_, _| Ok(()),
    ) else {
        panic!("the example was not read");
    };
    outcome.arch
}

fn ids(arch: &Value) -> HashSet<String> {
    let nodes = arch["nodes"].as_array().unwrap().iter();
    nodes
        .map(|n| n["unique-id"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn keeps_one_environment() {
    let whole = landing_zones();
    let one = only_environment(&whole, "prod").unwrap();
    let kept = ids(&one);
    let gone: HashSet<String> = ids(&whole).difference(&kept).cloned().collect();
    assert!(gone.contains("shop-staging.web"), "{gone:?}");
    assert!(
        kept.contains("shop-prod.web") && kept.contains("customer"),
        "{kept:?}"
    );
    let elsewhere = one["nodes"].as_array().unwrap().iter();
    assert!(
        elsewhere
            .filter_map(|n| n["environment"].as_str())
            .all(|e| e == "prod")
    );
    // No connection or group still names a part that went.
    let relationships = one["relationships"].to_string();
    for part in &gone {
        assert!(
            !relationships.contains(&format!("\"{part}\"")),
            "{part} is still named"
        );
    }
    // A group of the other environments' parts only is gone with them.
    assert!(gone.contains("shop-staging"), "{gone:?}");
    assert!(kept.contains("shop-prod"), "{kept:?}");
}

#[test]
fn refuses_without_zones() {
    let plain = serde_json::json!({"nodes": [], "relationships": []});
    assert_eq!(
        only_environment(&plain, "prod").unwrap_err(),
        "--environment needs a design with environments and zones"
    );
}

#[test]
fn refuses_an_unknown_name() {
    let whole = landing_zones();
    for name in ["x", ""] {
        assert_eq!(
            only_environment(&whole, name).unwrap_err(),
            format!(
                "there is no environment called '{name}'; the design has staging, preprod, prod"
            )
        );
    }
}
