//! The Google Cloud half of `tools/netrules.py`: firewall rules by tag or service account (a VPC
//! Access connector's tags among them).

use super::network::{NETWORK, NOTHING, Pair, Reader, Written, blocks, iterated, short, single};
use super::{Allowed, Holders};
use crate::py::{self, truthy};
use crate::terraform::refs::{self, in_module};
use fancy_regex::Regex;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::sync::LazyLock;

const SUBNETWORK: &str = "google_compute_subnetwork";
const ACCOUNT: &str = "google_service_account";
const FIREWALL: &str = "google_compute_firewall";
const CLUSTER: &str = "google_container_cluster";
const POOL: &str = "google_container_node_pool";
const INSTANCES: [&str; 3] = [
    "google_compute_instance",
    "google_compute_instance_template",
    "google_compute_region_instance_template",
];
const GROUPS: [&str; 2] = [
    "google_compute_instance_group_manager",
    "google_compute_region_instance_group_manager",
];
const CONNECTOR: &str = "google_vpc_access_connector";
const ANNOTATION: &str = "run.googleapis.com/vpc-access-connector";
/// Where each service that can use a connector writes it: the blocks down to it, then the
/// argument.
const CONNECTED: [(&str, &[&str], &str); 6] = [
    (
        "google_cloud_run_v2_service",
        &["template", "vpc_access"],
        "connector",
    ),
    (
        "google_cloud_run_v2_job",
        &["template", "template", "vpc_access"],
        "connector",
    ),
    (
        "google_cloud_run_service",
        &["template", "metadata"],
        "annotations",
    ),
    ("google_cloudfunctions_function", &[], "vpc_connector"),
    (
        "google_cloudfunctions2_function",
        &["service_config"],
        "vpc_connector",
    ),
    (
        "google_app_engine_standard_app_version",
        &["vpc_access_connector"],
        "name",
    ),
];
/// The members the rules are read for, and the times one is listed, in one plan.
const MEMBERS: usize = 200_000;

static CONNECTOR_PATH: LazyLock<Regex> =
    LazyLock::new(|| refs::regex(r"^projects/([^/]+)/locations/([^/]+)/connectors/[^/]+\z"));

/// A network, or what stands for one that cannot be told: it matches the same expression written
/// again, and nothing else.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Net {
    Name(String),
    Subnetwork(String),
    Unknown(String),
    Said(String, Vec<String>),
    Connector(String),
}

/// An instance, or a set of them made alike.
#[derive(Clone)]
struct Member {
    tags: BTreeSet<String>,
    accounts: BTreeSet<String>,
    networks: BTreeSet<Net>,
    /// Whether its tags and accounts are all known.
    complete: bool,
}

/// A list of plain strings such as tags: (the set, whether it is all known).
fn strings((values, written): Pair, name: &str) -> Result<(BTreeSet<String>, bool), String> {
    let value = &values[name];
    if truthy(value) {
        let items = iterated(value)?;
        let mut known = BTreeSet::new();
        for item in items.iter().filter(|v| truthy(v)) {
            known.insert(py::string(single(item)?));
        }
        return Ok((known, items.iter().all(truthy)));
    }
    Ok((
        BTreeSet::new(),
        match written {
            Written::Unseen => values.get(name).is_some(),
            _ => written.references(name)?.is_empty(),
        },
    ))
}

struct Google<'r, 'a> {
    plan: &'r Reader<'a>,
    /// Node pools by their cluster, and how many name a cluster that cannot be told.
    pools: HashMap<String, Vec<&'a str>>,
    lost_pools: usize,
    listed: usize,
}

impl<'r, 'a> Google<'r, 'a> {
    fn new(plan: &'r Reader<'a>) -> Self {
        let mut pools: HashMap<String, Vec<&str>> = HashMap::new();
        let mut lost_pools = 0;
        for pool in plan.of_type(POOL) {
            match plan.argument(pool, plan.pair(pool), "cluster", &[CLUSTER]) {
                None => lost_pools += 1,
                Some(clusters) => {
                    for cluster in clusters {
                        pools.entry(cluster).or_default().push(pool);
                    }
                }
            }
        }
        Google {
            plan,
            pools,
            lost_pools,
            listed: 0,
        }
    }

