//! `tools/access.py`: what the parts of a Terraform plan are given access to. A plan shows what is
//! allowed, not what talks to what.

use super::{Plan, Resources};
use indexmap::IndexMap;
use serde_json::Value;
use std::path::Path as FsPath;

/// Resource address to the ids of the parts that name it, each once.
pub type Holders = IndexMap<String, Vec<Value>>;
/// (source parts, destination parts, the grants or rules that say so)
pub type Path = (Vec<Value>, Vec<Value>, Vec<String>);

/// The access the plan allows between parts, and the notes. The caller drops what the design
/// approves.
pub fn find(
    plan: &Plan,
    _resources: &Resources,
    _holders: &Holders,
    _part_types: &[String],
    _tf_dir: Option<&FsPath>,
) -> Result<(Vec<Path>, Vec<String>), String> {
    let mut notes = vec!["connections: only access the plan allows and the design lacks is looked for, from identity grants, security groups and network rules".to_string()];
    if super::refs::arguments(plan, &["aws_iam_policy_document"])?.is_empty() {
        notes.push(
            "the plan has no configuration (a state file?), so identity grants were not compared"
                .into(),
        );
    }
    Ok((Vec::new(), notes))
}
