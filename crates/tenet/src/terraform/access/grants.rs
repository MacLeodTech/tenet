//! Identity grants: which grant a part's identity holds, through the resources that lend it one,
//! and what that grant names (`access.py`, `grants_given` and `platform_only`).

use super::Holders;
use crate::py;
use crate::terraform::refs::{
    self, Block, Configuration, GRANTS, IDENTITIES, INDEX, agrees, block_named, fits, in_module,
    picked, steps, unindexed,
};
use crate::terraform::{Plan, Resources};
use fancy_regex::Regex;
use indexmap::{IndexMap, IndexSet};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::Path as FsPath;
use std::sync::LazyLock;

/// Shared by everything that uses them, so a reference through one says nothing about who talks
/// to whom.
const SHARED: [&str; 10] = [
    "vpc",
    "subnet",
    "security_group",
    "network",
    "route",
    "dns",
    "_zone",
    "resource_group",
    "service_plan",
    "_environment",
];
const SHARED_CLUSTER: &str = "ecs_cluster";
/// The arguments of a grant that say who gets it. Everything else it names is what it is given to.
pub const PRINCIPAL: [&str; 6] = [
    "role",
    "role_name",
    "roles",
    "member",
    "members",
    "principal_id",
];
/// Arguments of a grant that say where or which role, never what it is given to.
const NOT_TARGET: [&str; 6] = [
    "condition",
    "location",
    "region",
    "project",
    "role_definition_name",
    "role_definition_id",
];
/// The same, marked "@", where it is a module call that writes it: the key is then the module's,
/// not the resource's.
pub const PASSED: [&str; 2] = ["@each.", "@count."];
pub const KEYS: [&str; 4] = ["each.key", "count.index", "@each.key", "@count.index"];
/// A reference that stands for something this file cannot tell.
const INDIRECT: [&str; 5] = ["each.", "count.", "var.", "local.", "module."];

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a pattern of ours")
}

/// Resources through which a part takes on an identity. Any other mention of one (a key's
/// policy) lends nothing.
pub static ATTACHES: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"task_definition$|instance_profile$|launch_template$|launch_configuration$")
});
/// What a grant may name in place of a part: a policy, or something kept inside a store.
static THROUGH: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^aws_iam_policy$|^aws_iam_policy_document$|^azurerm_mssql_database$|^google_sql_database$|^google_bigquery_table$|^aws_lambda_alias$|^azurerm_servicebus_(queue|topic)$|^azurerm_eventhub$|^azurerm_storage_(container|queue|share|table|data_lake_gen2_filesystem)$|^azurerm_(postgresql|mysql)_flexible_server_database$|^azurerm_cosmosdb_(sql|mongo)_(database|container|collection)$",
    )
});
/// An identity a resource has of its own, by any of the names a plan gives it.
static OWN_IDENTITY: LazyLock<Regex> = LazyLock::new(|| regex(r"\.(?:kubelet_)?identity"));
static MODULE_KEY: LazyLock<Regex> = LazyLock::new(|| regex(&format!(r"module\.[^.\[]+({INDEX})")));

/// A `count` or `for_each` key, as Python's sets hold it; none for a resource that has none.
pub type Key = Option<String>;

fn unknown_key() -> Key {
    Some(py::hashed(&"?".into()))
}

pub fn key_of(address: &str) -> Key {
    refs::key_of(address).map(|k| py::hashed(&k))
}

/// The keys of the module instances an address is in, outermost first.
fn module_levels(address: &str) -> Vec<String> {
    MODULE_KEY
        .captures_iter(address)
        .filter_map(Result::ok)
        .filter_map(|c| {
            let index = c.get(1)?.as_str();
            let inside = &index[1..index.len() - 1];
            let value = py::json(inside).unwrap_or_else(|_| inside.into());
            Some(py::hashed(&value))
        })
        .collect()
}

pub fn module_keys(address: &str) -> HashSet<String> {
    module_levels(address).into_iter().collect()
}

fn picked_keys(written: &[&str], block: &str) -> HashSet<String> {
    let written: Vec<String> = written.iter().map(|r| r.to_string()).collect();
    picked(&written, block).iter().map(py::hashed).collect()
}

