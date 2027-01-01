//! The checks of rendered Kubernetes manifests.

use super::findings::{Findings, Subject};
use super::{Run, compose, exposure, settings};
use crate::compose::InputError;
use crate::kube::{self, Inventory, Workload};
use crate::py::{self, listed, truthy};
use serde_json::Value;
use std::cell::OnceCell;

/// The manifests, or nothing when none are named; what is wrong with them otherwise.
fn loaded<'r>(
    cell: &'r OnceCell<Result<Inventory, InputError>>,
    options: &super::Options,
) -> Option<Result<&'r Inventory, &'r str>> {
    let path = options.kubernetes.as_ref()?;
    let read = cell.get_or_init(|| kube::inventory(path));
    Some(read.as_ref().map_err(|e| e.0.as_str()))
}

/// What a finding about the manifests is filed under: the name of what was given.
fn file(options: &super::Options) -> String {
    options
        .kubernetes
        .as_deref()
        .and_then(|p| p.file_name())
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The workloads of a part and of what it holds: (those, the names not found, the parts deployed
/// by other means).
fn of_part<'i>(
    arch: &Value,
    nodes: &[Value],
    part: &Value,
    workloads: &'i [Workload],
) -> Result<(Vec<&'i Workload>, Vec<String>, Vec<String>), String> {
    let mut found: Vec<&Workload> = Vec::new();
    let (mut missing, mut elsewhere) = (Vec::new(), Vec::new());
    let members = exposure::inside(arch, part)?;
    for &id in std::iter::once(&part).chain(&members) {
        let node = nodes.iter().rev().find(|n| py::equal(&n["unique-id"], id));
        let node = node.unwrap_or(&Value::Null);
        let runtime = compose::runtime(node);
        let has = |key: &str| runtime.is_some_and(|r| r.contains_key(key));
        let declared = has("kubernetes-workload");
        let external = runtime.and_then(|r| r.get("external")).is_some_and(truthy);
        if !declared && (external || has("compose-service") || has("terraform-address")) {
            elsewhere.push(py::string(id));
            continue;
        }
        let named = runtime
            .and_then(|r| r.get("kubernetes-workload"))
            .unwrap_or(id);
        let expected = declared
            || node["node-type"] == "service"
            || (py::equal(id, part) && members.is_empty());
        let named = match named {
            Value::Array(_) => listed(Some(named)),
            one => vec![one.clone()],
        };
        for given in &named {
            let mine: Vec<&Workload> = workloads
                .iter()
                .filter(|w| kube::matches(w, given))
                .collect();
            if mine.is_empty() && expected {
                missing.push(py::string(given));
            }
            for workload in mine {
                if !found.contains(&workload) {
                    found.push(workload);
                }
            }
        }
    }
    Ok((found, missing, elsewhere))
}

/// `compose-images-pinned` on the manifests: the images of the workloads a control is on, all of
/// them for one on the design. False where the manifests could not be read.
pub fn images(run: &mut Run, about: Subject, check: &Value) -> Result<bool, String> {
    run.manifests_read = true;
    let said = format!("{} ({})", py::string(about.control), about.element.named());
    let part = match about.element.kind {
        "design" => None,
        _ => match settings::part(run, about) {
            Some(part) => Some(part),
            None => {
                run.out.assumed(&[format!(
                    "{said}: it names no part, so no image was judged for it"
                )]);
                return Ok(true);
            }
        },
    };
    let inventory = match loaded(&run.manifests, run.options) {
        Some(Ok(inventory)) => inventory,
        Some(Err(why)) => {
            run.out.add(about, why);
            return Ok(false);
        }
        None => return Ok(true),
    };
    let (workloads, missing, elsewhere) = match part {
        Some(part) => of_part(run.arch, run.nodes, part, &inventory.workloads)?,
        None => (inventory.workloads.iter().collect(), Vec::new(), Vec::new()),
    };
    let require_digest = truthy(&check["require-digest"]);
    let out: &mut Findings = &mut run.out;
    let file = file(run.options);
    for workload in workloads {
        for image in &workload.images {
            if !compose::pinned(image, require_digest) {
                let why = format!("{} image '{image}'", kube::label(workload));
                out.add_at(about, &why, &file, None);
            }
        }
    }
    for name in missing {
        out.skipped(about, &format!("no workload in the manifests is '{name}'"));
    }
    if !elsewhere.is_empty() {
        out.assumed(&[format!(
            "{said}: {}: deployed by other means than Kubernetes, so no image of it was judged",
            elsewhere.join(", ")
        )]);
    }
    Ok(true)
}
