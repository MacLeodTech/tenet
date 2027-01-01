//! `tools/kubeports.py`: which database or admin ports are opened from outside the cluster.
//!
//! A NetworkPolicy is not weighed, as a higher-priority Deny does not rescue an open firewall rule.

use super::{Inventory, Port, Service, Workload, label, same_namespace, selected};
use crate::enforce::ports::{PORTS, anywhere};
use crate::py::{self, ip, truthy};
use serde_json::{Map, Value};

/// A fault of a workload, or of no one workload.
pub type Fault<'i> = (Option<&'i Workload>, String);

fn listed_port(value: &Value) -> bool {
    PORTS
        .iter()
        .any(|p| py::equal(value, &Value::from(*p as u64)))
}

fn get<'m>(map: &'m Map<String, Value>, key: &str) -> &'m Value {
    map.get(key).unwrap_or(&Value::Null)
}

/// Whether these source ranges keep the whole internet out. One that cannot be read does not.
fn narrowed(ranges: &[Value]) -> bool {
    !ranges.is_empty()
        && ranges
            .iter()
            .all(|given| ip::prefix(py::strip(&py::string(given))).is_some() && !anywhere(given))
}

/// The numbers a Service port reaches, and what is written where no number can be told.
fn forwarded(
    entry: &Map<String, Value>,
    number: Port,
    workloads: &[&Workload],
) -> (Vec<Port>, Option<String>) {
    let unreadable = || {
        (
            Vec::new(),
            Some("written as a targetPort that is not a port".into()),
        )
    };
    let target = match get(entry, "targetPort") {
        Value::Null => return (vec![number], None),
        target => target,
    };
    if let Value::String(name) = target {
        if !name.is_empty() && name.bytes().all(|b| b.is_ascii_digit()) {
            return match name.parse() {
                Ok(number) => (vec![Port::whole(number)], None),
                Err(_) => unreadable(),
            };
        }
        let found: Vec<Port> = workloads
            .iter()
            .filter_map(|w| w.port_names.get(name))
            .copied()
            .collect();
        let unnamed = found
            .is_empty()
            .then(|| format!("'{name}', which no container here declares"));
        return (found, unnamed);
    }
    match super::port(Some(target)) {
        Ok(Some(number)) => (vec![number], None),
        _ => unreadable(),
    }
}

struct Open<'i> {
    inventory: &'i Inventory,
    faults: Vec<Fault<'i>>,
    unverified: Vec<String>,
}

impl<'i> Open<'i> {
    /// Each fault once.
    fn fault(&mut self, workload: Option<&'i Workload>, said: String) {
        let fault = (workload, said);
        if !self.faults.contains(&fault) {
            self.faults.push(fault);
        }
    }

    fn unsure(&mut self, said: String) {
        if !self.unverified.contains(&said) {
            self.unverified.push(said);
        }
    }

    fn judge<'e>(
        &mut self,
        service: &Service,
        why: &str,
        entries: impl IntoIterator<Item = &'e (Port, Map<String, Value>)>,
    ) {
        let workloads = selected(self.inventory, service);
        for (port, entry) in entries {
            let protocol = get(entry, "protocol");
            let protocol = match truthy(protocol) {
                true => py::string(protocol).to_uppercase(),
                false => "TCP".into(),
            };
            if !["TCP", "UDP"].contains(&protocol.as_str()) {
                continue;
            }
            let (mut numbers, unnamed) = forwarded(entry, *port, &workloads);
            if let Some(unnamed) = unnamed {
                self.unsure(format!(
                    "Service {}: the port it forwards to is {unnamed}",
                    service.name
                ));
            }
            numbers.sort_by_key(|p| p.number);
            numbers.dedup();
            if !numbers
                .iter()
                .chain([port])
                .any(|p| PORTS.contains(&p.number))
            {
                continue;
            }
            let mut to = String::new();
            if numbers.iter().any(|n| n != port) {
                let all: Vec<String> = numbers.iter().map(ToString::to_string).collect();
                to = format!(" (forwarded to {})", all.join(", "));
            }
            let said = format!("port {port}{to} is open: {why}");
            if workloads.is_empty() {
                self.fault(None, said);
            } else {
                for workload in &workloads {
                    self.fault(Some(workload), said.clone());
                }
            }
        }
    }
}

