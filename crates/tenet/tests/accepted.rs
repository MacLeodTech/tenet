//! Accepted findings, against what `applyAccepted` of `accepted.mjs` answered
//! (`tests/compare/record_accepted.mjs`).

use std::path::Path;

use serde_json::Value;
use tenet::check::accepted::{self, Places};
use tenet::design::yaml;

fn write(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

#[test]
fn answers_as_the_current_tool_does() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("data/accepted.json")).unwrap();
    let text = |v: &Value| v.as_str().unwrap().to_string();
    let mut wrong = Vec::new();
    for case in &cases {
        let links = case["links"].as_array().unwrap();
        // Windows may not let a test make a link.
        if cfg!(windows) && !links.is_empty() {
            continue;
        }
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let design = repo.join(text(&case["at"]));
        write(&design, &text(&case["design"]));
        for (name, body) in case["files"].as_object().unwrap() {
            write(&repo.join(name), &text(body));
        }
        #[cfg(unix)]
        for link in links {
            let name = repo.join(text(&link[0]));
            std::fs::create_dir_all(name.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(text(&link[1]), name).unwrap();
        }
        let written = text(&case["design"]);
        let list = yaml::parse(&written).unwrap().data["accepted"].clone();
        let places = Places {
            repo: &repo,
            design: &design,
            text: &written,
        };
        let findings = case["findings"].as_array().unwrap().clone();
        let found = accepted::apply(findings, &list, case["today"].as_str().unwrap(), &places)
            .unwrap_or_else(|why| panic!("{}: {why}", case["name"]));
        for (ours, theirs) in found.iter().zip(case["expected"].as_array().unwrap()) {
            if ours != theirs {
                wrong.push(format!(
                    "{}\n  today: {theirs}\n  rust:  {ours}",
                    case["name"]
                ));
            }
        }
        assert_eq!(found.len(), case["expected"].as_array().unwrap().len());
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
