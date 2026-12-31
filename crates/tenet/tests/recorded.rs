//! Every case under `tests/compare/cases` that records what `calm validate` said must give
//! the same here. `node tests/compare/validate.mjs --only case --record` writes the records.
mod common;

use serde_json::Value;
use std::collections::BTreeSet;
use std::path::Path;

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// The parts of each output that are compared.
fn outputs<'a>(all: impl Iterator<Item = &'a Value>, dir: &str, wording: bool) -> BTreeSet<String> {
    let compared = if wording { 3 } else { 4 };
    all.map(|o| {
        let parts = ["code", "severity", "path", "message"];
        // Windows writes the same path with the other slash.
        let text = |k: &&str| {
            let text = o[*k].as_str().unwrap_or("").replace(dir, "<dir>");
            text.replace('\\', "/")
        };
        parts[..compared]
            .iter()
            .map(text)
            .collect::<Vec<_>>()
            .join("  ")
    })
    .collect()
}

#[test]
fn every_recorded_case_gives_what_calm_gave() {
    // Built without `..`, so that it is written as tenet writes a path.
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let compare = root.join("tests").join("compare");
    let meant = read(&compare.join("meant.json"));
    let mut wrong = Vec::new();
    for entry in std::fs::read_dir(compare.join("cases")).unwrap() {
        let dir = entry.unwrap().path();
        if !dir.join("expected.json").exists() {
            continue;
        }
        let name = dir.file_name().unwrap().to_string_lossy().into_owned();
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"));
        command
            .current_dir(&dir)
            .args(["validate", "--strict", "--format", "json", "--arch"]);
        command.arg(dir.join("arch.json"));
        for (file, option) in [("pattern.json", "--pattern"), ("url-map.json", "--url-map")] {
            if dir.join(file).exists() {
                command.arg(option).arg(dir.join(file));
            }
        }
        let out = command.output().unwrap();
        let report: Option<Value> = serde_json::from_slice(&out.stdout).ok();
        if let Some(exit) = meant[&name]["exit"].as_i64() {
            if out.status.code() != Some(exit as i32) {
                wrong.push(format!(
                    "{name}: exit {:?}, meant {exit}",
                    out.status.code()
                ));
            }
            continue;
        }
        // Where only the wording differs, everything else is still held to.
        let wording = meant[&name]["wording"].as_bool() == Some(true);
        let calm = read(&dir.join("expected.json"));
        // Where calm stops without a report, tenet must only fail too.
        let Some(listed) = calm["outputs"].as_array() else {
            if out.status.code() != Some(1) {
                wrong.push(format!(
                    "{name}: calm stops, tenet exits {:?}",
                    out.status.code()
                ));
            }
            continue;
        };
        let at = dir.to_string_lossy();
        let wanted = outputs(listed.iter(), &at, wording);
        let got = report.as_ref().map(|r| {
            let lists = [
                "jsonSchemaValidationOutputs",
                "spectralSchemaValidationOutputs",
            ];
            outputs(
                lists
                    .iter()
                    .flat_map(|l| r[l].as_array().into_iter().flatten()),
                &at,
                wording,
            )
        });
        if got.as_ref() != Some(&wanted)
            || out.status.code().map(i64::from) != calm["code"].as_i64()
        {
            let got = got.unwrap_or_default();
            let missing: Vec<_> = wanted.difference(&got).take(3).collect();
            let extra: Vec<_> = got.difference(&wanted).take(3).collect();
            wrong.push(format!(
                "{name}: exit {:?}\n  missing {missing:#?}\n  extra {extra:#?}",
                out.status.code()
            ));
        }
    }
    wrong.sort();
    assert!(
        wrong.is_empty(),
        "{} cases differ:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

/// The designs `tests/compare/design.mjs --record` kept, each with a fingerprint of what the
/// current code gave for it. When one differs, run that script to see how.
#[test]
fn designs_are_read_as_the_current_code_reads_them() {
    use sha2::{Digest, Sha256};
    use tenet::design::{js, load};
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let record = std::fs::read_to_string(repo.join("tests/compare/designs.json")).unwrap();
    let cases: Vec<Value> = serde_json::from_str(&record).unwrap();
    assert!(cases.len() > 60, "{}", cases.len());

    // A copy, so that nothing is written beside the originals.
    let work = common::scratch();
    for folder in ["examples", "standards", "controls", "templates"] {
        copy(&repo.join(folder), &work.join(folder));
    }
    let mut differ = Vec::new();
    for case in &cases {
        let file = work.join(case["file"].as_str().unwrap());
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, case["text"].as_str().unwrap()).unwrap();
        let (line, _) = load::line(&file, &load::Options::default());
        let mut report: Value = serde_json::from_str(&line).unwrap();
        portable(&mut report, work.to_str().unwrap());
        // Read again, the order of keys is kept and numbers are written as before.
        let report = js::stringify(&js::normal(report));
        let found: String = Sha256::digest(&report)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if case["expected"] != found.as_str() {
            differ.push(format!("{}: {report:.300}", case["name"]));
        }
    }
    assert!(differ.is_empty(), "{}", differ.join("\n"));
}

/// The folder of the run written as `<work>`, with `/` between the parts of its paths.
fn portable(value: &mut Value, work: &str) {
    match value {
        Value::String(text) if text.contains(work) => {
            *text = text.replace(work, "<work>").replace('\\', "/");
        }
        Value::Array(items) => items.iter_mut().for_each(|v| portable(v, work)),
        Value::Object(map) => map.values_mut().for_each(|v| portable(v, work)),
        _ => {}
    }
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &to.join(entry.file_name()));
        } else {
            std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}