/// (what is open, what could not be judged).
pub fn open_ports(inventory: &Inventory) -> (Vec<Fault<'_>>, Vec<String>) {
    let mut open = Open {
        inventory,
        faults: Vec::new(),
        unverified: Vec::new(),
    };
    for route in &inventory.unread {
        open.unsure(format!(
            "{route} is not read, so a port it opens is not judged"
        ));
    }
    for service in &inventory.services {
        for (why, narrows) in &service.ways {
            if *narrows && narrowed(&service.source_ranges) {
                continue;
            }
            let why = format!("Service {} {why}", service.name);
            open.judge(service, &why, &service.ports);
        }
    }
    for raw in &inventory.raw_routes {
        let (route, name, number) = (&raw.route, &raw.name, &raw.port);
        // A route attached to Services only is a mesh's: traffic already inside the cluster.
        if !raw.parents.is_empty() && raw.parents.iter().all(|p| get(p, "kind") == "Service") {
            continue;
        }
        for parent in &raw.parents {
            let kind = get(parent, "kind");
            if !kind.is_null() && kind != "Gateway" {
                continue;
            }
            let there = Some(get(parent, "namespace"))
                .filter(|n| truthy(n))
                .or(raw.own.as_ref());
            let parent_name = get(parent, "name");
            let found: Vec<_> = inventory
                .gateways
                .iter()
                .filter(|g| {
                    py::equal(&Value::from(g.name.as_str()), parent_name)
                        && same_namespace(g.namespace.as_ref(), there)
                })
                .collect();
            let gateway = py::string(parent_name);
            if found.is_empty() {
                open.unsure(format!(
                    "{route}: Gateway {gateway} is not in these files, so the port it listens on was not judged"
                ));
            }
            for listener in found.iter().flat_map(|g| &g.listeners) {
                let names = |key: &str, of: &str| {
                    let wanted = get(parent, key);
                    wanted.is_null() || py::equal(wanted, get(listener, of))
                };
                if !names("sectionName", "name") || !names("port", "port") {
                    continue;
                }
                let protocol = py::string(get(listener, "protocol")).to_uppercase();
                if !["TCP", "UDP", "TLS"].contains(&protocol.as_str()) {
                    continue;
                }
                let port = get(listener, "port");
                if listed_port(port) {
                    let port = py::string(port);
                    open.fault(
                        None,
                        format!("listener port {port} is open: Gateway {gateway} carries {route}"),
                    );
                }
            }
        }
        if raw.kind != "Service" {
            open.unsure(format!(
                "{route} leads to a {}, which is not read",
                py::string(&raw.kind)
            ));
            continue;
        }
        let mut matched = false;
        for service in &inventory.services {
            if service.name != *name
                || !same_namespace(service.namespace.as_ref(), raw.namespace.as_ref())
            {
                continue;
            }
            let entries: Vec<_> = service
                .ports
                .iter()
                .filter(|(_, entry)| number.is_null() || py::equal(get(entry, "port"), number))
                .collect();
            matched |= !entries.is_empty();
            open.judge(
                service,
                &format!("{route} leads to Service {name}"),
                entries,
            );
        }
        if matched {
            continue;
        }
        if listed_port(number) {
            let number = py::string(number);
            open.fault(
                None,
                format!("port {number} is open: {route} leads to Service {name}"),
            );
        } else {
            open.unsure(format!(
                "{route} leads to Service {name}, whose port is not in these files"
            ));
        }
    }
    for workload in &inventory.workloads {
        if workload.host_network && workload.host_port_pairs.is_empty() {
            open.unsure(format!(
                "{} uses the host network and declares no port, so what it opens is not known",
                label(workload)
            ));
        }
        for (host, container) in &workload.host_port_pairs {
            if !PORTS.contains(&host.number) && !PORTS.contains(&container.number) {
                continue;
            }
            let mut to = String::new();
            if container != host {
                to = format!(" (forwarded to {container})");
            }
            let how = match workload.host_network {
                true => "it uses the host network".to_string(),
                false => format!("a container has hostPort {host}"),
            };
            open.fault(Some(workload), format!("port {host}{to} is open: {how}"));
        }
    }
    (open.faults, open.unverified)
}
