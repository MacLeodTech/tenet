// Each test file uses its own part of this.
#![allow(dead_code)]

use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Two connected services, with nothing wrong.
pub fn arch() -> Value {
    json!({
        "nodes": [
            {"unique-id": "api", "node-type": "service", "name": "API", "description": "d"},
            {"unique-id": "db", "node-type": "database", "name": "DB", "description": "d"}
        ],
        "relationships": [{"unique-id": "api-db", "relationship-type":
            {"connects": {"source": {"node": "api"}, "destination": {"node": "db"}}}}]
    })
}

/// A new empty folder under the build folder.
pub fn scratch() -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub struct Run {
    pub code: i32,
    pub outputs: Vec<Value>,
    pub text: String,
}

impl Run {
    pub fn has(&self, code: &str, path: &str, message: &str) -> bool {
        self.outputs
            .iter()
            .any(|o| o["code"] == code && o["path"] == path && o["message"] == message)
    }
}

/// Runs `tenet validate --format json` in a new folder holding arch.json and the other files given.
pub fn validate(arch: &Value, files: &[(&str, Value)]) -> Run {
    let dir = scratch();
    std::fs::write(dir.join("arch.json"), arch.to_string()).unwrap();
    let mut args = vec![
        "validate".to_string(),
        "--arch".into(),
        "arch.json".into(),
        "--format".into(),
        "json".into(),
    ];
    for (name, value) in files {
        std::fs::write(dir.join(name), value.to_string()).unwrap();
        match *name {
            "pattern.json" => args.extend(["--pattern".into(), name.to_string()]),
            "url-map.json" => args.extend(["--url-map".into(), name.to_string()]),
            _ => {}
        }
    }
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(&args)
        .current_dir(&dir)
        .output()
        .unwrap();
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout).unwrap_or(Value::Null);
    let outputs = [
        "jsonSchemaValidationOutputs",
        "spectralSchemaValidationOutputs",
    ]
    .iter()
    .flat_map(|key| report[key].as_array().cloned().unwrap_or_default())
    .collect();
    Run {
        code: out.status.code().unwrap_or(-1),
        outputs,
        text,
    }
}

/// The lines Rust prints for every case of a module.
pub fn replayed(module: &str, check: impl Fn(&str, &[String])) {
    for case in recorded(module) {
        let (dir, path, tf, types) = written(&case);
        let lines =
            match tenet::drift::terraform(&case["arch"], &path, types.as_deref(), tf.as_deref()) {
                Ok(found) => found.iter().map(|f| f.line.clone()).collect(),
                Err(tenet::drift::Failed::Input(error)) => vec![error.0],
                Err(tenet::drift::Failed::Design(why)) => vec![why],
            };
        check(case["test"].as_str().unwrap(), &lines);
        drop(dir);
    }
}

fn recorded(module: &str) -> Vec<Value> {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/drift_terraform")
        .join(format!("{module}.json"));
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

type Written = (PathBuf, PathBuf, Option<PathBuf>, Option<Vec<String>>);

/// A case's files in a new folder: (the folder, the plan, the `.tf` folder, the types).
fn written(case: &Value) -> Written {
    let dir = scratch();
    let path = dir.join("show.json");
    std::fs::write(&path, case["plan"].as_str().unwrap()).unwrap();
    let tf = case["tf"].as_object().map(|files| {
        let folder = dir.join("tf");
        std::fs::create_dir_all(&folder).unwrap();
        for (name, text) in files {
            let at = folder.join(name);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text.as_str().unwrap()).unwrap();
        }
        folder
    });
    let types = case["types"]
        .as_array()
        .map(|t| t.iter().map(|v| v.as_str().unwrap().into()).collect());
    (dir, path, tf, types)
}

/// Replays the cases `tests/compare/record_drift.py` recorded from one module of the Python tests:
/// those whose test (`Class.name`) is wanted. The lines and findings must be Python's.
pub fn replay(module: &str, wanted: impl Fn(&str) -> bool) {
    use tenet::drift::{self, Failed};
    let cases: Vec<Value> = recorded(module)
        .into_iter()
        .filter(|c| wanted(c["test"].as_str().unwrap()))
        .collect();
    assert!(!cases.is_empty(), "no case of {module} was chosen");
    let mut wrong = Vec::new();
    for case in &cases {
        let (_, path, tf, types) = written(case);
        let found = drift::terraform(&case["arch"], &path, types.as_deref(), tf.as_deref());
        let got = match found {
            Ok(found) => json!({
                "lines": found.iter().map(|f| tenet::py::shown(&f.line)).collect::<Vec<_>>(),
                "json": found.into_iter().map(|f| f.json).collect::<Vec<_>>(),
            }),
            Err(Failed::Input(error)) => json!({"refused": tenet::py::shown(&error.0)}),
            Err(Failed::Design(why)) => json!({"traceback": why}),
        };
        let same = match case["traceback"].as_str() {
            Some(_) => got["traceback"].is_string(),
            None => ["lines", "json", "refused"]
                .iter()
                .all(|k| got[*k] == case[*k]),
        };
        if !same {
            let python = json!({"lines": case["lines"], "refused": case["refused"],
                                "traceback": case["traceback"]});
            wrong.push(format!(
                "{}\n  python: {python}\n  rust:   {}",
                case["test"],
                json!({"lines": got["lines"], "refused": got["refused"],
                       "traceback": got["traceback"]})
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {} differ:\n{}",
        wrong.len(),
        cases.len(),
        wrong.iter().take(5).cloned().collect::<Vec<_>>().join("\n")
    );
}