    fn member(
        &self,
        address: &str,
        tags_in: &[Pair],
        account_in: &[(Pair, &str)],
        networks: BTreeSet<Net>,
    ) -> Result<Member, String> {
        let mut tags = BTreeSet::new();
        let mut complete = true;
        for pair in tags_in {
            let (got, known) = strings(*pair, "tags")?;
            tags.extend(got);
            complete = complete && known;
        }
        let mut accounts = BTreeSet::new();
        for (pair, name) in account_in {
            let got = self.plan.argument(address, *pair, name, &[ACCOUNT]);
            complete = complete && got.is_some();
            accounts.extend(got.unwrap_or_default());
        }
        Ok(Member {
            tags,
            accounts,
            networks,
            complete,
        })
    }

    /// The network's address or name.
    fn network(&self, address: &str, pair: Pair, depth: usize) -> Result<BTreeSet<Net>, String> {
        let depth = self.plan.deeper(depth)?;
        let got = self.plan.argument(address, pair, "network", &[NETWORK]);
        if let Some(got) = got.filter(|g| !g.is_empty()) {
            return Ok(got.into_iter().map(Net::Name).collect());
        }
        let subnets = self
            .plan
            .argument(address, pair, "subnetwork", &[SUBNETWORK]);
        let mut found = BTreeSet::new();
        for subnet in subnets.unwrap_or_default() {
            if self.plan.resources.contains_key(&subnet) {
                found.extend(self.network(&subnet, self.plan.pair(&subnet), depth)?);
            } else {
                found.insert(Net::Subnetwork(subnet));
            }
        }
        if !found.is_empty() {
            return Ok(found);
        }
        let written = pair.1;
        let said = if truthy(&written.said()["network"]) {
            "network"
        } else {
            "subnetwork"
        };
        let references = written.references(said)?;
        let one = if references.is_empty() || references.iter().any(|r| refs::by_instance(r)) {
            Net::Unknown(address.to_string())
        } else {
            Net::Said(in_module(address).to_string(), references)
        };
        Ok(BTreeSet::from([one]))
    }

    /// The members a resource of the plan stands for. None for one that cannot be told.
    fn resource(
        &mut self,
        address: &str,
        depth: usize,
        out: &mut Vec<Option<Member>>,
    ) -> Result<(), String> {
        let depth = self.plan.deeper(depth)?;
        let plan = self.plan;
        let Some(resource) = plan.resources.get(address) else {
            return Ok(());
        };
        self.listed += 1;
        if self.listed > MEMBERS {
            return Err("the plan's instances are too many to follow".into());
        }
        let kind = &*resource.kind;
        let pair = plan.pair(address);
        if INSTANCES.contains(&kind) {
            let mut networks = BTreeSet::new();
            for interface in blocks(pair, "network_interface")? {
                networks.extend(self.network(address, interface, 0)?);
            }
            if networks.is_empty() {
                networks.insert(Net::Unknown(address.to_string()));
            }
            let accounts: Vec<(Pair, &str)> = blocks(pair, "service_account")?
                .into_iter()
                .map(|p| (p, "email"))
                .collect();
            out.push(Some(self.member(address, &[pair], &accounts, networks)?));
        } else if kind == CLUSTER || kind == POOL {
            let nodes = blocks(pair, "node_config")?;
            let mut networks = BTreeSet::new();
            if kind == CLUSTER {
                networks = self.network(address, pair, 0)?;
            } else {
                let clusters = plan.argument(address, pair, "cluster", &[CLUSTER]);
                for cluster in clusters.unwrap_or_default() {
                    if plan.resources.contains_key(&cluster) {
                        networks.extend(self.network(&cluster, plan.pair(&cluster), 0)?);
                    }
                }
                if networks.is_empty() {
                    networks.insert(Net::Unknown(address.to_string()));
                }
            }
            if !nodes.is_empty() {
                let accounts: Vec<(Pair, &str)> =
                    nodes.iter().map(|p| (*p, "service_account")).collect();
                out.push(Some(self.member(address, &nodes, &accounts, networks)?));
            }
            if kind == CLUSTER {
                out.extend((0..self.lost_pools.min(1)).map(|_| None));
                for pool in self.pools.get(address).cloned().unwrap_or_default() {
                    self.resource(pool, depth, out)?;
                }
            }
        } else if GROUPS.contains(&kind) {
            for version in blocks(pair, "version")? {
                let templates = plan.argument(address, version, "instance_template", &INSTANCES);
                if templates
                    .as_ref()
                    .is_none_or(|t| t.iter().any(|t| !plan.resources.contains_key(t)))
                {
                    out.push(None);
                }
                for template in templates.unwrap_or_default() {
                    self.resource(&template, depth, out)?;
                }
            }
        }
        Ok(())
    }

