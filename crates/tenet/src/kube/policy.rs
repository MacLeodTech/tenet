//! `tools/kubepolicy.py`: which workloads Kubernetes NetworkPolicies let reach which.
//!
//! Only access a rule names counts: a rule that picks particular pods or namespaces. With no
//! policy, or a rule open to any pod, everything is reachable. Ports are not compared between
//! parts. Matching is in three values: `Some(true)`, `Some(false)`, and `None` where the files
//! do not say (a namespace's labels, an address range).

use super::{Workload, listing, mapping, maps, same_namespace};
use crate::py::ip::{self, Network};
use crate::py::{self, truthy};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

const NAME_LABEL: &str = "kubernetes.io/metadata.name";

#[derive(Debug)]
pub struct Policy {
    pub name: String,
    pub namespace: Option<Value>,
    selector: Value,
    types: Vec<Value>,
    ingress: Vec<Value>,
    egress: Vec<Value>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Direction {
    Ingress,
    Egress,
}

impl Direction {
    fn name(self) -> &'static str {
        match self {
            Direction::Ingress => "Ingress",
            Direction::Egress => "Egress",
        }
    }

    /// The key of a rule that holds who is at the other end.
    fn peers(self) -> &'static str {
        match self {
            Direction::Ingress => "from",
            Direction::Egress => "to",
        }
    }
}

impl Policy {
    pub fn read(one: &Value) -> Policy {
        let (spec, meta) = (&one["spec"], &one["metadata"]);
        let mut types = listing(&spec["policyTypes"]).to_vec();
        if types.is_empty() {
            types.push("Ingress".into());
            if !listing(&spec["egress"]).is_empty() {
                types.push("Egress".into());
            }
        }
        Policy {
            name: py::string(&meta["name"]),
            namespace: Some(&meta["namespace"])
                .filter(|n| truthy(n))
                .map(|n| Value::from(py::string(n))),
            selector: spec["podSelector"].clone(),
            types,
            ingress: listing(&spec["ingress"]).to_vec(),
            egress: listing(&spec["egress"]).to_vec(),
        }
    }

    fn rules(&self, direction: Direction) -> &[Value] {
        match direction {
            Direction::Ingress => &self.ingress,
            Direction::Egress => &self.egress,
        }
    }
}

/// The policies on each workload, worked out once.
pub type Seen<'p> = HashMap<(*const Workload, Direction), Vec<&'p Policy>>;

/// Whether a label selector picks out some and not all.
fn restricts(selector: &Value) -> bool {
    truthy(&selector["matchLabels"]) || truthy(&selector["matchExpressions"])
}

fn selects(selector: &Value, labels: &Map<String, Value>) -> bool {
    let label = |key: &str| labels.get(key).unwrap_or(&Value::Null);
    if !mapping(&selector["matchLabels"])
        .iter()
        .all(|(key, value)| py::equal(label(key), value))
    {
        return false;
    }
    maps(&selector["matchExpressions"]).all(|one| {
        let get = |key: &str| one.get(key).unwrap_or(&Value::Null);
        let held = get("key").as_str().and_then(|key| labels.get(key));
        let among = held.is_some_and(|h| listing(get("values")).iter().any(|v| py::equal(h, v)));
        match get("operator").as_str() {
            Some("In") => among,
            Some("NotIn") => !among,
            Some("Exists") => held.is_some(),
            Some("DoesNotExist") => held.is_none(),
            _ => true,
        }
    })
}

/// Whether a namespaceSelector picks this namespace.
fn in_namespaces(
    selector: &Value,
    namespace: Option<&Value>,
    namespaces: &Map<String, Value>,
) -> Option<bool> {
    if !restricts(selector) {
        return Some(true);
    }
    let namespace = py::string(namespace?);
    let known = namespaces.get(&namespace);
    let mut labels = known.map(mapping).unwrap_or_default();
    labels.insert(NAME_LABEL.into(), namespace.into());
    if known.is_none() {
        let asked_other = mapping(&selector["matchLabels"])
            .keys()
            .any(|k| k != NAME_LABEL)
            || listing(&selector["matchExpressions"])
                .iter()
                .any(|x| x["key"] != NAME_LABEL);
        if asked_other {
            return None;
        }
    }
    Some(selects(selector, &labels))
}

