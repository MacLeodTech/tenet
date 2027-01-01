//! The checks of the repository's Compose file.

use super::findings::{Findings, Subject};
use super::{Judged, key};
use crate::compose::{self, Project};
use crate::py::{self, listed, re::Pattern, truthy};
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::LazyLock;

/// What a part says it is deployed as: `metadata: [{runtime: {...}}]`.
pub fn runtime(node: &Value) -> Option<&Map<String, Value>> {
    let held = &node["metadata"];
    let maps = match held {
        Value::Array(maps) => maps.as_slice(),
        one => std::slice::from_ref(one),
    };
    maps.iter().find_map(|m| m.get("runtime")?.as_object())
}

/// Whether an image carries a version tag other than latest, or a digest.
pub(crate) fn pinned(image: &str, require_digest: bool) -> bool {
    // Not the name of an image at all.
    if image.is_empty() || image.chars().any(char::is_whitespace) {
        return false;
    }
    if image.contains("@sha256:") {
        return true;
    }
    let last = image.rsplit('/').next().unwrap_or_default();
    let last = last.split('@').next().unwrap_or_default();
    let tag = last.split_once(':').map_or("", |(_, tag)| tag);
    // A tag still to be filled in ("${TAG}") says nothing about which version runs.
    !require_digest && !["", "latest"].contains(&tag) && !tag.contains(['$', '{'])
}

/// Every node by its id, in the order first named.
fn by_id(nodes: &[Value]) -> Vec<(&Value, &Value)> {
    let mut found: Vec<(&Value, &Value)> = Vec::new();
    for node in nodes {
        let id = &node["unique-id"];
        match found.iter_mut().find(|(other, _)| *other == id) {
            Some(entry) => entry.1 = node,
            None => found.push((id, node)),
        }
    }
    found
}

/// `compose-socket-holders` and `compose-images-pinned`: each service of the file.
pub fn services(
    out: &mut Findings,
    repo: &Path,
    named: Option<&str>,
    nodes: &[Value],
    about: Subject,
    check: &Value,
) -> Result<(), String> {
    let (name, project) = match compose::project(repo, named) {
        Ok(found) => found,
        Err(error) => {
            out.add(about, &error.0);
            return Ok(());
        }
    };
    let Some(project) = project else {
        out.add(about, &format!("{name} not found"));
        return Ok(());
    };
    if out.only.is_none() {
        out.assumed(&project.notes);
    }
    let file = Path::new(&name)
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    if key(check, "check")? == "compose-socket-holders" {
        let allowed: Vec<Value> = by_id(nodes)
            .into_iter()
            .filter_map(|(id, node)| {
                let runtime = runtime(node)?;
                truthy(runtime.get("mounts-docker-socket")?)
                    .then(|| runtime.get("compose-service").unwrap_or(id).clone())
            })
            .collect();
        for (service, held) in &project.services {
            let mounts = listed(held.get("volumes"))
                .iter()
                .any(|v| py::string(v).contains("docker.sock"));
            if mounts && !allowed.iter().any(|a| a.as_str() == Some(service)) {
                out.add_at(
                    about,
                    &format!("service '{service}' mounts docker.sock"),
                    &file,
                    None,
                );
            }
        }
        return Ok(());
    }
    let require_digest = truthy(&check["require-digest"]);
    for (service, held) in &project.services {
        let image = &held["image"];
        if !truthy(image) {
            continue;
        }
        let image = image
            .as_str()
            .ok_or_else(|| format!("the image of service '{service}' is not text"))?;
        if !pinned(image, require_digest) {
            out.add_at(
                about,
                &format!("service '{service}' image '{image}'"),
                &file,
                None,
            );
        }
    }
    Ok(())
}

/// Whether a Compose port entry is reachable from another machine.
fn published(port: &Value) -> Result<bool, String> {
    static LOOPBACK: LazyLock<Pattern> = LazyLock::new(|| {
        Pattern::new(r"^(127(\.\d{1,3}){3}|\[::1\]|::1):").expect("a pattern of ours")
    });
    let written = if port.is_object() {
        format!("{}:", port.get("host_ip").map_or("None".into(), py::string))
    } else {
        py::string(port)
    };
    Ok(!LOOPBACK.search(&written)?)
}