pub fn starts(reference: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|p| reference.starts_with(p))
}

/// The address a followed reference names, without what the module calls wrote.
fn followed(reference: &str) -> Option<&str> {
    reference.strip_prefix('@')?.split('|').next()
}

/// A followed reference with the module indexes it does not say taken from `at`. None if they
/// disagree: an index a reference leaves out can mean any.
fn filled(address: &str, at: &str) -> Option<String> {
    let known = steps(at);
    let module = in_module(address);
    let mut out = String::new();
    let mut shared = true;
    for (i, (name, index)) in steps(module).into_iter().enumerate() {
        shared = shared && known.get(i).is_some_and(|k| k.0 == name);
        let theirs = if shared { known[i].1 } else { None };
        if let (Some(index), Some(theirs)) = (index, theirs)
            && index != theirs
        {
            return None;
        }
        out += &format!("module.{name}{}.", index.or(theirs).unwrap_or_default());
    }
    Some(out + &address[module.len()..])
}

fn kind_is(configuration: &Configuration, block: &str, pattern: &Regex) -> bool {
    configuration
        .get(block)
        .is_some_and(|b| refs::found(pattern, &b.kind))
}

/// The identities something names only to start or build a part with: its code does not run as
/// them.
pub fn platform_only(
    plan: &Plan,
    configuration: &Configuration,
    tf_dir: Option<&FsPath>,
) -> Result<HashSet<String>, String> {
    let (all, _) = refs::traced(plan, &refs::arguments(plan, &[], &[])?, tf_dir)?;
    let mut starts = HashSet::new();
    for block in all.values() {
        for (argument, some) in &block.named {
            if argument == "execution_role_arn" || argument == "build_config" {
                starts.extend(some.iter().map(|r| block_named(&block.prefix, r)));
            }
        }
    }
    for block in configuration.values() {
        if !refs::found(&GRANTS, &block.kind) {
            for reference in block.named.values().flatten() {
                starts.remove(&block_named(&block.prefix, reference));
            }
        }
    }
    Ok(starts)
}

/// {block: the blocks it refers to}. Only references within a module.
pub fn references(configuration: &Configuration) -> HashMap<&str, IndexSet<String>> {
    configuration
        .iter()
        .map(|(block, entry)| {
            let targets = entry
                .named
                .values()
                .flatten()
                .map(|r| block_named(&entry.prefix, r))
                .filter(|t| t != block && configuration.contains_key(t))
                .collect();
            (block.as_str(), targets)
        })
        .collect()
}

/// A grant block with an instance in the plan.
struct Grant<'a> {
    name: &'a str,
    block: &'a Block,
    /// The references that say who gets it.
    principals: Vec<&'a str>,
    /// Each instance pairs one holder with one target, and the configuration does not say which.
    crossed: bool,
}

impl<'a> Grant<'a> {
    /// The arguments that name what it is given to.
    fn targets(&self) -> impl Iterator<Item = (&'a String, &'a Vec<String>)> {
        let iam = self.block.kind.starts_with("aws_iam_");
        self.block.named.iter().filter(move |(name, _)| {
            let name = name.as_str();
            !PRINCIPAL.contains(&name)
                && !NOT_TARGET.contains(&name)
                && !(iam && (name == "name" || name == "name_prefix"))
        })
    }

    /// Its arguments that name a principal, of those `of` takes.
    fn naming(&self, of: &dyn Fn(&str) -> bool) -> Vec<&'a str> {
        PRINCIPAL
            .iter()
            .filter_map(|name| self.block.named.get(*name))
            .filter(|some| some.iter().any(|r| of(r)))
            .flatten()
            .map(String::as_str)
            .collect()
    }
}

/// (the source address, the grant instances it holds, whether the configuration says which
/// instance is for which holder)
pub type Holding = BTreeSet<(String, Vec<String>, bool)>;

struct Walk<'a> {
    configuration: &'a Configuration,
    /// Holder addresses and managed resource addresses, by their block without keys.
    held: IndexMap<String, Vec<&'a str>>,
    planned: HashMap<String, Vec<&'a str>>,
    grants: Vec<Grant<'a>>,
    /// The grants whose principals name a block.
    by_principal: HashMap<String, IndexSet<usize>>,
}