/// Whether a `from` or `to` entry of a policy in namespace `home` picks the workload.
fn peer_matches(
    peer: &Map<String, Value>,
    other: &Workload,
    home: Option<&Value>,
    namespaces: &Map<String, Value>,
) -> Option<bool> {
    if peer.contains_key("ipBlock") {
        return None;
    }
    let there = match peer.get("namespaceSelector").filter(|s| !s.is_null()) {
        None => Some(same_namespace(other.namespace.as_ref(), home)),
        Some(spaces) => in_namespaces(spaces, other.namespace.as_ref(), namespaces),
    };
    let pods = peer.get("podSelector").unwrap_or(&Value::Null);
    if there == Some(false) || !selects(pods, &other.labels) {
        return Some(false);
    }
    there
}

/// Whether an ipBlock's range is every address, however it is written.
pub fn everywhere(cidr: &Value) -> bool {
    py::string(cidr).ends_with("/0")
}

/// Whether a peer of a rule picks out some pods or namespaces.
fn picks(peer: &Map<String, Value>) -> bool {
    ["podSelector", "namespaceSelector"]
        .iter()
        .any(|key| peer.get(*key).is_some_and(restricts))
}

fn open_peer(peer: &Map<String, Value>) -> bool {
    match peer.get("ipBlock") {
        Some(block) => everywhere(&block["cidr"]),
        None => !picks(peer),
    }
}

fn from(rule: &Map<String, Value>) -> &[Value] {
    rule.get("from").map_or(&[], listing)
}

fn open_to_any(rule: &Map<String, Value>) -> bool {
    from(rule).is_empty() || from(rule).iter().any(|p| open_peer(&mapping(p)))
}

/// The policies of this direction on a workload. None apply on the node's network: what a plugin
/// does there is undefined.
pub fn policies_on<'p>(
    workload: &Workload,
    policies: &'p [Policy],
    direction: Direction,
    seen: &mut Seen<'p>,
) -> Vec<&'p Policy> {
    let on = |p: &&Policy| {
        p.types.iter().any(|t| t == direction.name())
            && same_namespace(p.namespace.as_ref(), workload.namespace.as_ref())
            && selects(&p.selector, &workload.labels)
    };
    seen.entry((workload as *const Workload, direction))
        .or_insert_with(|| match workload.host_network {
            true => Vec::new(),
            false => policies.iter().filter(on).collect(),
        })
        .clone()
}

/// What `workload`'s policies say of traffic with `other`: (allowed, the policies naming it, a
/// naming rule whose match cannot be told).
fn side<'p>(
    workload: &Workload,
    other: &Workload,
    policies: &'p [Policy],
    direction: Direction,
    namespaces: &Map<String, Value>,
    seen: &mut Seen<'p>,
) -> (Option<bool>, Vec<String>, bool) {
    let mine = policies_on(workload, policies, direction, seen);
    if mine.is_empty() {
        return (Some(true), Vec::new(), false);
    }
    // A policy that applies only if an unwritten namespace is this one cannot be said to block
    // anything.
    let certain = mine.iter().any(
        |p| match (p.namespace.as_ref(), workload.namespace.as_ref()) {
            (Some(one), Some(other)) => py::equal(one, other),
            (one, other) => one.is_none() && other.is_none(),
        },
    );
    let mut allowed = certain.then_some(false);
    let (mut named, mut unsure) = (Vec::new(), false);
    for policy in mine {
        for rule in policy.rules(direction).iter().map(mapping) {
            let peers = rule.get(direction.peers()).map_or(&[][..], listing);
            if peers.is_empty() {
                allowed = Some(true);
            }
            for peer in peers.iter().map(mapping) {
                let home = policy.namespace.as_ref().or(workload.namespace.as_ref());
                let matched = peer_matches(&peer, other, home, namespaces);
                if matched == Some(true) {
                    allowed = Some(true);
                } else if matched.is_none() && allowed == Some(false) {
                    allowed = None;
                }
                if picks(&peer) {
                    if matched == Some(true) {
                        named.push(policy.name.clone());
                    } else if matched.is_none() && !peer.contains_key("ipBlock") {
                        unsure = true;
                    }
                }
            }
        }
    }
    (allowed, named, unsure)
}

