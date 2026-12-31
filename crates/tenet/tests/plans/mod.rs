//! Plans and designs for the tests of `enforce --tfshow`.
#![allow(dead_code)]
use super::common;
use serde_json::{Value, json};
use tenet::enforce;

pub fn resource(address: &str, values: Value) -> Value {
    // The type is the part before the name, after any module path.
    let parts: Vec<&str> = address.split('[').next().unwrap().split('.').collect();
    json!({"address": address, "type": parts[parts.len() - 2], "mode": "managed", "values": values})
}

pub fn plan(resources: Vec<Value>) -> Value {
    json!({"planned_values": {"root_module": {"resources": resources}}})
}

/// A design of one data store with one control of these checks.
pub fn design(checks: Vec<Value>) -> Value {
    json!({"nodes": [{"unique-id": "db", "node-type": "database", "controls": {"c": {"requirements": [
        {"config": {"control-id": "SEC-1", "enforcement": checks}}]}}}]})
}

pub struct Judged {
    pub violations: Vec<String>,
    pub unverified: Vec<String>,
}

pub fn judge(arch: &Value, plan: &Value) -> Judged {
    let dir = common::scratch();
    let file = dir.join("plan.json");
    std::fs::write(&file, plan.to_string()).unwrap();
    let options = enforce::Options {
        repo: dir,
        tfshow: Some(file),
        ..Default::default()
    };
    let report = enforce::run(arch, &options).unwrap();
    let message = |f: &enforce::findings::Finding| f.json["message"].as_str().unwrap().to_string();
    Judged {
        violations: report.violations.iter().map(message).collect(),
        unverified: report.unverified.iter().map(message).collect(),
    }
}
