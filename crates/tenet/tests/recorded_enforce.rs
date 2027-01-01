//! Cases of tests/compare/enforce.mjs, with what the Python tools printed for each. They run
//! without Python.
mod common;

use serde_json::Value;
use std::process::Command;

fn decode(text: &str) -> Vec<u8> {
    let (mut held, mut bits, mut out) = (0u32, 0, Vec::new());
    for c in text.bytes() {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => break,
        };
        held = (held << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}

#[test]
fn what_was_recorded_from_the_python_tools_is_printed() {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/compare/enforce/cases.json");
    let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    assert!(cases.len() > 200);
    assert!(
        cases
            .iter()
            .filter(|c| c["options"]["tfshow"].is_string())
            .count()
            > 80
    );
    assert!(
        cases
            .iter()
            .filter(|c| c["options"]["kubernetes"].is_string())
            .count()
            > 80
    );
    assert!(
        cases
            .iter()
            .filter(|c| c["options"]["terraform"].is_string())
            .count()
            > 40
    );
    let mut wrong = Vec::new();
    for case in &cases {
        // Windows takes a name in any case for the pattern, there as Python does, and these
        // were recorded where it is not so.
        let mut names = case["files"].as_object().unwrap().keys();
        if cfg!(windows) && names.any(|n| n.chars().any(char::is_uppercase)) {
            continue;
        }
        let repo = common::scratch();
        for (name, held) in case["files"].as_object().unwrap() {
            let path = repo.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, decode(held.as_str().unwrap())).unwrap();
        }
        let design = common::scratch().join("a.json");
        std::fs::write(&design, case["arch"].to_string()).unwrap();
        let options = &case["options"];
        let mut run = Command::new(env!("CARGO_BIN_EXE_tenet"));
        let tool = case["tool"].as_str().unwrap();
        run.arg(tool).arg("--arch").arg(&design);
        if tool == "drift" {
            let given = ["compose", "kubernetes", "terraform"]
                .iter()
                .find_map(|name| Some((*name, options[*name].as_str()?)));
            let (name, value) = given.unwrap();
            run.arg(format!("--{name}")).arg(repo.join(value));
            if let Some(types) = options["tf_types"].as_array() {
                let types: Vec<&str> = types.iter().filter_map(Value::as_str).collect();
                run.arg("--tf-types").arg(types.join(","));
            }
            if let Some(folder) = options["tf_dir"].as_str() {
                run.arg("--tf-dir").arg(repo.join(folder));
            }
        } else {
            if options["model_only"] == true {
                run.arg("--model-only");
            }
            run.arg("--repo").arg(&repo);
            for name in ["compose", "only"] {
                if let Some(value) = options[name].as_str() {
                    run.arg(format!("--{name}")).arg(value);
                }
            }
            // A plan and a folder of `.tf` files are named from where the command runs.
            for (option, name) in [
                ("tfshow", "--tfshow"),
                ("tf_dir", "--tf-dir"),
                ("kubernetes", "--kubernetes"),
            ] {
                if let Some(value) = options[option].as_str() {
                    run.arg(name).arg(repo.join(value));
                }
            }
        }
        let out = run.output().unwrap();
        let printed = String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n");
        let code = out.status.code().map(i64::from);
        if code != case["code"].as_i64() || printed != case["out"].as_str().unwrap() {
            wrong.push(format!(
                "{}: exit {code:?}, not {}\n{printed}--- python:\n{}",
                case["name"],
                case["code"],
                case["out"].as_str().unwrap()
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {}\n{}",
        wrong.len(),
        cases.len(),
        wrong[..wrong.len().min(5)].join("\n")
    );
}