impl<'a> Walk<'a> {
    fn planned(&self, block: &str) -> &[&'a str] {
        self.planned.get(block).map_or(&[], Vec::as_slice)
    }

    fn keys(&self, block: &str) -> HashSet<Key> {
        self.planned(block).iter().map(|a| key_of(a)).collect()
    }

    /// The grants that give the identity of this block, or a part's own identity, rights.
    /// `at` is the module instance the identity is in.
    fn given_to(
        &self,
        address: &str,
        block: &str,
        key: &Key,
        at: &str,
        not_run_as: &HashSet<String>,
    ) -> Vec<usize> {
        let mut out = Vec::new();
        if not_run_as.contains(block) {
            return out;
        }
        let source = unindexed(address);
        let Some(prefix) = self.configuration.get(&source).map(|b| b.prefix.as_str()) else {
            return out;
        };
        let identity = kind_is(self.configuration, block, &IDENTITIES);
        if !identity && block != source {
            return out;
        }
        let local = &source[prefix.len().min(source.len())..];
        for &i in self.by_principal.get(block).into_iter().flatten() {
            let grant = &self.grants[i];
            if grant.crossed {
                continue;
            }
            let own = |r: &&str| {
                if identity {
                    // An identity, also one a node names itself.
                    return block_named(&grant.block.prefix, r) == block;
                }
                let plain = unindexed(r);
                grant.block.prefix == prefix
                    && plain.strip_prefix(local).is_some_and(|rest| {
                        OWN_IDENTITY
                            .find(rest)
                            .ok()
                            .flatten()
                            .is_some_and(|m| m.start() == 0)
                    })
                    || r.starts_with('@') && block_named("", r) == source
            };
            // Followed to another module, a reference names one instance of it.
            let mine: Vec<&str> = grant
                .principals
                .iter()
                .copied()
                .filter(own)
                .filter(|r| {
                    followed(r)
                        .is_none_or(|to| filled(to, at).is_some() && fits(address, address, r))
                })
                .collect();
            if mine.is_empty() {
                continue;
            }
            // One block holds several identities: a grant to "api" says nothing about "web".
            let named = picked_keys(&mine, block);
            if let Some(key) = key.as_ref().filter(|_| *key != unknown_key()) {
                if !named.is_empty() && !named.contains(key) {
                    continue;
                }
                let by: Vec<&&str> = grant
                    .principals
                    .iter()
                    .filter(|r| KEYS.contains(*r))
                    .collect();
                if named.is_empty() && !by.is_empty() {
                    // role = x[each.key]: only the keys the grant itself has instances for.
                    // Where it has none that any holder has, its keys are something else, and
                    // `holds` names it.
                    let by_module = by.iter().any(|r| starts(r, &PASSED));
                    let mut theirs: HashSet<Key> = HashSet::new();
                    for a in self.planned(grant.name) {
                        if by_module {
                            theirs.extend(module_keys(a).into_iter().map(Some));
                        } else {
                            theirs.insert(key_of(a));
                        }
                    }
                    if !theirs.contains(&Some(key.clone()))
                        && !theirs.is_disjoint(&self.keys(block))
                    {
                        continue;
                    }
                }
            }
            out.push(i);
        }
        out
    }