/// Why a service is reachable, why that cannot be told, what to mention.
#[derive(Default)]
struct Exposure {
    reachable: Option<String>,
    unknown: Option<String>,
    note: Option<String>,
}

fn exposure(project: &Project, service: &str) -> Result<Exposure, String> {
    let mut found = Exposure::default();
    let mut seen = Vec::new();
    let mut name = service.to_string();
    while !seen.contains(&name) {
        seen.push(name.clone());
        let Some(service) = project.services.get(&name) else {
            found.unknown = Some(format!("service '{name}' is not in this file"));
            found.note = None;
            return Ok(found);
        };
        let mode = &service["network_mode"];
        let mode = if truthy(mode) {
            py::string(mode)
        } else {
            String::new()
        };
        let unknown = if mode.contains('$') {
            Some(format!("network_mode {mode} depends on a variable"))
        } else if mode.starts_with("container:") {
            Some(format!("{mode} is not in this file"))
        } else {
            None
        };
        if unknown.is_some() {
            found.unknown = unknown;
            found.note = None;
            return Ok(found);
        }
        if mode == "host" {
            found.reachable = Some(format!("service '{name}' uses the host network"));
            found.note = None;
            return Ok(found);
        }
        let mut ports = Vec::new();
        for port in listed(service.get("ports")) {
            if published(&port)? {
                ports.push(py::string(&port));
            }
        }
        if !ports.is_empty() {
            found.reachable = Some(format!("service '{name}' publishes {}", ports.join(", ")));
            found.note = None;
            return Ok(found);
        }
        let networks: Vec<String> = match &service["networks"] {
            Value::Array(items) => items.iter().map(py::string).collect(),
            Value::Object(map) => map.keys().cloned().collect(),
            _ => Vec::new(),
        };
        for network in networks {
            let spec = project.networks.get(&network).unwrap_or(&Value::Null);
            let driver = spec["driver"].as_str().unwrap_or_default();
            if ["macvlan", "ipvlan", "host"].contains(&driver) {
                found.reachable = Some(format!(
                    "service '{name}' is on the {driver} network '{network}'"
                ));
                found.note = None;
                return Ok(found);
            }
            if truthy(&spec["external"]) {
                found.note = Some(format!(
                    "service '{name}' joins external network '{network}', whose kind this file does not show"
                ));
            }
        }
        match mode.strip_prefix("service:") {
            Some(next) => name = next.to_string(),
            None => break,
        }
    }
    Ok(found)
}

/// `compose-not-published`: the service of the part the control is on.
pub fn not_published(
    out: &mut Findings,
    judged: &mut Judged,
    repo: &Path,
    named: Option<&str>,
    nodes: &[Value],
    about: Subject,
) -> Result<(), String> {
    let mut skip = |why: String| judged.skipped.push((about.message.clone(), why));
    if about.element.kind != "node" {
        skip("the control is not on a part".into());
        return Ok(());
    }
    let (file, project) = match compose::project(repo, named) {
        Ok(found) => found,
        Err(error) => {
            out.add(about, &error.0);
            judged.any = true;
            return Ok(());
        }
    };
    let Some(project) = project else {
        if named.is_some() {
            out.add(about, &format!("{file} not found"));
            judged.any = true;
        } else {
            skip(format!("no {file}"));
        }
        return Ok(());
    };
    let node = nodes
        .iter()
        .rev()
        .find(|n| n["unique-id"] == about.element.id);
    let service = node
        .and_then(runtime)
        .and_then(|r| r.get("compose-service"))
        .unwrap_or(&about.element.id);
    let Some(service) = service.as_str() else {
        out.add(about, "runtime.compose-service is one service name");
        judged.any = true;
        return Ok(());
    };
    if out.only.is_none() {
        out.assumed(&project.notes);
    }
    let found = exposure(&project, service)?;
    if let Some(unknown) = found.unknown {
        skip(format!("{file}: {unknown}"));
        return Ok(());
    }
    judged.any = true;
    if let Some(reachable) = found.reachable {
        out.add_at(about, &reachable, &file, None);
    } else if let Some(note) = found.note {
        out.skipped(about, &note);
    }
    Ok(())
}
