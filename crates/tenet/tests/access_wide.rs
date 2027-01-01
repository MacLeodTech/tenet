//! Grants on everything, with the cases of tests/test_access_wide*.py.
mod common;

use serde_json::json;

#[test]
fn grants_on_everything() {
    for module in [
        "test_access_wide",
        "test_access_wide_ambiguous",
        "test_access_wide_instances",
        "test_access_wide_modules",
    ] {
        common::replay(module, |_| true);
    }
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

/// So many functions, each with a role granted everything, and as many buckets.
fn everything_granted(parts: usize) {
    let mut resources = Vec::new();
    let mut config = Vec::new();
    let mut nodes = Vec::new();
    for i in 0..parts {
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
    assert!(started.elapsed().as_secs() < 90, "{:?}", started.elapsed());
    assert_eq!(
        found
            .iter()
            .filter(|f| f.line.contains("given access"))
            .count(),
        parts * parts
    );
}

#[test]
fn a_large_plan_finishes() {
    everything_granted(300);
}

/// Python answers this, so it is not refused as too much.
#[test]
fn half_a_million_paths_are_listed() {
    everything_granted(720);
}

#[test]
fn a_name_of_any_length_is_picked_from_without_a_panic() {
    let name = format!("aws_s3_bucket.{}", "n".repeat(1_000_000));
    let written = [format!("{name}[1]"), format!("{name}.arn"), name.clone()];
    let keys = tenet::terraform::refs::picked(&written, &format!("{name}[0]"));
    assert_eq!(keys, [serde_json::json!(1)]);
}

#[test]
fn a_number_only_python_holds_does_not_hide_a_grant() {
    let seen = std::cell::Cell::new(0);
    common::replayed("focus_terraform", |test, lines| {
        if test.starts_with("Numbers.") {
            let cannot = ["the policy of aws_iam_role_policy.p cannot be read"];
            assert_eq!(lines, cannot, "{test}");
            seen.set(seen.get() + 1);
        }
    });
    assert_eq!(seen.get(), 3);
}