    /// (The grant instances that give this holder its rights, whether that could be told).
    fn holds(
        &self,
        address: &str,
        block: &str,
        key: &Key,
        at: &str,
        grant: &Grant,
    ) -> (Vec<&'a str>, bool) {
        let mut active: Vec<&str> = self
            .planned(grant.name)
            .iter()
            .copied()
            .filter(|a| agrees(address, a) && agrees(at, a))
            .collect();
        let source = unindexed(address);
        // Only the argument that names this identity says how it is picked: a Google grant's
        // role does not.
        let naming = |r: &str| {
            block_named(&grant.block.prefix, r) == block
                || block == source && refs::found(&OWN_IDENTITY, r)
        };
        let naming_refs = grant.naming(&naming);
        let entries: Vec<&&str> = naming_refs
            .iter()
            .filter(|r| r.starts_with('@') && r.contains('|') && naming(r))
            .collect();
        if !entries.is_empty() {
            active.retain(|a| entries.iter().any(|r| fits(a, block, r)));
        }
        let by: HashSet<&str> = naming_refs
            .iter()
            .copied()
            .filter(|r| refs::by_instance(r) || starts(r, &PASSED))
            .collect();
        let identities: Vec<&str> = self
            .planned(block)
            .iter()
            .copied()
            .filter(|a| agrees(at, a))
            .collect();
        if identities.len() < 2 {
            return (active, true);
        }
        if *key == unknown_key() {
            return (active, false);
        }
        if by.is_empty() {
            return (active, true);
        }
        let passed = by.iter().filter(|r| starts(r, &PASSED)).count();
        if passed > 0 && passed != by.len() {
            return (active, false);
        }
        let keys: HashSet<String> = match key {
            Some(key) => HashSet::from([key.clone()]),
            None => module_keys(at),
        };
        let keyed: Vec<&str> = active
            .iter()
            .copied()
            .filter(|a| {
                if passed > 0 {
                    module_keys(a).iter().any(|k| keys.contains(k))
                } else {
                    key_of(a).is_some_and(|k| keys.contains(&k))
                }
            })
            .collect();
        // each.value is the key itself where the grants loop over the identities' own keys.
        let same = by.len() == 1
            && by.contains("each.value")
            && self.keys(grant.name)
                == identities
                    .iter()
                    .map(|a| key_of(a))
                    .collect::<HashSet<Key>>();
        if !keyed.is_empty() && (by.iter().all(|r| KEYS.contains(r)) || same) {
            return (keyed, true);
        }
        (active, false)
    }

    /// The held blocks a grant names, each with the references that name it.
    fn reached(
        &self,
        grant: &Grant,
        identity: &str,
        source: &str,
    ) -> IndexMap<String, Vec<String>> {
        let mut pending: VecDeque<(&str, &str)> = grant
            .targets()
            .filter(|(name, _)| !name.starts_with('['))
            .flat_map(|(_, some)| some)
            .map(|r| (grant.block.prefix.as_str(), r.as_str()))
            .collect();
        let mut seen: HashSet<String> = [identity, source, grant.name].map(str::to_string).into();
        let mut found: IndexMap<String, Vec<String>> = IndexMap::new();
        while let Some((prefix, reference)) = pending.pop_front() {
            let target = block_named(prefix, reference);
            if self.held.contains_key(&target) && target != identity && target != source {
                found.entry(target).or_default().push(reference.to_string());
            } else if let Some(entry) = self.configuration.get(&target)
                && refs::found(&THROUGH, &entry.kind)
                && seen.insert(target)
            {
                let all = entry.named.values().flatten();
                pending.extend(all.map(|r| (entry.prefix.as_str(), r.as_str())));
            }
        }
        found
    }
}

/// A grant given to a holder: (the holder, the holders of what it names, the grant block).
pub type Given = (String, Vec<String>, String);

