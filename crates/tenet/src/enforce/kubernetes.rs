//! The checks of rendered Kubernetes manifests.

use super::findings::{Element, Findings, Subject};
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

/// The workloads of a part and of what it holds.
#[derive(Default)]
struct Of<'i> {
    found: Vec<&'i Workload>,
    missing: Vec<String>,
    /// The parts deployed by other means.
    elsewhere: Vec<String>,
}

fn of_part<'i>(
    arch: &Value,
    nodes: &[Value],
    part: &Value,
    workloads: &'i [Workload],
) -> Result<Of<'i>, String> {
    let mut of = Of::default();
    let members = exposure::inside(arch, part)?;
    for &id in std::iter::once(&part).chain(&members) {
        let node = nodes.iter().rev().find(|n| py::equal(&n["unique-id"], id));
        let node = node.unwrap_or(&Value::Null);
        let runtime = compose::runtime(node);
        let has = |key: &str| runtime.is_some_and(|r| r.contains_key(key));
        let declared = has("kubernetes-workload");
        let external = runtime.and_then(|r| r.get("external")).is_some_and(truthy);
        if !declared && (external || has("compose-service") || has("terraform-address")) {
            of.elsewhere.push(py::string(id));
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
                of.missing.push(py::string(given));
            }
            // As Python does it: one already taken for another name is left out, and two alike
            // taken at once are both kept.
            let new: Vec<&Workload> = mine.into_iter().filter(|w| !of.found.contains(w)).collect();
            of.found.extend(new);
        }
    }
    Ok(of)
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
    let of = match part {
        Some(part) => of_part(run.arch, run.nodes, part, &inventory.workloads)?,
        None => Of {
            found: inventory.workloads.iter().collect(),
            ..Of::default()
        },
    };
    let require_digest = truthy(&check["require-digest"]);
    let out: &mut Findings = &mut run.out;
    let file = file(run.options);
    for workload in of.found {
        for image in &workload.images {
            if !compose::pinned(image, require_digest) {
                let why = format!("{} image '{image}'", kube::label(workload));
                out.add_at(about, &why, &file, None);
            }
        }
    }
    for name in of.missing {
        out.skipped(about, &format!("no workload in the manifests is '{name}'"));
    }
    if !of.elsewhere.is_empty() {
        out.assumed(&[format!(
            "{said}: {}: deployed by other means than Kubernetes, so no image of it was judged",
            of.elsewhere.join(", ")
        )]);
    }
    Ok(true)
}

/// `tf-ports` on the manifests, each fault on the parts whose workload it is. False where they
/// could not be read.
pub fn ports(run: &mut Run, about: Subject) -> bool {
    run.manifests_read = true;
    let inventory = match loaded(&run.manifests, run.options) {
        Some(Ok(inventory)) => inventory,
        Some(Err(why)) => {
            run.out.add(about, why);
            return false;
        }
        None => return true,
    };
    let (faults, unverified) = kube::ports::open_ports(inventory);
    let file = file(run.options);
    for (workload, text) in faults {
        let on = workload.map(|w| owners(run.nodes, w)).unwrap_or_default();
        let text = match workload {
            Some(workload) => format!("{}: {text}", kube::label(workload)),
            None => text,
        };
        let on: Vec<&Element> = match on.is_empty() {
            true => vec![about.element],
            false => on.iter().collect(),
        };
        for element in on {
            run.out
                .add_at(Subject { element, ..about }, &text, &file, None);
        }
    }
    for text in unverified {
        run.out.skipped(about, &text);
    }
    true
}

/// The parts this workload is deployed for.
fn owners(nodes: &[Value], workload: &Workload) -> Vec<Element> {
    let owns = |node: &Value| {
        let runtime = compose::runtime(node);
        let get = |key: &str| runtime.and_then(|r| r.get(key));
        // A terraform-address beside a workload is the identity it signs in as, so it does not
        // rule one out.
        let elsewhere = get("external").is_some_and(truthy) || get("compose-service").is_some();
        if get("kubernetes-workload").is_none() && elsewhere {
            return false;
        }
        match get("kubernetes-workload").unwrap_or(&node["unique-id"]) {
            Value::Array(named) => named.iter().any(|n| kube::matches(workload, n)),
            named => kube::matches(workload, named),
        }
    };
    nodes
        .iter()
        .filter(|node| owns(node))
        .map(|node| Element {
            kind: "node",
            id: node["unique-id"].clone(),
        })
        .collect()
}