/// Whether any pod, or any pod beside it, may reach the workload.
pub fn unlimited<'p>(workload: &Workload, policies: &'p [Policy], seen: &mut Seen<'p>) -> bool {
    let mine = policies_on(workload, policies, Direction::Ingress, seen);
    mine.is_empty()
        || mine
            .iter()
            .any(|p| p.ingress.iter().any(|rule| open_to_any(&mapping(rule))))
}

/// (policy name, rule) of everything that lets traffic in to a workload.
pub type Rules<'p> = Vec<(&'p str, Map<String, Value>)>;

pub fn ingress_rules<'p>(
    workload: &Workload,
    policies: &'p [Policy],
    seen: &mut Seen<'p>,
) -> Rules<'p> {
    policies_on(workload, policies, Direction::Ingress, seen)
        .into_iter()
        .flat_map(|p| p.ingress.iter().map(|r| (p.name.as_str(), mapping(r))))
        .collect()
}

pub fn names_a_source(rule: &Map<String, Value>) -> bool {
    from(rule)
        .iter()
        .map(mapping)
        .any(|peer| match peer.get("ipBlock") {
            Some(block) => !everywhere(&block["cidr"]),
            None => picks(&peer),
        })
}

/// (protocol, port) a rule is limited to; `None` where it is not limited, or to a range.
fn ports_of(rule: &Map<String, Value>) -> Option<HashSet<(String, String)>> {
    let ports: Vec<_> = rule
        .get("ports")
        .map_or(&[][..], listing)
        .iter()
        .map(mapping)
        .collect();
    let unlimited = |p: &Map<String, Value>| {
        p.get("port").is_none_or(Value::is_null) || p.contains_key("endPort")
    };
    if ports.is_empty() || ports.iter().any(unlimited) {
        return None;
    }
    Some(
        ports
            .iter()
            .map(|p| {
                let protocol = p.get("protocol").filter(|v| truthy(v));
                let protocol = protocol.map_or("TCP".into(), py::string);
                (protocol, py::string(&p["port"]))
            })
            .collect(),
    )
}

/// A name may stand for any number, so only numbers can be told apart.
fn numbered(ports: &Option<HashSet<(String, String)>>) -> bool {
    ports.as_ref().is_some_and(|ports| {
        ports
            .iter()
            .all(|(_, port)| !port.is_empty() && port.chars().all(char::is_numeric))
    })
}

fn once(names: Vec<&str>) -> Vec<&str> {
    let mut seen = HashSet::new();
    names.into_iter().filter(|n| seen.insert(*n)).collect()
}

/// (the policies that let anyone in, those whose open rule is only for ports no naming rule
/// lists).
pub fn open_beside<'p>(rules: &Rules<'p>) -> (Vec<&'p str>, Vec<&'p str>) {
    let naming: Vec<_> = rules
        .iter()
        .filter(|(_, rule)| names_a_source(rule))
        .map(|(_, rule)| ports_of(rule))
        .collect();
    let (mut opened, mut aside) = (Vec::new(), Vec::new());
    for (name, rule) in rules {
        if !open_to_any(rule) {
            continue;
        }
        let ports = ports_of(rule);
        let apart = numbered(&ports)
            && !naming.is_empty()
            && naming.iter().all(|named| {
                numbered(named) && matches!((named, &ports), (Some(n), Some(p)) if n.is_disjoint(p))
            });
        match apart {
            true => aside.push(*name),
            false => opened.push(*name),
        }
    }
    (once(opened), once(aside))
}

