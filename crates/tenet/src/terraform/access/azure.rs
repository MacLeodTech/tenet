//! The Azure half of `tools/netrules.py`: security rules by application security group, and app
//! access restrictions by subnet.

use super::network::{Found, Pair, Reader, Written, blocks, iterated, single};
use super::{Allowed, Holders};
use crate::py::{self, truthy};
use crate::terraform::refs::{self, every_reference};
use crate::terraform::{self};
use fancy_regex::Regex;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::sync::LazyLock;

const ASG: &str = "azurerm_application_security_group";
const NIC: &str = "azurerm_network_interface";
const ASSOCIATION: &str = "azurerm_network_interface_application_security_group_association";
const NSG: &str = "azurerm_network_security_group";
const NSR: &str = "azurerm_network_security_rule";
const AKS: &str = "azurerm_kubernetes_cluster";
const AKS_POOL: &str = "azurerm_kubernetes_cluster_node_pool";
const ENDS: [&str; 2] = ["source", "destination"];
const AZURE_SUBNET: &str = "azurerm_subnet";
const SWIFT: &str = "azurerm_app_service_virtual_network_swift_connection";
const CONTAINER_APP: &str = "azurerm_container_app";
const ENVIRONMENT: &str = "azurerm_container_app_environment";
const INDIRECT: [&str; 5] = ["each.", "count.", "var.", "local.", "module."];
/// Interfaces and pools read in one plan.
const STEPS: usize = 1_000_000;

static APPS: LazyLock<Regex> = LazyLock::new(|| {
    refs::regex(r"^azurerm_((linux|windows)_(web|function)_app|function_app_flex_consumption)$")
});

fn indirect(reference: &str) -> bool {
    INDIRECT.iter().any(|p| reference.starts_with(p))
}

/// (The owner, its values and expressions) of each thing that configures a network interface or
/// a node pool; none for one that cannot be told.
type Configured<'a> = Vec<Option<(&'a str, Pair<'a>)>>;

/// What each part's network interfaces say about it.
struct Azure<'r, 'a> {
    plan: &'r Reader<'a>,
    /// For each association: the interfaces and the groups it names.
    joins: Vec<(Found, Found)>,
    /// Associations by the interface they name, and those whose interface cannot be told.
    by_nic: HashMap<String, Vec<usize>>,
    lost_joins: Vec<usize>,
    /// Node pools by their cluster, and whether any names one that cannot be told.
    pools: HashMap<String, Vec<&'a str>>,
    lost_pools: bool,
    steps: usize,
}

impl<'r, 'a> Azure<'r, 'a> {
    fn new(plan: &'r Reader<'a>) -> Self {
        let mut azure = Azure {
            plan,
            joins: Vec::new(),
            by_nic: HashMap::new(),
            lost_joins: Vec::new(),
            pools: HashMap::new(),
            lost_pools: false,
            steps: 0,
        };
        for join in plan.of_type(ASSOCIATION) {
            let pair = plan.pair(join);
            let nic = plan.argument(join, pair, "network_interface_id", &[NIC]);
            let group = plan.argument(join, pair, "application_security_group_id", &[ASG]);
            let i = azure.joins.len();
            match &nic {
                None => azure.lost_joins.push(i),
                Some(nics) => {
                    for nic in nics {
                        azure.by_nic.entry(nic.clone()).or_default().push(i);
                    }
                }
            }
            azure.joins.push((nic, group));
        }
        for pool in plan.of_type(AKS_POOL) {
            let pair = plan.pair(pool);
            match plan.argument(pool, pair, "kubernetes_cluster_id", &[AKS]) {
                None => azure.lost_pools = true,
                Some(clusters) => {
                    for cluster in clusters {
                        azure.pools.entry(cluster).or_default().push(pool);
                    }
                }
            }
        }
        azure
    }

    fn step(&mut self) -> Result<(), String> {
        self.steps += 1;
        if self.steps > STEPS {
            return Err("the plan's interfaces are too many to follow".into());
        }
        Ok(())
    }

