//! Every case under `tests/compare/cases` that records what `calm validate` said must give
//! the same here. `node tests/compare/validate.mjs --only case --record` writes the records.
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