/// Whether every open rule lets in no more than the pods beside the workload.
pub fn only_its_namespace(rules: &Rules) -> bool {
    rules
        .iter()
        .filter(|(_, rule)| open_to_any(rule))
        .all(|(_, rule)| {
            let peers: Vec<_> = from(rule).iter().map(mapping).collect();
            !peers.is_empty()
                && peers
                    .iter()
                    .filter(|p| open_peer(p))
                    .all(|p| !p.contains_key("ipBlock") && !p.contains_key("namespaceSelector"))
        })
}

/// A design's allowed-sources as networks, or `None` where it is not a list of them.
pub fn networks(given: &Value) -> Option<Vec<Network>> {
    let given = match given {
        Value::Array(items) => items.as_slice(),
        one @ Value::String(_) => std::slice::from_ref(one),
        _ => return None,
    };
    given.iter().map(|x| Network::parse(x.as_str()?)).collect()
}

/// A network as the networks left when another is taken out of it.
pub fn without(network: Network, excepted: Network) -> Vec<Network> {
    if !network.overlaps(&excepted) {
        return vec![network];
    }
    if network.subnet_of(&excepted) {
        return Vec::new();
    }
    network.exclude(&excepted)
}

/// An ipBlock peer: (policy name, cidr as written, the networks it admits, or `None`).
pub type Range<'p> = (&'p str, String, Option<Vec<Network>>);

pub fn ranges<'p>(rules: &Rules<'p>) -> Vec<Range<'p>> {
    let mut found = Vec::new();
    for (name, rule) in rules {
        for peer in from(rule).iter().map(mapping) {
            let Some(block) = peer.get("ipBlock") else {
                continue;
            };
            let cidr = py::string(&block["cidr"]);
            let mut left = Network::parse(&cidr).map(|n| vec![n]);
            for but in listing(&block["except"]) {
                let but = Network::parse(&py::string(but));
                left = left.zip(but).map(|(left, but)| {
                    left.into_iter().flat_map(|one| without(one, but)).collect()
                });
            }
            found.push((*name, cidr, left));
        }
    }
    found
}

/// Whether anything admitted is not covered by what is allowed.
pub fn outside(admitted: Option<&[Network]>, allowed: &[Network]) -> bool {
    let Some(admitted) = admitted else {
        return true;
    };
    // Two halves listed one by one cover the whole.
    let listed = ip::collapse(allowed.to_vec());
    admitted
        .iter()
        .any(|one| !listed.iter().any(|a| one.subnet_of(a)))
}

/// (the policies by which the source is named as reaching the destination, whether that cannot
/// be told).
pub fn reaches<'p>(
    source: &Workload,
    destination: &Workload,
    policies: &'p [Policy],
    namespaces: &Map<String, Value>,
    seen: &mut Seen<'p>,
) -> (Vec<String>, bool) {
    let (arriving, by_ingress, unsure_in) = side(
        destination,
        source,
        policies,
        Direction::Ingress,
        namespaces,
        seen,
    );
    let (leaving, by_egress, unsure_out) = side(
        source,
        destination,
        policies,
        Direction::Egress,
        namespaces,
        seen,
    );
    if arriving == Some(false) || leaving == Some(false) {
        return (Vec::new(), false);
    }
    let mut named = HashSet::new();
    let by: Vec<String> = by_ingress
        .into_iter()
        .chain(by_egress)
        .filter(|n| named.insert(n.clone()))
        .collect();
    // One side that cannot be told leaves it unknown whether a named rule amounts to access.
    if arriving.is_none() || leaving.is_none() {
        return (Vec::new(), !by.is_empty() || unsure_in || unsure_out);
    }
    (by, unsure_in || unsure_out)
}