    /// The connectors a part names, by address or as written. None when that cannot be told.
    fn used(&self, address: &str) -> Result<Option<BTreeSet<String>>, String> {
        let kind = self.plan.kind(address);
        let Some((_, path, name)) = CONNECTED.iter().find(|c| c.0 == kind) else {
            return Ok(Some(BTreeSet::new()));
        };
        let mut pairs = vec![self.plan.pair(address)];
        for block in *path {
            let mut inner = Vec::new();
            for pair in pairs {
                inner.extend(blocks(pair, block)?);
            }
            pairs = inner;
        }
        let mut found = BTreeSet::new();
        for (values, written) in pairs {
            let mut value = &NOTHING;
            let mut references = Vec::new();
            if *name == "annotations" {
                // A map with any unknown value is left out whole, so a map that is there is
                // complete.
                if let Some(annotations) = values.get(name) {
                    if truthy(annotations) {
                        crate::terraform::object(annotations, "annotations")?;
                    }
                    value = &annotations[ANNOTATION];
                } else {
                    references = written.references(name)?;
                    // A condition or a data source beside the connector leaves open whether
                    // there is one.
                    let other = |r: &String| {
                        !r.strip_prefix(CONNECTOR)
                            .is_some_and(|r| r.starts_with('.'))
                    };
                    if references.iter().any(other) {
                        return Ok(None);
                    }
                }
            } else {
                let present = values.get(name);
                value = present.unwrap_or(&NOTHING);
                if present.is_some() && (value.is_null() || value == "") {
                    continue;
                }
                if matches!(written, Written::Unseen) && present.is_none() {
                    return Ok(None);
                }
                references = written.references(name)?;
            }
            if !truthy(value) && references.is_empty() {
                continue;
            }
            if truthy(value) {
                let own = self.plan.ids.get(&py::hashed(single(value)?));
                found.insert(own.map_or_else(|| self.outside(value), |a| a.to_string()));
            } else {
                let got = self
                    .plan
                    .named(address, &NOTHING, &references, &[CONNECTOR]);
                let Some(got) = got else {
                    return Ok(None);
                };
                found.extend(got);
            }
        }
        Ok(Some(found))
    }

    /// A written connector: the plan's own of that name, else the value.
    fn outside(&self, value: &Value) -> String {
        let named = self.plan.shorts.get(&(CONNECTOR, short(value)));
        let mut hits: Vec<&str> = named.into_iter().flatten().copied().collect();
        let text = py::string(value);
        if let Ok(Some(path)) = CONNECTOR_PATH.captures(&text) {
            hits.retain(|h| {
                let values = self.plan.pair(h).0;
                [("project", 1), ("region", 2)].iter().all(|(key, i)| {
                    let mine = &values[*key];
                    mine.is_null() || path.get(*i).is_some_and(|p| mine == p.as_str())
                })
            });
        }
        match hits.as_slice() {
            [one] => one.to_string(),
            _ => text,
        }
    }

    /// The member using this connector makes a part: it has the connector's tags, on its network.
    fn connector(&self, connector: &str) -> Result<Member, String> {
        let mut member = Member {
            tags: BTreeSet::from(["vpc-connector".to_string()]),
            accounts: BTreeSet::new(),
            networks: BTreeSet::from([Net::Connector(connector.to_string())]),
            complete: false,
        };
        if !self.plan.resources.contains_key(connector) {
            return Ok(member);
        }
        let pair = self.plan.pair(connector);
        let (region, name) = (&pair.0["region"], &pair.0["name"]);
        member.complete = truthy(name) && truthy(region);
        if member.complete {
            member.tags.insert(format!(
                "vpc-connector-{}-{}",
                py::string(region),
                py::string(name)
            ));
        }
        let mut networks: BTreeSet<Net> = self
            .plan
            .argument(connector, pair, "network", &[NETWORK])
            .unwrap_or_default()
            .into_iter()
            .map(Net::Name)
            .collect();
        if networks.is_empty() {
            for subnet in blocks(pair, "subnet")? {
                let named = self.plan.argument(connector, subnet, "name", &[SUBNETWORK]);
                for subnet in named.unwrap_or_default() {
                    if self.plan.resources.contains_key(&subnet) {
                        networks.extend(self.network(&subnet, self.plan.pair(&subnet), 0)?);
                    }
                }
            }
        }
        if networks.is_empty() {
            networks.insert(Net::Unknown(connector.to_string()));
        }
        member.networks = networks;
        Ok(member)
    }

