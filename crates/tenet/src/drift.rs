//! `tools/drift.py` for Compose and Kubernetes: how a deployment differs from the design. Environment variables
//! are never read into the result.

use crate::compose::{self, InputError};
use crate::enforce::compose::runtime;
use crate::enforce::exposure::entry_points;
use crate::kube;
use crate::py::{self, listed, truthy};
use serde_json::{Map, Value, json};
use std::path::Path;

const COMPOSE_PROPS: [&str; 4] = [
    "networks",
    "internal-networks",
    "mounts-docker-socket",
    "reaches-external-network",
];
const NOT_PROPS: [&str; 5] = [
    "compose-service",
    "terraform-address",
    "kubernetes-workload",
    "external",
    "allowed-sources",
];
/// Node types that must be somewhere in a Compose file. Others are compared only if found.
const EXPECTED_TYPES: [&str; 2] = ["service", "database"];

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Missing,
    Drift,
    Unmodelled,
    Unreachable,
    Path,
    Skipped,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Kind::Missing => "MISSING  ",
            Kind::Drift => "DRIFT    ",
            Kind::Unmodelled => "UNMODELLED  ",
            Kind::Unreachable => "UNREACHABLE  ",
            Kind::Path => "UNDOCUMENTED PATH  ",
            Kind::Skipped => "NOT COMPARED  ",
        }
    }

    fn severity(self) -> &'static str {
        match self {
            Kind::Unmodelled => "warning",
            Kind::Skipped => "info",
            _ => "error",
        }
    }
}

/// A finding as JSON, and the line printed for it.
pub struct Finding {
    pub json: Value,
    pub line: String,
}

#[derive(Default)]
struct Findings(Vec<Finding>);

impl Findings {
    fn add(&mut self, kind: Kind, element: &Value, message: String) {
        self.say(kind, kind.severity(), element, message);
    }

    fn say(&mut self, kind: Kind, severity: &str, element: &Value, message: String) {
        self.0.push(Finding {
            line: format!("{}{message}", kind.label()),
            json: json!({"severity": severity, "source": "drift", "element": element,
                         "control": null, "message": message, "file": null, "line": null}),
        });
    }
}

struct Service {
    networks: Option<Vec<String>>,
    internal: Vec<String>,
    unknown: Vec<String>,
    mounts_socket: bool,
    reaches_external: Option<bool>,
}

impl Service {
    fn property(&self, name: &str) -> Value {
        match name {
            "networks" => json!(self.networks),
            "internal-networks" => json!(self.internal),
            "mounts-docker-socket" => json!(self.mounts_socket),
            _ => json!(self.reaches_external),
        }
    }
}

/// The networks of a service, or none when it uses the host's or another container's.
fn networks_of<'a>(
    services: &'a Map<String, Value>,
    name: &'a str,
    seen: &mut Vec<&'a str>,
) -> Option<Vec<String>> {
    let service = services.get(name).unwrap_or(&Value::Null);
    let mode = &service["network_mode"];
    let mode = if truthy(mode) {
        py::string(mode)
    } else {
        String::new()
    };
    if mode == "none" {
        return Some(Vec::new());
    }
    if let Some(other) = mode.strip_prefix("service:")
        && let Some((other, _)) = services.get_key_value(other)
        && !seen.contains(&name)
    {
        seen.push(name);
        return networks_of(services, other, seen);
    }
    if mode == "host" || mode.starts_with("service:") || mode.starts_with("container:") {
        return None;
    }
    Some(match &service["networks"] {
        Value::Array(items) if !items.is_empty() => items.iter().map(py::string).collect(),
        Value::Object(map) if !map.is_empty() => map.keys().cloned().collect(),
        _ => vec!["default".into()],
    })
}

fn inventory(project: &compose::Project) -> Vec<(&str, Service)> {
    let networks = &project.networks;
    let spec = |name: &str| networks.get(name).unwrap_or(&Value::Null);
    // Defined elsewhere, so whether it has a route out cannot be read here. Compose makes
    // `default` itself.
    let unsettled = |name: &str| {
        truthy(&spec(name)["external"]) || name != "default" && !networks.contains_key(name)
    };
    project
        .services
        .iter()
        .map(|(name, service)| {
            let used = networks_of(&project.services, name, &mut Vec::new());
            let those = |keep: &dyn Fn(&str) -> bool| -> Vec<String> {
                used.iter().flatten().filter(|n| keep(n)).cloned().collect()
            };
            let internal = those(&|n| truthy(&spec(n)["internal"]));
            let unknown = those(&unsettled);
            let open = used.as_ref().is_none_or(|used| {
                used.iter()
                    .any(|n| !internal.contains(n) && !unknown.contains(n))
            });
            let mounts_socket = listed(service.get("volumes"))
                .iter()
                .any(|v| py::string(v).contains("docker.sock"));
            let reaches_external = if open {
                Some(true)
            } else if unknown.is_empty() {
                Some(false)
            } else {
                None
            };
            let found = Service {
                networks: used,
                internal,
                unknown,
                mounts_socket,
                reaches_external,
            };
            (name.as_str(), found)
        })
        .collect()
}