    /// Each thing that configures an interface of this resource: a network interface, or a scale
    /// set's own interface block.
    fn interfaces(
        &mut self,
        address: &str,
        depth: usize,
        out: &mut Configured<'a>,
    ) -> Result<(), String> {
        let depth = self.plan.deeper(depth)?;
        self.step()?;
        let plan = self.plan;
        let Some((address, resource)) = plan.resources.get_key_value(address) else {
            return Ok(());
        };
        let address: &'a str = address;
        let kind = &*resource.kind;
        let pair = plan.pair(address);
        if kind == NIC {
            out.push(Some((address, pair)));
        } else if kind.ends_with("virtual_machine_scale_set") {
            for interface in blocks(pair, "network_interface")? {
                out.push(Some((address, interface)));
            }
        } else if kind.ends_with("virtual_machine") {
            let named = plan.argument(address, pair, "network_interface_ids", &[NIC]);
            if named.is_none() {
                out.push(None);
            }
            for nic in named.unwrap_or_default() {
                self.interfaces(&nic, depth, out)?;
            }
        }
        Ok(())
    }

    /// Each node pool of a cluster or pool; none for a pool that may be one.
    fn node_pools(&mut self, address: &str) -> Result<Configured<'a>, String> {
        self.step()?;
        let plan = self.plan;
        let mut out = Vec::new();
        let Some((address, resource)) = plan.resources.get_key_value(address) else {
            return Ok(out);
        };
        let address: &'a str = address;
        if resource.kind == AKS_POOL {
            out.push(Some((address, plan.pair(address))));
        } else if resource.kind == AKS {
            for pool in blocks(plan.pair(address), "default_node_pool")? {
                out.push(Some((address, pool)));
            }
            if self.lost_pools {
                out.push(None);
            }
            for pool in self.pools.get(address).into_iter().flatten() {
                out.push(Some((pool, plan.pair(pool))));
            }
        }
        Ok(out)
    }

    /// (The application security groups the resource is in, whether all of them could be told).
    fn groups(&mut self, address: &str) -> Result<(BTreeSet<String>, bool), String> {
        let mut found = BTreeSet::new();
        let mut complete = true;
        let plan = self.plan;
        let mut add = |got: Found| {
            complete = complete && got.is_some();
            found.extend(got.unwrap_or_default());
        };
        let mut interfaces = Vec::new();
        self.interfaces(address, 0, &mut interfaces)?;
        for interface in interfaces {
            let Some((owner, pair)) = interface else {
                add(None);
                continue;
            };
            for configuration in blocks(pair, "ip_configuration")? {
                add(plan.argument(
                    owner,
                    configuration,
                    "application_security_group_ids",
                    &[ASG],
                ));
            }
            if owner != address || plan.kind(owner) == NIC {
                let mine = self.by_nic.get(owner).into_iter().flatten();
                for &i in mine.chain(&self.lost_joins) {
                    let (nic, group) = &self.joins[i];
                    add(group.clone().filter(|_| nic.is_some()));
                    self.steps += 1;
                }
                self.step()?;
            }
        }
        for pool in self.node_pools(address)? {
            let Some((owner, pair)) = pool else {
                add(None);
                continue;
            };
            for profile in blocks(pair, "node_network_profile")? {
                add(plan.argument(owner, profile, "application_security_group_ids", &[ASG]));
            }
        }
        Ok((found, complete))
    }

    /// (The subnets the resource sends its traffic from, whether all of them could be told).
    fn sends_from(&mut self, address: &str) -> Result<(BTreeSet<String>, bool), String> {
        let plan = self.plan;
        let Some(resource) = plan.resources.get(address) else {
            return Ok((BTreeSet::new(), true));
        };
        let kind = &*resource.kind;
        let pair = plan.pair(address);
        let mut found: Vec<Found> = Vec::new();
        if refs::found(&APPS, kind) {
            let own = plan.argument(address, pair, "virtual_network_subnet_id", &[AZURE_SUBNET]);
            let unset = own.as_ref().is_some_and(BTreeSet::is_empty);
            found.push(own);
            for join in plan.of_type(SWIFT) {
                self.step()?;
                let joined = plan.pair(join);
                match plan.argument(join, joined, "app_service_id", &[kind]) {
                    // May be this app.
                    None if unset => found.push(None),
                    Some(apps) if apps.contains(address) => {
                        found.push(plan.argument(join, joined, "subnet_id", &[AZURE_SUBNET]));
                    }
                    _ => {}
                }
            }
        } else if kind == CONTAINER_APP {
            let name = "container_app_environment_id";
            let named = plan.argument(address, pair, name, &[ENVIRONMENT]);
            if named.is_none() {
                found.push(None);
            }
            for environment in named.unwrap_or_default() {
                if plan.resources.contains_key(&environment) {
                    let (values, written) = plan.pair(&environment);
                    let written = match written {
                        Written::Absent => Written::Said(&Value::Null),
                        written => written,
                    };
                    found.push(plan.argument(
                        &environment,
                        (values, written),
                        "infrastructure_subnet_id",
                        &[AZURE_SUBNET],
                    ));
                }
            }
        } else if kind == AKS || kind == AKS_POOL {
            for pool in self.node_pools(address)? {
                let Some((owner, pair)) = pool else {
                    found.push(None);
                    continue;
                };
                for name in ["vnet_subnet_id", "pod_subnet_id"] {
                    found.push(plan.argument(owner, pair, name, &[AZURE_SUBNET]));
                }
            }
        } else {
            let mut interfaces = Vec::new();
            self.interfaces(address, 0, &mut interfaces)?;
            for interface in interfaces {
                let Some((owner, pair)) = interface else {
                    found.push(None);
                    continue;
                };
                for configuration in blocks(pair, "ip_configuration")? {
                    found.push(plan.argument(owner, configuration, "subnet_id", &[AZURE_SUBNET]));
                }
            }
        }
        let complete = found.iter().all(Option::is_some);
        Ok((found.into_iter().flatten().flatten().collect(), complete))
    }
}

