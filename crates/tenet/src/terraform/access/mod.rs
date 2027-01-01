//! `tools/access.py`: what the parts of a Terraform plan are given access to. A plan shows what is
//! allowed, not what talks to what.

pub mod forms;
pub mod grants;
pub mod wide;

use super::refs::{self, arguments};
use super::{Plan, Resources};
use crate::py;
use indexmap::IndexMap;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path as FsPath;

/// Arguments, at any depth, that name an identity the running code does not hold.
const NOT_HELD: [&str; 5] = [
    "execution_role_arn",
    "build_config",
    "environment",
    "environment_variables",
    "env",
];
const NOT_HELD_SETTINGS: &str = "app_settings";

/// Resource address to the ids of the parts that name it, each once.
pub type Holders = IndexMap<String, Vec<Value>>;
/// (source parts, destination parts, the grants or rules that say so)
pub type Path = (Vec<Value>, Vec<Value>, Vec<String>);

/// The parts at both ends of a path, and what allows it.
type Ends = (Vec<Value>, Vec<Value>, BTreeSet<String>);

/// The paths found so far: by the names of the parts at each end, the ids and what allows it.
#[derive(Default)]
struct Paths<'h> {
    holders: Option<&'h Holders>,
    found: BTreeMap<(Vec<String>, Vec<String>), Ends>,
}

impl<'h> Paths<'h> {
    /// The parts that hold any of these resources, in order.
    fn end(&self, addresses: &[&str]) -> (Vec<String>, Vec<Value>) {
        let mut ids: BTreeMap<String, &Value> = BTreeMap::new();
        for address in addresses {
            for id in self
                .holders
                .and_then(|h| h.get(*address))
                .into_iter()
                .flatten()
            {
                ids.insert(py::string(id), id);
            }
        }
        ids.into_iter().map(|(name, id)| (name, id.clone())).unzip()
    }

    fn add(&mut self, source: &str, targets: &[&str], grant: &str, apart: bool) {
        let (from, sources) = self.end(&[source]);
        let (to, targets) = self.end(targets);
        // Between resources of the same parts there is nothing to draw.
        if apart && from == to {
            return;
        }
        self.found
            .entry((from, to))
            .or_insert_with(|| (sources, targets, BTreeSet::new()))
            .2
            .insert(grant.to_string());
    }
}

/// The access the plan allows between parts, and the notes. The caller drops what the design
/// approves.
pub fn find(
    plan: &Plan,
    resources: &Resources,
    holders: &Holders,
    part_types: &[String],
    tf_dir: Option<&FsPath>,
) -> Result<(Vec<Path>, Vec<String>), String> {
    // Python orders the parts of a path by id, and stops where two cannot be compared.
    let mut ids = holders.values().flatten();
    if let Some(first) = ids.next()
        && !ids.all(|id| id.is_string() == first.is_string())
    {
        return Err("the ids of the design's nodes are not all text".into());
    }
    let mut notes = vec!["connections: only access the plan allows and the design lacks is looked for, from identity grants, security groups and network rules".to_string()];
    // An ECS execution role is used by the platform to start a task, not by the application.
    let mut left_out = NOT_HELD.to_vec();
    left_out.push(NOT_HELD_SETTINGS);
    let configuration = arguments(plan, &["aws_iam_policy_document"], &left_out)?;
    if configuration.is_empty() {
        notes.push(
            "the plan has no configuration (a state file?), so identity grants were not compared"
                .into(),
        );
    }
    let (configuration, granted, unclear) = forms::expand(plan, configuration, resources)?;
    let (configuration, lost) = refs::traced(plan, &configuration, tf_dir)?;
    notes.extend(lost);
    let not_run_as = grants::platform_only(plan, &configuration, tf_dir)?;
    let mut paths = Paths {
        holders: Some(holders),
        found: BTreeMap::new(),
    };
    let mut skipped = BTreeSet::new();
    let mut holding = grants::Holding::new();
    let given = grants::grants_given(
        &configuration,
        &granted,
        holders,
        part_types,
        &mut skipped,
        &mut holding,
        &not_run_as,
    );
    for (source, targets, grant) in &given {
        let targets: Vec<&str> = targets.iter().map(String::as_str).collect();
        paths.add(source, &targets, grant, false);
    }
    let mut everywhere = wide::Wide::new(plan, &configuration, &granted, tf_dir)?;
    for (source, target, grant) in everywhere.paths(&holding, holders)? {
        paths.add(&source, &[target], &grant, true);
    }
    notes.extend(everywhere.notes());
    let (invoked, unsure) = forms::invocations(&configuration, &granted, holders);
    for (source, target, permission) in &invoked {
        paths.add(source, &[target], permission, true);
    }
    skipped.extend(unsure);
    skipped.extend(unclear);
    if !skipped.is_empty() {
        let skipped: BTreeSet<String> = skipped.iter().map(|s| forms::plain(s)).collect();
        let skipped: Vec<String> = skipped.into_iter().collect();
        notes.push(format!("grants not traced: {}", skipped.join(", ")));
    }
    let paths = paths
        .found
        .into_values()
        .map(|(a, b, evidence)| {
            let evidence: BTreeSet<String> = evidence.iter().map(|e| forms::plain(e)).collect();
            (a, b, evidence.into_iter().collect())
        })
        .collect();
    let notes = notes.iter().map(|n| forms::plain(n)).collect();
    Ok((paths, notes))
}