fn differs(have: &Value, want: &Value) -> bool {
    if let (Value::Array(have), Value::Array(want)) = (have, want) {
        let sorted = |items: &[Value]| {
            let mut texts: Vec<String> = items.iter().map(py::string).collect();
            texts.sort();
            texts
        };
        return sorted(have) != sorted(want);
    }
    !py::equal(have, want)
}

struct Connection<'a> {
    id: &'a Value,
    from: &'a Value,
    to: &'a Value,
}

fn connections(arch: &Value) -> Result<Vec<Connection<'_>>, String> {
    let mut found = Vec::new();
    for relationship in arch["relationships"].as_array().into_iter().flatten() {
        let kind = relationship
            .get("relationship-type")
            .ok_or("a relationship has no relationship-type")?;
        let connects = &kind["connects"];
        if truthy(connects) {
            found.push(Connection {
                id: &relationship["unique-id"],
                from: &connects["source"]["node"],
                to: &connects["destination"]["node"],
            });
        }
    }
    Ok(found)
}

fn check(arch: &Value, project: &compose::Project, out: &mut Findings) -> Result<(), String> {
    let services = inventory(project);
    let service = |name: &str| services.iter().find(|(n, _)| *n == name);
    let nodes = arch["nodes"]
        .as_array()
        .ok_or("the design has no list of nodes")?;
    let connects = connections(arch)?;
    // Each part found in the file, and the service it is.
    let mut mapped: Vec<(&Value, &str)> = Vec::new();
    let mut known = Vec::new();
    for node in nodes {
        let id = node.get("unique-id").ok_or("a node has no unique-id")?;
        let named = py::string(id);
        let none = Map::new();
        let runtime = runtime(node).unwrap_or(&none);
        if runtime.get("external").is_some_and(truthy) {
            continue;
        }
        let declared = runtime.get("compose-service");
        let address = declared.unwrap_or(id);
        if address.is_array() || address.is_object() {
            return Err(format!(
                "node '{named}': compose-service is one service name"
            ));
        }
        let Some((name, inv)) = address.as_str().and_then(service) else {
            let by = |key: &str| declared.is_none() && runtime.contains_key(key);
            if by("kubernetes-workload") {
                out.add(
                    Kind::Skipped,
                    id,
                    format!("node '{named}' is deployed by Kubernetes, so it was not compared"),
                );
            } else if by("terraform-address") {
                out.add(
                    Kind::Skipped,
                    id,
                    format!("node '{named}' is deployed by Terraform, so it was not compared"),
                );
            } else if declared.is_some()
                || node["node-type"]
                    .as_str()
                    .is_some_and(|t| EXPECTED_TYPES.contains(&t))
                || !runtime.is_empty()
            {
                out.add(
                    Kind::Missing,
                    id,
                    format!("node '{named}' maps to {}, not deployed", py::repr(address)),
                );
            }
            continue;
        };
        known.push(*name);
        match mapped.iter_mut().find(|(other, _)| *other == id) {
            Some(entry) => entry.1 = name,
            None => mapped.push((id, name)),
        }
        for (property, want) in runtime {
            if NOT_PROPS.contains(&property.as_str()) {
                continue;
            }
            if COMPOSE_PROPS.contains(&property.as_str()) {
                let have = inv.property(property);
                if !inv.unknown.is_empty() && (property == "internal-networks" || have.is_null()) {
                    out.add(
                        Kind::Skipped,
                        id,
                        format!(
                            "node '{named}': {property} not verified: {} is external or not defined in this file",
                            inv.unknown.join(", ")
                        ),
                    );
                } else if differs(&have, want) {
                    out.add(
                        Kind::Drift,
                        id,
                        format!(
                            "node '{named}': {property} is {} in deployment, model says {}",
                            py::string(&have),
                            py::string(want)
                        ),
                    );
                }
            } else if !runtime.contains_key("terraform-address")
                && !runtime.contains_key("kubernetes-workload")
            {
                out.say(
                    Kind::Skipped,
                    "warning",
                    id,
                    format!(
                        "node '{named}': runtime.{property} is not something a Compose file shows; known are {}",
                        COMPOSE_PROPS.join(", ")
                    ),
                );
            }
        }
    }
    for (name, _) in &services {
        if !known.contains(name) {
            out.add(
                Kind::Unmodelled,
                &Value::Null,
                format!("{name} is deployed but not in the architecture"),
            );
        }
    }
    let of = |id: &Value| {
        mapped
            .iter()
            .find(|(other, _)| *other == id)
            .map(|(_, service)| *service)
    };
    // Every modelled connection needs a shared network.
    let mut covered = Vec::new();
    let pair = |a: &str, b: &str| {
        let mut pair = [a.to_string(), b.to_string()];
        pair.sort();
        pair
    };
    for connection in &connects {
        let (Some(a), Some(b)) = (of(connection.from), of(connection.to)) else {
            continue;
        };
        covered.push(pair(a, b));
        if a == b {
            continue;
        }
        let (Some((_, one)), Some((_, two))) = (service(a), service(b)) else {
            continue;
        };
        let what = format!(
            "'{}' ({}->{})",
            py::string(connection.id),
            py::string(connection.from),
            py::string(connection.to)
        );
        match (&one.networks, &two.networks) {
            (Some(one), Some(two)) => {
                if !one.iter().any(|n| two.contains(n)) {
                    out.add(
                        Kind::Unreachable,
                        connection.id,
                        format!("{what} but they share no network"),
                    );
                }
            }
            _ => out.add(
                Kind::Skipped,
                connection.id,
                format!("{what}: a service uses host or container networking, so reachability was not compared"),
            ),
        }
    }
    // Forbidden reachability: the model has no edge, yet they share a network. By service: parts
    // that run in one service share its connections, and a path is said once.
    for (i, (a, first)) in mapped.iter().enumerate() {
        for (b, second) in &mapped[i + 1..] {
            let this = pair(first, second);
            if first == second || covered.contains(&this) {
                continue;
            }
            covered.push(this);
            let (Some((_, one)), Some((_, two))) = (service(first), service(second)) else {
                continue;
            };
            let (a_named, b_named) = (py::string(a), py::string(b));
            if one.internal.iter().any(|n| two.internal.contains(n)) {
                out.add(
                    Kind::Path,
                    a,
                    format!("'{a_named}' and '{b_named}' share a network but the model has no relationship"),
                );
                continue;
            }
            let mut shared: Vec<&str> = one
                .unknown
                .iter()
                .filter(|n| two.unknown.contains(n))
                .map(String::as_str)
                .collect();
            shared.sort_unstable();
            shared.dedup();
            if !shared.is_empty() {
                out.add(
                    Kind::Skipped,
                    &Value::Null,
                    format!(
                        "'{a_named}' and '{b_named}' share {}, which is external or not defined in this file, so whether that is a path was not judged",
                        shared.join(", ")
                    ),
                );
            }
        }
    }
    Ok(())
}

