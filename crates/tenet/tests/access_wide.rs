//! Grants on everything, with the cases of tests/test_access_wide*.py, and what of the other
//! modules needs them.
mod common;

use serde_json::json;

#[test]
fn grants_on_everything() {
    for module in [
        "test_access_wide",
        "test_access_wide_ambiguous",
        "test_access_wide_instances",
        "test_access_wide_modules",
        "test_access_forms",
        "test_access_forms_instances",
        "test_access_named_identity",
    ] {
        common::replay(module, |_| true);
    }
    common::replay("focus_terraform", |_| true);
}

/// Every name, action, type and pattern the tables of `tools/wide.py` hold is held here.
#[test]
fn nothing_of_the_python_tables_is_missing() {
    let python = include_str!("../../../tools/wide.py");
    let rust = include_str!("../src/terraform/access/wide.rs");
    let from = python.find("ACTIONS = {").unwrap();
    let to = python.find("def listed").unwrap();
    let mut missing = Vec::new();
    let mut seen = 0;
    for line in python[from..to].lines() {
        let line = line.split('#').next().unwrap();
        for (i, literal) in line.split('"').enumerate() {
            if i % 2 == 1 {
                seen += 1;
                // The two patterns of ARNs are anchored here.
                if !rust.contains(literal) {
                    missing.push(literal);
                }
            }
        }
    }
    assert!(seen > 200, "{seen}");
    assert!(missing.is_empty(), "{missing:?}");
}

#[test]
fn a_large_plan_finishes() {
    let mut resources = Vec::new();
    let mut config = Vec::new();
    let mut nodes = Vec::new();
    for i in 0..300 {
        let (f, r, p, b) = (
            format!("aws_lambda_function.f{i}"),
            format!("aws_iam_role.r{i}"),
            format!("aws_iam_role_policy.p{i}"),
            format!("aws_s3_bucket.b{i}"),
        );
        let text = json!({"Statement": [{"Effect": "Allow", "Action": "s3:*", "Resource": "*"}]});
        for (address, kind, values) in [
            (&f, "aws_lambda_function", json!({})),
            (&r, "aws_iam_role", json!({})),
            (
                &p,
                "aws_iam_role_policy",
                json!({"policy": text.to_string()}),
            ),
            (&b, "aws_s3_bucket", json!({})),
        ] {
            resources.push(json!({"address": address, "type": kind, "mode": "managed",
                                  "values": values}));
        }
        let refs = |to: &str| json!({"references": [format!("{to}.arn"), to]});
        config.push(json!({"address": f, "type": "aws_lambda_function",
                           "expressions": {"role": refs(&r)}}));
        config.push(json!({"address": r, "type": "aws_iam_role", "expressions": {}}));
        config.push(json!({"address": p, "type": "aws_iam_role_policy",
                           "expressions": {"role": refs(&r)}}));
        config.push(json!({"address": b, "type": "aws_s3_bucket", "expressions": {}}));
        for (id, address) in [(format!("f{i}"), &f), (format!("b{i}"), &b)] {
            nodes.push(json!({"unique-id": id, "node-type": "service",
                              "metadata": [{"runtime": {"terraform-address": address}}]}));
        }
    }
    let dir = common::scratch();
    let path = dir.join("show.json");
    let plan = json!({"planned_values": {"root_module": {"resources": resources}},
                      "configuration": {"root_module": {"resources": config}}});
    std::fs::write(&path, plan.to_string()).unwrap();
    let arch = json!({"nodes": nodes, "relationships": []});
    let started = std::time::Instant::now();
    let Ok(found) = tenet::drift::terraform(&arch, &path, None, None) else {
        panic!("refused");
    };
    assert!(started.elapsed().as_secs() < 30, "{:?}", started.elapsed());
    assert_eq!(
        found
            .iter()
            .filter(|f| f.line.contains("given access"))
            .count(),
        90_000
    );
}