/// Each grant a part's identity holds, and what it names. Grants that cannot be followed are
/// added to `untraced`.
pub fn grants_given(
    configuration: &Configuration,
    resources: &Resources,
    holders: &Holders,
    part_types: &[String],
    untraced: &mut BTreeSet<String>,
    holding: &mut Holding,
    not_run_as: &HashSet<String>,
) -> Vec<Given> {
    let refs_of = references(configuration);
    let mut walk = Walk {
        configuration,
        held: IndexMap::new(),
        planned: HashMap::new(),
        grants: Vec::new(),
        by_principal: HashMap::new(),
    };
    for address in holders.keys() {
        walk.held
            .entry(unindexed(address))
            .or_default()
            .push(address);
    }
    for (address, resource) in resources {
        if resource.managed {
            walk.planned
                .entry(unindexed(address))
                .or_default()
                .push(address);
        }
    }
    // A block with no instance in the plan (count = 0) grants nothing.
    for (name, block) in configuration {
        if !refs::found(&GRANTS, &block.kind) || !walk.planned.contains_key(name) {
            continue;
        }
        let principals: Vec<&str> = PRINCIPAL
            .iter()
            .filter_map(|n| block.named.get(*n))
            .flatten()
            .map(String::as_str)
            .collect();
        let mut grant = Grant {
            name,
            block,
            principals,
            crossed: false,
        };
        let by_instance = |r: &str| refs::by_instance(r) || starts(r, &PASSED);
        let what: Vec<&String> = grant
            .targets()
            .filter(|(n, _)| !n.starts_with(['(', '[']))
            .flat_map(|(_, some)| some)
            .collect();
        let known_block = |r: &str| configuration.contains_key(&block_named(&block.prefix, r));
        // Values that name no resource (an action, a role name) pair nothing: `holds` sees to
        // those. The loop arguments count here.
        let named = grant
            .targets()
            .flat_map(|(_, some)| some)
            .any(|r| known_block(r));
        grant.crossed = walk.planned(name).len() > 1
            && named
            && grant.principals.iter().any(|r| by_instance(r))
            && what.iter().any(|r| by_instance(r));
        let known = grant.principals.iter().any(|r| {
            refs::found(&OWN_IDENTITY, r)
                || kind_is(configuration, &block_named(&block.prefix, r), &IDENTITIES)
        });
        if grant.crossed
            || !known && grant.principals.iter().any(|r| starts(r, &INDIRECT))
            || what.iter().any(|r| starts(r, &INDIRECT)) && !what.iter().any(|r| known_block(r))
        {
            untraced.extend(walk.planned(name).iter().map(|a| a.to_string()));
        }
        let i = walk.grants.len();
        for r in &grant.principals {
            let named = block_named(&block.prefix, r);
            walk.by_principal.entry(named).or_default().insert(i);
        }
        walk.grants.push(grant);
    }

    let is_identity = |block: &str| kind_is(configuration, block, &IDENTITIES);
    // (identity, its key, grant) that a part's code was seen to run as
    let mut used: HashSet<(String, Key, usize)> = HashSet::new();
    let mut order: Vec<&str> = holders.keys().map(String::as_str).collect();
    order.sort_by_key(|a| is_identity(&unindexed(a)));
    let mut out = Vec::new();
    for address in order {
        let source = unindexed(address);
        if !configuration.contains_key(&source) {
            continue;
        }
        let first = (source.clone(), key_of(address), address.to_string());
        let mut pending = VecDeque::from([first.clone()]);
        let mut seen = HashSet::from([first]);
        while let Some((block, key, at)) = pending.pop_front() {
            for i in walk.given_to(address, &block, &key, &at, not_run_as) {
                let grant = &walk.grants[i];
                // A grant inside a module instance that has no instance of it grants nothing there.
                let (active, sure) = walk.holds(address, &block, &key, &at, grant);
                if active.is_empty() {
                    continue;
                }
                if is_identity(&source)
                    && block == source
                    && used.contains(&(block.clone(), key.clone(), i))
                {
                    continue;
                }
                if !is_identity(&source) && is_identity(&block) && sure {
                    used.insert((block.clone(), key.clone(), i));
                }
                let instances: Vec<String> = active.iter().map(|a| a.to_string()).collect();
                holding.insert((address.to_string(), instances.clone(), sure));
                if !sure {
                    // Which part it is for cannot be told, so neither can what it names.
                    if !walk.reached(grant, &block, &source).is_empty() {
                        untraced.extend(instances);
                    }
                    continue;
                }
                for (target, written) in walk.reached(grant, &block, &source) {
                    let mut near: Vec<&str> = walk.held[&target]
                        .iter()
                        .copied()
                        .filter(|a| {
                            agrees(address, a) && written.iter().any(|r| fits(address, a, r))
                        })
                        .collect();
                    let mut named = HashSet::new();
                    for r in &written {
                        named.extend(picked_keys(&[r], &target));
                    }
                    near.retain(|a| {
                        named.is_empty() || key_of(a).is_none_or(|k| named.contains(&k))
                    });
                    if !near.is_empty() {
                        let near = near.iter().map(|a| a.to_string()).collect();
                        out.push((address.to_string(), near, grant.name.to_string()));
                    }
                }
            }
            for target in refs_of.get(block.as_str()).into_iter().flatten() {
                let kind = configuration[target].kind.as_str();
                let passes = refs::found(&IDENTITIES, kind) || refs::found(&ATTACHES, kind);
                // Never through another part; a role or task definition a node lists is still walked.
                if part_types.iter().any(|t| t == kind)
                    || walk.held.contains_key(target) && !passes
                    || refs::found(&GRANTS, kind)
                    || SHARED.iter().any(|s| kind.contains(s))
                    || kind.contains(SHARED_CLUSTER)
                    || refs::found(&IDENTITIES, kind)
                        && block != source
                        && !kind_is(configuration, &block, &ATTACHES)
                {
                    continue;
                }
                let Some(entry) = configuration.get(&block) else {
                    continue;
                };
                let prefix = entry.prefix.as_str();
                // Each argument that names the helper says for itself which instance it means.
                for (argument, all) in &entry.named {
                    // Who may take a role on is not what the role may do.
                    if argument == "assume_role_policy"
                        || !all.iter().any(|r| block_named(prefix, r) == *target)
                    {
                        continue;
                    }
                    let some: Vec<&str> = all
                        .iter()
                        .map(String::as_str)
                        .filter(|r| starts(r, &PASSED) || fits(address, address, r))
                        .collect();
                    // Another instance's entry: this one does not have it.
                    if !some.iter().any(|r| block_named(prefix, r) == *target) {
                        continue;
                    }
                    let local: Vec<&str> = some
                        .iter()
                        .map(|r| r.strip_prefix(prefix).unwrap_or(r))
                        .collect();
                    let named = picked_keys(&local, target);
                    let mine = walk
                        .planned(target)
                        .iter()
                        .filter(|a| agrees(&at, a))
                        .count();
                    let theirs = walk.keys(target);
                    let levels = module_levels(address);
                    let module_key = levels.last().cloned();
                    let mut step_key = key.clone();
                    if !levels.is_empty()
                        && some
                            .iter()
                            .any(|r| *r == "@each.key" || *r == "@count.index")
                    {
                        step_key.clone_from(&module_key);
                    }
                    let carried = some.iter().any(|r| KEYS.contains(r));
                    let by_value = some
                        .iter()
                        .any(|r| *r == "each.value" || *r == "@each.value");
                    let by_attribute = some
                        .iter()
                        .any(|r| starts(r, &["each.value.", "@each.value."]));
                    // Followed to a block, but not to one of its instances.
                    let unkeyed = some.iter().any(|r| {
                        !starts(r, &PASSED)
                            && block_named(prefix, r) == *target
                            && followed(r).is_some_and(|to| key_of(to).is_none())
                    });
                    if named.len() == 1 && !carried {
                        step_key = named.iter().next().cloned();
                    } else if by_value && !by_attribute && theirs.len() > 1 {
                        // A set's value is its key; what a map holds cannot be told.
                        let own = if some.contains(&"@each.value") {
                            module_key.clone()
                        } else {
                            key.clone()
                        };
                        step_key = if levels.len() < 2 && theirs.contains(&own) {
                            own
                        } else {
                            unknown_key()
                        };
                    } else if theirs.len() > 1
                        && (by_attribute
                            || carried && (!theirs.contains(&step_key) || levels.len() > 1))
                        || unkeyed && !carried && named.is_empty() && mine > 1
                    {
                        step_key = unknown_key();
                    }
                    let into: HashSet<String> = some
                        .iter()
                        .filter(|r| block_named(prefix, r) == *target)
                        .filter_map(|r| filled(followed(r)?, &at))
                        .filter(|a| in_module(a).contains('['))
                        .collect();
                    let next_at = match into.into_iter().collect::<Vec<_>>().as_slice() {
                        [one] => one.clone(),
                        _ => at.clone(),
                    };
                    let step = (target.clone(), step_key, next_at);
                    if seen.insert(step.clone()) {
                        pending.push_back(step);
                    }
                }
            }
        }
    }
    out
}