fn inbound(rule: &Value) -> bool {
    py::string(&rule["direction"]).to_lowercase() == "inbound"
        && py::string(&rule["access"]).to_lowercase() == "allow"
}

type Rule = (String, BTreeSet<String>, BTreeSet<String>);

/// ((Rule address, source groups, destination groups), rules not traced).
fn rules(plan: &Reader) -> Result<(Vec<Rule>, Vec<String>), String> {
    let mut rules = Vec::new();
    let mut untraced = Vec::new();
    for address in plan.of_type(NSR) {
        let pair = plan.pair(address);
        if !inbound(pair.0) {
            continue;
        }
        let [source, target] = ENDS.map(|end| {
            let name = format!("{end}_application_security_group_ids");
            plan.argument(address, pair, &name, &[ASG])
        });
        match (source, target) {
            // Addresses, not groups.
            (Some(a), Some(b)) if a.is_empty() && b.is_empty() => {}
            (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() => {
                rules.push((address.to_string(), a, b));
            }
            _ => untraced.push(address.to_string()),
        }
    }
    for address in plan.of_type(NSG) {
        let (values, written) = plan.pair(address);
        let mut known = BTreeSet::new();
        let mut one_ended = false;
        for rule in terraform::items(&values["security_rule"], "\"security_rule\"")? {
            terraform::object(rule, "a security rule")?;
            let mut ends = Vec::new();
            for end in ENDS {
                let name = format!("{end}_application_security_group_ids");
                let mut found = BTreeSet::new();
                for v in iterated(&rule[name.as_str()])? {
                    if v.is_array() || v.is_object() {
                        return Err("a security group's id is a list or a map".into());
                    }
                    let own = plan.ids.get(&py::hashed(single(&v)?));
                    found.insert(own.map_or_else(|| py::string(&v), |a| a.to_string()));
                }
                ends.push(found);
            }
            known.extend(ends.iter().flatten().cloned());
            if !inbound(rule) {
                continue;
            }
            // An end with no address and no group is one the plan does not know yet.
            let blank = ENDS.iter().zip(&ends).any(|(end, ids)| {
                ids.is_empty()
                    && !truthy(&rule[format!("{end}_address_prefix").as_str()])
                    && !truthy(&rule[format!("{end}_address_prefixes").as_str()])
            });
            one_ended |= blank;
            match ends.as_slice() {
                [a, b] if a.is_empty() && b.is_empty() => {}
                [a, b] if !a.is_empty() && !b.is_empty() => {
                    rules.push((address.to_string(), a.clone(), b.clone()));
                }
                _ => one_ended = true,
            }
        }
        // Until the ids are known the plan merges the references of every inline rule into one
        // list.
        let said = every_reference(&written.said()["security_rule"]);
        let groups: Vec<String> = said
            .iter()
            .filter(|r| r.strip_prefix(ASG).is_some_and(|r| r.starts_with('.')))
            .cloned()
            .collect();
        let hidden = !groups.is_empty()
            && !plan
                .named(address, &Value::Array(Vec::new()), &groups, &[ASG])
                .is_some_and(|named| named.is_subset(&known));
        let unread = !truthy(&values["security_rule"]) && said.iter().any(|r| indirect(r));
        if one_ended || hidden || unread {
            untraced.push(address.to_string());
        }
    }
    Ok((rules, untraced))
}

pub(super) fn allowed_in(
    plan: &Reader,
    holders: &Holders,
    allowed: &mut Allowed,
) -> Result<(), String> {
    let (rules, untraced) = rules(plan)?;
    if rules.is_empty() && untraced.is_empty() {
        return Ok(());
    }
    allowed.untraced.extend(untraced);
    let mut reader = Azure::new(plan);
    let mut members: HashMap<String, Vec<&str>> = HashMap::new();
    for address in holders.keys() {
        let (mine, complete) = reader.groups(address)?;
        for group in mine {
            members.entry(group).or_default().push(address);
        }
        if !complete {
            allowed.unclear.insert(address.clone());
        }
    }
    let of = |group: &String| members.get(group).map_or(&[][..], Vec::as_slice);
    for (rule, source, target) in &rules {
        for s in source {
            for t in target {
                for a in of(s) {
                    for b in of(t) {
                        if a != b {
                            allowed.add(a, b, rule)?;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// (The subnets an app's access restrictions let in, whether all of them could be told).
fn restrictions(plan: &Reader, address: &str) -> Result<(BTreeSet<String>, bool), String> {
    let mut allowed = BTreeSet::new();
    let mut complete = true;
    for (mine, said) in blocks(plan.pair(address), "site_config")? {
        for (rule, expressions) in blocks((mine, said), "ip_restriction")? {
            if matches!(expressions, Written::Absent) {
                return Err("an access restriction of the plan is written as null".into());
            }
            let action = &rule["action"];
            let written = expressions.said().get("action");
            if written.is_some_and(|w| truthy(w) && !w.is_object()) {
                return Err("an access restriction's action is not written as an argument".into());
            }
            let said_action = &expressions.said()["action"]["constant_value"];
            let action = match [action, said_action].into_iter().find(|a| truthy(a)) {
                None => "Allow",
                Some(said) => terraform::text(said, "an access restriction's action")?,
            };
            if action.to_lowercase() != "allow" {
                continue;
            }
            let name = "virtual_network_subnet_id";
            let got = plan.argument(address, (rule, expressions), name, &[AZURE_SUBNET]);
            let read = matches!(expressions, Written::Unseen) || truthy(expressions.said());
            // A rule that writes nothing to read and names no address is unread.
            if got.as_ref().is_none_or(|got| {
                got.is_empty()
                    && !read
                    && !truthy(&rule["ip_address"])
                    && !truthy(&rule["service_tag"])
            }) {
                complete = false;
            }
            allowed.extend(got.unwrap_or_default());
        }
        let whole = &said.said()["ip_restriction"];
        if whole.is_object()
            && !truthy(&mine["ip_restriction"])
            && whole["references"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|r| r.as_str().is_some_and(indirect))
        {
            complete = false;
        }
    }
    Ok((allowed, complete))
}

pub(super) fn app_restrictions(
    plan: &Reader,
    holders: &Holders,
    allowed: &mut Allowed,
) -> Result<(), String> {
    let mut rules = Vec::new();
    for address in holders.keys() {
        if !refs::found(&APPS, plan.kind(address)) {
            continue;
        }
        let (let_in, complete) = restrictions(plan, address)?;
        if !let_in.is_empty() {
            rules.push((address, let_in));
        }
        if !complete {
            allowed.untraced.insert(address.clone());
        }
    }
    if rules.is_empty() {
        return Ok(());
    }
    let mut reader = Azure::new(plan);
    // The parts that send from each subnet.
    let mut senders: HashMap<String, Vec<&str>> = HashMap::new();
    for address in holders.keys() {
        let (mine, complete) = reader.sends_from(address)?;
        for subnet in mine {
            senders.entry(subnet).or_default().push(address);
        }
        if !complete {
            allowed.unclear.insert(address.clone());
        }
    }
    for (app, let_in) in rules {
        let from: BTreeSet<&str> = let_in
            .iter()
            .filter_map(|s| senders.get(s))
            .flatten()
            .copied()
            .collect();
        for a in from {
            if a != app {
                allowed.add(a, app, app)?;
            }
        }
    }
    Ok(())
}
