//! `arguments`, `traced` and `plainly` against what tools/access.py and tools/follow.py answered
//! over every plan of the Python tests (tests/compare/record_follow.py).
use serde_json::{Value, json};
use std::fs;
use tenet::terraform::Plan;
use tenet::terraform::follow::Modules;
use tenet::terraform::refs::{Block, Configuration, arguments, traced};

fn listed(configuration: &Configuration) -> Value {
    configuration
        .iter()
        .map(|(block, b)| {
            let named: serde_json::Map<_, _> =
                b.named.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
            (block.clone(), json!([b.prefix, b.kind, named]))
        })
        .collect::<serde_json::Map<_, _>>()
        .into()
}

fn read(listed: &Value) -> Configuration {
    listed
        .as_object()
        .unwrap()
        .iter()
        .map(|(block, b)| {
            let named = b[2]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), serde_json::from_value(v.clone()).unwrap()))
                .collect();
            let prefix = b[0].as_str().unwrap().to_string();
            let kind = b[1].as_str().unwrap().to_string();
            (
                block.clone(),
                Block {
                    prefix,
                    kind,
                    named,
                },
            )
        })
        .collect()
}

#[test]
fn references_are_followed_as_python_follows_them() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("data/follow.json")).unwrap();
    assert!(cases.len() > 100);
    let mut differ = Vec::new();
    for (i, case) in cases.iter().enumerate() {
        let plan = Plan {
            json: json!({"configuration": case["configuration"]}),
        };
        let folder = tempfile::tempdir().unwrap();
        let files = case["files"].as_object();
        for (name, text) in files.into_iter().flatten() {
            let path = folder.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text.as_str().unwrap()).unwrap();
        }
        let tf_dir = files.map(|_| folder.path());
        let given = read(&case["from"]);
        let (out, notes) = traced(&plan, &given, tf_dir).unwrap();
        let out = listed(&out);
        if out != case["traced"] {
            for (block, expected) in case["traced"].as_object().unwrap() {
                if out[block] != *expected {
                    differ.push(format!("case {i} {block}: {} != {expected}", out[block]));
                }
            }
        }
        if json!(notes) != case["notes"] {
            differ.push(format!("case {i} notes: {notes:?} != {}", case["notes"]));
        }
        let modules = Modules::new(&plan, tf_dir).unwrap();
        for one in case["plainly"].as_array().unwrap() {
            let [prefix, block, argument] = [0, 1, 2].map(|i| one[i].as_str().unwrap());
            let answer = json!(modules.plainly(prefix, block, argument));
            if answer != one[3] {
                differ.push(format!(
                    "case {i} plainly {prefix}{block}.{argument}: {answer} != {}",
                    one[3]
                ));
            }
        }
        for (name, data) in [
            ("arguments", &[][..]),
            ("documents", &["aws_iam_policy_document"][..]),
        ] {
            let ours = listed(&arguments(&plan, data, &[]).unwrap());
            if ours != case[name] {
                differ.push(format!("case {i} {name}: {ours} != {}", case[name]));
            }
        }
    }
    assert!(
        differ.is_empty(),
        "{} differ:\n{}",
        differ.len(),
        differ[..differ.len().min(15)].join("\n")
    );
}

#[test]
fn a_hostile_tf_file_is_refused_or_read_and_never_quoted() {
    let folder = tempfile::tempdir().unwrap();
    let deep = |open: &str, close: &str| {
        format!(
            "locals {{\n v = {}1{}\n}}\n",
            open.repeat(5000),
            close.repeat(5000)
        )
    };
    for (name, text) in [
        ("a.tf", deep("[", "]")),
        ("b.tf", deep("!", "")),
        ("c.tf", deep("x ? ", " : 1")),
        (
            "d.tf",
            format!("locals {{\n v = 1{}\n}}\n", " + 1".repeat(50000)),
        ),
        ("e.tf", "locals {\n secret = \"hunter2\n".to_string()),
    ] {
        fs::write(folder.path().join(name), text).unwrap();
    }
    fs::write(folder.path().join("f.tf"), [0xff, 0xfe]).unwrap();
    let plan = Plan { json: json!({}) };
    let problems = Modules::new(&plan, Some(folder.path())).unwrap().problems;
    let expected: Vec<String> = "abcdef"
        .chars()
        .map(|f| format!("{f}.tf could not be read"))
        .collect();
    assert_eq!(problems, expected);
}

#[test]
fn a_block_comment_before_a_value_is_read() {
    // python-hcl2 refuses the whole file; Terraform and this parser read it.
    let folder = tempfile::tempdir().unwrap();
    fs::write(
        folder.path().join("main.tf"),
        "locals {\n v = /* aws_a.two.id */ aws_a.one.id\n}\n",
    )
    .unwrap();
    let plan = Plan { json: json!({}) };
    let modules = Modules::new(&plan, Some(folder.path())).unwrap();
    let found = modules.follow("", "local.v", &mut Default::default());
    assert_eq!(
        found.iter().map(|t| t.block.as_str()).collect::<Vec<_>>(),
        ["aws_a.one"]
    );
}
