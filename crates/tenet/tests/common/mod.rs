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