    /// (Tags, accounts, known) a rule names at its source or target end.
    fn side(
        &self,
        address: &str,
        pair: Pair,
        end: &str,
    ) -> Result<(BTreeSet<String>, BTreeSet<String>, bool), String> {
        let (tags, known) = strings(pair, &format!("{end}_tags"))?;
        let name = format!("{end}_service_accounts");
        let accounts = self.plan.argument(address, pair, &name, &[ACCOUNT]);
        let known = known && accounts.is_some();
        Ok((tags, accounts.unwrap_or_default(), known))
    }
}

/// Adds the paths, the rules not traced and the parts whose membership is not known. Gives the
/// parts that use a connector.
pub(super) fn allowed_in(
    plan: &Reader,
    holders: &Holders,
    allowed: &mut Allowed,
) -> Result<BTreeSet<String>, String> {
    let mut reader = Google::new(plan);
    let mut senders: HashMap<&str, Vec<Member>> = HashMap::new();
    let mut via = BTreeSet::new();
    for address in holders.keys() {
        let kind = plan.kind(address);
        if !CONNECTED.iter().any(|c| c.0 == kind) {
            continue;
        }
        match reader.used(address)? {
            None => {
                allowed.unclear.insert(address.clone());
            }
            Some(used) if !used.is_empty() => {
                let mut members = Vec::new();
                for connector in &used {
                    members.push(reader.connector(connector)?);
                }
                if !members.iter().all(|m| m.complete) {
                    allowed.unclear.insert(address.clone());
                }
                via.insert(address.clone());
                senders.insert(address, members);
            }
            Some(_) => {}
        }
    }
    let rules: Vec<&str> = plan
        .of_type(FIREWALL)
        .iter()
        .copied()
        .filter(|a| {
            let (values, written) = plan.pair(a);
            values["direction"] != "EGRESS"
                && values["disabled"] != true
                && (truthy(&values["allow"]) || truthy(&written.said()["allow"]))
        })
        .collect();
    if rules.is_empty() {
        return Ok(via);
    }
    let mut members: Vec<(&str, Vec<Member>)> = Vec::new();
    for address in holders.keys() {
        let mut found = Vec::new();
        reader.resource(address, 0, &mut found)?;
        if !found.iter().all(|m| m.as_ref().is_some_and(|m| m.complete)) {
            allowed.unclear.insert(address.clone());
        }
        members.push((address, found.into_iter().flatten().collect()));
    }
    let mut looked = 0usize;
    for address in rules {
        let pair = plan.pair(address);
        let source = reader.side(address, pair, "source")?;
        let target = reader.side(address, pair, "target")?;
        if source.2 && source.0.is_empty() && source.1.is_empty() {
            continue; // addresses, not parts
        }
        if !(source.2 && target.2) {
            allowed.untraced.insert(address.to_string());
            continue;
        }
        let network = reader.network(address, pair, 0)?;
        looked += members.len();
        if looked > 20 * MEMBERS {
            return Err("the plan's firewall rules are too many to compare".into());
        }
        // The parts with a member on this end. A target that names nothing is the whole
        // network. A part behind a connector only sends.
        let mut joined = |side: &(BTreeSet<String>, BTreeSet<String>, bool), sending: bool| {
            let (tags, accounts, _) = side;
            let anyone = tags.is_empty() && accounts.is_empty();
            let mut found = Vec::new();
            for (part, mine) in &members {
                let behind = sending.then(|| senders.get(part)).flatten();
                let matching: Vec<&Member> = mine
                    .iter()
                    .chain(behind.into_iter().flatten())
                    .filter(|m| {
                        anyone || !m.tags.is_disjoint(tags) || !m.accounts.is_disjoint(accounts)
                    })
                    .collect();
                if matching.iter().any(|m| !m.networks.is_disjoint(&network)) {
                    found.push(*part);
                } else if matching.iter().any(|m| {
                    m.networks
                        .iter()
                        .chain(&network)
                        .any(|n| !matches!(n, Net::Name(_)))
                }) {
                    allowed.untraced.insert(address.to_string());
                }
            }
            found
        };
        let from = joined(&source, true);
        if from.is_empty() {
            continue;
        }
        let to = joined(&target, false);
        for a in &from {
            for b in &to {
                if a != b {
                    allowed.add(a, b, address)?;
                }
            }
        }
    }
    Ok(via)
}