/// Why a comparison did not run: the deployment file cannot be compared, or the design cannot
/// be read.
pub enum Failed {
    Input(InputError),
    Design(String),
}

pub fn compose(arch: &Value, path: &Path) -> Result<Vec<Finding>, Failed> {
    let project = compose::load(path).map_err(Failed::Input)?;
    if project.services.is_empty() {
        return Err(Failed::Input(InputError("no services".into())));
    }
    let mut out = Findings::default();
    check(arch, &project, &mut out).map_err(Failed::Design)?;
    for note in &project.notes {
        out.add(Kind::Skipped, &Value::Null, note.clone());
    }
    Ok(out.0)
}

pub fn kubernetes(arch: &Value, path: &Path) -> Result<Vec<Finding>, Failed> {
    let inventory = kube::inventory(path).map_err(Failed::Input)?;
    let found = || {
        connections(arch)?;
        let nodes = arch["nodes"]
            .as_array()
            .ok_or("the design has no list of nodes")?;
        let entries = entry_points(arch)?;
        kube::compare::compare(arch, nodes, &inventory, &entries, &EXPECTED_TYPES)
    };
    let mut out = Findings::default();
    for (kind, element, message) in found().map_err(Failed::Design)? {
        out.add(kind, &element, message);
    }
    Ok(out.0)
}
