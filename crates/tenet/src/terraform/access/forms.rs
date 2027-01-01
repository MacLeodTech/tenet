//! `tools/forms.py`: grants written on the resource, inside another resource, or in other forms.
//! Each is rewritten as one of the grants the comparison already reads: who is given the access
//! in `role`, `member` or `principal_id`, what to in the rest.
//!
//! A grant written inside a resource gets a block of its own, named after it with "~" and what
//! it is.

use super::Holders;
use super::grants::{PASSED, module_keys, starts};
use crate::py::{self, truthy};
use crate::terraform::refs::{
    self, Block, Configuration, GRANTS, IDENTITIES, agrees, block_named, block_of, by_instance,
    every_reference, fits, key_of, picked, regex, unindexed,
};
use crate::terraform::{self, Plan, Resource, Resources};
use fancy_regex::Regex;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

/// A policy kept beside a resource: the argument that names the resource.
const RESOURCE_POLICY: [(&str, &str); 3] = [
    ("aws_s3_bucket_policy", "bucket"),
    ("aws_sqs_queue_policy", "queue_url"),
    ("aws_sns_topic_policy", "arn"),
];
const OWN_POLICY: [&str; 3] = ["aws_s3_bucket", "aws_sqs_queue", "aws_sns_topic"];
/// A grant in other words: the grant it is, the arguments naming who, what they are called there.
const RENAMED: [(&str, &str, &[&str], &str); 4] = [
    (
        "azurerm_key_vault_access_policy",
        "azurerm_role_assignment",
        &["object_id"],
        "principal_id",
    ),
    (
        "azurerm_redis_cache_access_policy_assignment",
        "azurerm_role_assignment",
        &["object_id"],
        "principal_id",
    ),
    (
        "azurerm_managed_redis_access_policy_assignment",
        "azurerm_role_assignment",
        &["object_id"],
        "principal_id",
    ),
    (
        "google_bigquery_dataset_access",
        "google_bigquery_dataset_iam_member",
        &["user_by_email", "iam_member"],
        "member",
    ),
];
/// Arguments of a renamed grant that name nothing it is given to.
const UNUSED: [&str; 3] = ["tenant_id", "application_id", "access_policy_name"];
const DOCUMENT: &str = "data.aws_iam_policy_document.";

static GOOGLE_POLICY: LazyLock<Regex> = LazyLock::new(|| regex(r"^(google_\w+)_iam_policy$"));
static WRITTEN_IN: LazyLock<Regex> =
    LazyLock::new(|| regex(r"~(?:inline|text|managed|policy|access|binding|source)\d*"));

static NOTHING: Value = Value::Null;

/// An address or a note without the marks that name a grant written inside a resource.
pub fn plain(text: &str) -> String {
    WRITTEN_IN.replace_all(text, "").into_owned()
}

fn refs_of(expression: &Value) -> Vec<String> {
    let all: IndexSet<String> = every_reference(expression).into_iter().collect();
    all.into_iter().collect()
}

/// A setting of a block, where nothing stands for a block with none. Python stops at a block
/// that is not a map.
fn get<'v>(block: &'v Value, name: &str) -> Result<&'v Value, String> {
    if truthy(block) {
        terraform::object(block, "a block")?;
    }
    Ok(&block[name])
}

fn listed(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// An entry of a list of blocks. Python stops at one that is not a map, null included.
fn entry(block: &Value) -> Result<&Value, String> {
    terraform::object(block, "a block")?;
    Ok(block)
}

type Named = IndexMap<String, Vec<String>>;

fn named<const N: usize>(all: [(&str, Vec<String>); N]) -> Named {
    all.into_iter().map(|(n, r)| (n.to_string(), r)).collect()
}

struct Forms<'a> {
    configuration: Configuration,
    resources: Resources<'a>,
    raw: HashMap<String, &'a Value>,
    planned: HashMap<String, Vec<String>>,
    unclear: BTreeSet<String>,
    created: HashSet<&'a str>,
}

impl<'a> Forms<'a> {
    fn planned(&self, block: &str) -> Vec<String> {
        self.planned.get(block).cloned().unwrap_or_default()
    }

    fn expressions(&self, block: &str) -> &'a Value {
        self.raw.get(block).map_or(&NOTHING, |r| &r["expressions"])
    }

    /// What a resource loops over. Kept apart: it says nothing about what a grant inside it
    /// reaches.
    fn loops(&self, block: &str) -> Named {
        self.configuration[block]
            .named
            .iter()
            .filter(|(name, _)| name.starts_with('('))
            .map(|(name, some)| (format!("[{}]", &name[1..name.len() - 1]), some.clone()))
            .collect()
    }

    /// A grant that is its own resource is given what it loops over only where an argument takes
    /// it from there.
    fn standalone(&self, block: &str, arguments: Named) -> Named {
        // each.key and count.index beside a resource only pick an instance of it.
        let taken = arguments
            .iter()
            .filter(|(name, _)| {
                !["role", "member", "members", "principal_id"].contains(&name.as_str())
                    && !name.starts_with('(')
            })
            .any(|(_, some)| {
                some.iter().any(|r| r.starts_with("each.value"))
                    || !some.is_empty() && some.iter().all(|r| by_instance(r))
            });
        let mut loops = self.loops(block);
        if taken {
            loops = loops
                .into_iter()
                .map(|(name, some)| (format!("({})", &name[1..name.len() - 1]), some))
                .collect();
        }
        let mut out: Named = arguments
            .into_iter()
            .filter(|(name, _)| !name.starts_with('('))
            .collect();
        out.extend(loops);
        out
    }

    /// A block of its own for a grant written inside `block`, with an instance per instance of it.
    fn grant(
        &mut self,
        block: &str,
        mark: &str,
        kind: &str,
        arguments: Named,
        values: &dyn Fn(&str) -> Map<String, Value>,
    ) {
        let prefix = self.configuration[block].prefix.clone();
        for address in self.planned(block) {
            let stem = block_of(&address);
            let mut inside = format!("{stem}~{mark}");
            if let Some(key) = key_of(&address) {
                inside += &format!("[{}]", py::dumps(&key, None));
            }
            let resource = Resource {
                kind: Cow::Owned(kind.to_string()),
                managed: true,
                values: Cow::Owned(Value::Object(values(&address))),
                sensitive: &NOTHING,
            };
            self.resources.insert(inside, resource);
        }
        let made = Block {
            prefix,
            kind: kind.to_string(),
            named: arguments,
        };
        self.configuration.insert(format!("{block}~{mark}"), made);
    }

    /// Arguments of a grant written inside `block`, with what the block loops over.
    fn inside<const N: usize>(&self, block: &str, all: [(&str, Vec<String>); N]) -> Named {
        let mut out = named(all);
        out.extend(self.loops(block));
        out
    }

    /// The reference a block's own grant names it by, and what picks the instance.
    fn itself(&self, block: &str) -> Vec<String> {
        let prefix = &self.configuration[block].prefix;
        let mut out = vec![block[prefix.len()..].to_string()];
        if let Some(key) = self.planned(block).first().and_then(|a| key_of(a)) {
            out.push(
                if key.is_number() {
                    "count.index"
                } else {
                    "each.key"
                }
                .to_string(),
            );
        }
        out
    }

    /// Who a resource policy names: from the Allow statements of its documents, else every
    /// reference in it.
    fn principals(&mut self, block: &str, expression: &Value) -> Result<Vec<String>, String> {
        let prefix = self.configuration[block].prefix.clone();
        let mut out = Vec::new();
        for reference in refs_of(expression) {
            if !reference.starts_with(DOCUMENT) {
                out.push(reference);
                continue;
            }
            let Some(document) = self.raw.get(&block_named(&prefix, &reference)).copied() else {
                continue;
            };
            if !reference.ends_with(".json") && !reference.ends_with(".minified_json") {
                continue;
            }
            for statement in listed(get(&document["expressions"], "statement")?) {
                let statement = entry(statement)?;
                if get(get(statement, "effect")?, "constant_value")? == "Deny" {
                    continue;
                }
                let mut found = Vec::new();
                for principal in listed(get(statement, "principals")?) {
                    found.extend(refs_of(get(entry(principal)?, "identifiers")?));
                }
                // An each. there is the document's, which says nothing about this resource's
                // instances.
                if found.iter().any(|r| by_instance(r)) {
                    self.unclear.insert(block.to_string());
                } else {
                    out.extend(found);
                }
            }
        }
        Ok(out)
    }

    /// Whether a resource policy may name a role. One that refuses plain HTTP to everyone names
    /// none, and listing it as a grant not traced would say nothing.
    fn names_someone(&self, block: &str, who: &[String]) -> bool {
        let prefix = &self.configuration[block].prefix;
        let may = |reference: &str| {
            starts(reference, &["var.", "module.", "local."])
                || self
                    .configuration
                    .get(&block_named(prefix, reference))
                    .is_some_and(|b| refs::found(&IDENTITIES, &b.kind))
        };
        let looped = self.loops(block).values().flatten().any(|r| may(r));
        who.iter()
            .any(|r| if by_instance(r) { looped } else { may(r) })
    }

    fn role(&mut self, block: &str, expressions: &Value) -> Result<(), String> {
        let inline = listed(get(expressions, "inline_policy")?);
        let nothing = |_: &str| Map::new();
        for (i, policy) in inline.iter().enumerate() {
            let arguments = self.inside(
                block,
                [
                    ("role", self.itself(block)),
                    ("policy", refs_of(get(entry(policy)?, "policy")?)),
                ],
            );
            self.grant(
                block,
                &format!("inline{i}"),
                "aws_iam_role_policy",
                arguments,
                &nothing,
            );
        }
        // What the known texts allow on everything. All belong to this role, whichever block
        // wrote each. A role that exists and writes no block plans what its state holds,
        // policies attached separately too.
        let mut texts: HashMap<String, Vec<Value>> = HashMap::new();
        let mut more = false;
        let mut known: HashMap<String, Vec<Value>> = HashMap::new();
        for address in self.planned(block) {
            let values = self.resources.get(&address).map(|r| &*r.values);
            let values = values.unwrap_or(&NOTHING);
            let mut held: &[Value] = &[];
            if !inline.is_empty() || self.created.contains(address.as_str()) {
                held = listed(&values["inline_policy"]);
            }
            let mut mine = Vec::new();
            let mut written = 0;
            for policy in held {
                terraform::object(policy, "an inline policy")?;
                if truthy(&policy["policy"]) {
                    mine.push(policy["policy"].clone());
                }
                if truthy(&policy["name"]) || truthy(&policy["policy"]) {
                    written += 1;
                }
            }
            more |= written > inline.len();
            let arns = listed(&values["managed_policy_arns"])
                .iter()
                .filter(|a| a.as_str().is_some_and(|a| a.contains(":iam::aws:policy/")))
                .cloned()
                .collect();
            known.insert(address.clone(), arns);
            texts.insert(address, mine);
        }
        let nth = |from: &HashMap<String, Vec<Value>>, name: &str, i: usize, address: &str| {
            let found = from.get(address).and_then(|all| all.get(i));
            found
                .map(|v| (name.to_string(), v.clone()))
                .into_iter()
                .collect::<Map<String, Value>>()
        };
        for i in 0..texts.values().map(Vec::len).max().unwrap_or(0) {
            let arguments = self.inside(block, [("role", self.itself(block))]);
            let values = |a: &str| nth(&texts, "policy", i, a);
            self.grant(
                block,
                &format!("text{i}"),
                "aws_iam_role_policy",
                arguments,
                &values,
            );
        }
        // More entries than blocks: some are written by a dynamic block, which a plan's
        // configuration leaves out.
        if more {
            self.unclear.insert(block.to_string());
        }
        let managed = get(expressions, "managed_policy_arns")?;
        if managed.is_null() {
            return Ok(());
        }
        for i in 0..known.values().map(Vec::len).max().unwrap_or(0) {
            let arguments = self.inside(
                block,
                [("role", self.itself(block)), ("policy_arn", Vec::new())],
            );
            let values = |a: &str| nth(&known, "policy_arn", i, a);
            self.grant(
                block,
                &format!("managed{i}"),
                "aws_iam_role_policy_attachment",
                arguments,
                &values,
            );
        }
        let written = refs_of(managed);
        if !written.is_empty() {
            let arguments = self.inside(
                block,
                [("role", self.itself(block)), ("policy_arn", written)],
            );
            self.grant(
                block,
                "managed",
                "aws_iam_role_policy_attachment",
                arguments,
                &nothing,
            );
        }
        Ok(())
    }

    /// Blocks such as access_policy { } written inside a resource.
    #[allow(clippy::too_many_arguments)]
    fn written_in(
        &mut self,
        block: &str,
        argument: &str,
        principal: &[&str],
        renamed: &str,
        grant_kind: &str,
        expressions: &Value,
    ) -> Result<(), String> {
        let held = get(expressions, argument)?;
        // Given as a value (argument = [...]), a plan does not say which reference is the one
        // let in.
        if truthy(held) && !held.is_array() && !refs_of(held).is_empty() {
            self.unclear.insert(block.to_string());
        }
        for (i, one) in listed(held).iter().enumerate() {
            let mut who = Vec::new();
            for name in principal {
                who.extend(refs_of(get(entry(one)?, name)?));
            }
            if !who.is_empty() {
                let arguments =
                    self.inside(block, [(renamed, who), ("itself", self.itself(block))]);
                self.grant(block, &format!("access{i}"), grant_kind, arguments, &|_| {
                    Map::new()
                });
            }
        }
        Ok(())
    }

    fn google_policy(
        &mut self,
        block: &str,
        base: &str,
        expressions: &Value,
    ) -> Result<(), String> {
        let prefix = self.configuration[block].prefix.clone();
        let mut arguments = self.configuration[block].named.clone();
        arguments.shift_remove("policy_data");
        let others = self.standalone(block, arguments);
        let documents: IndexSet<String> = refs_of(get(expressions, "policy_data")?)
            .iter()
            .filter(|r| r.starts_with("data.google_iam_policy.") && r.ends_with(".policy_data"))
            .map(|r| block_named(&prefix, r))
            .collect();
        if documents.is_empty() {
            self.unclear.insert(block.to_string());
            return Ok(());
        }
        let mut bindings = Vec::new();
        for document in &documents {
            let binding = get(self.expressions(document), "binding")?;
            if !truthy(binding) {
                self.unclear.insert(block.to_string());
            }
            bindings.extend(listed(binding));
        }
        for (i, binding) in bindings.into_iter().enumerate() {
            let binding = entry(binding)?;
            let members = refs_of(get(binding, "members")?);
            let role = get(get(binding, "role")?, "constant_value")?;
            if members.iter().any(|r| by_instance(r)) {
                self.unclear.insert(block.to_string());
                continue;
            }
            if members.is_empty() {
                continue;
            }
            let mut arguments = named([("members", members)]);
            arguments.extend(others.clone());
            let projects: HashMap<String, Value> = self
                .planned(block)
                .into_iter()
                .map(|a| {
                    let project = self.resources.get(&a).map(|r| r.values["project"].clone());
                    (a, project.unwrap_or_default())
                })
                .collect();
            let values = |a: &str| {
                let project = projects.get(a).cloned().unwrap_or_default();
                let made = json!({"role": role, "project": project});
                made.as_object().cloned().unwrap_or_default()
            };
            self.grant(
                block,
                &format!("binding{i}"),
                &format!("{base}_iam_binding"),
                arguments,
                &values,
            );
        }
        Ok(())
    }

    /// A role may invoke the function like any grant; a source that is a part is matched in
    /// `invocations`.
    fn permission(&mut self, block: &str, expressions: &Value) -> Result<(), String> {
        let function = refs_of(get(expressions, "function_name")?);
        let source = refs_of(get(expressions, "source_arn")?);
        let principal = refs_of(get(expressions, "principal")?);
        if !source.is_empty() {
            let arguments = self.inside(
                block,
                [("source_arn", source), ("function_name", function.clone())],
            );
            self.grant(
                block,
                "source",
                "aws_lambda_permission_source",
                arguments,
                &|_| Map::new(),
            );
        }
        if !principal.is_empty() {
            let arguments = named([("role", principal), ("function_name", function)]);
            self.replace(block, "aws_iam_role_policy", arguments);
        }
        Ok(())
    }

    /// A block rewritten as a grant. Its own values (a bucket policy's text) are not a policy
    /// its principals hold.
    fn replace(&mut self, block: &str, kind: &str, arguments: Named) {
        let arguments = self.standalone(block, arguments);
        if let Some(entry) = self.configuration.get_mut(block) {
            entry.kind = kind.to_string();
            entry.named = arguments;
        }
        for address in self.planned(block) {
            if let Some(resource) = self.resources.get_mut(&address) {
                resource.values = Cow::Owned(json!({}));
                resource.sensitive = &NOTHING;
            }
        }
    }

    /// A grant read out of a resource says who reaches it. It does not make the resource run as
    /// them.
    fn leave_out(&mut self, block: &str, arguments: &[&str]) {
        if let Some(entry) = self.configuration.get_mut(block) {
            entry.named.retain(|n, _| !arguments.contains(&n.as_str()));
        }
    }

    /// Grants and policies on a document whose statements the configuration does not all hold:
    /// a dynamic block is left out of it, and a document made of others says nothing about
    /// theirs.
    fn unread(&mut self) -> Result<(), String> {
        for (name, block) in &self.configuration {
            if !self.planned.contains_key(name) {
                continue;
            }
            let expressions = self.expressions(name);
            let kind = block.kind.as_str();
            let used: Vec<String> = if refs::found(&GRANTS, kind)
                || RESOURCE_POLICY.iter().any(|(k, _)| *k == kind)
                || kind == "aws_iam_policy"
            {
                block.named.values().flatten().cloned().collect()
            } else if kind == "aws_iam_role" {
                // Written inside a resource. Not a trust policy, which grants nothing this
                // reads.
                let mut used = Vec::new();
                for policy in listed(get(expressions, "inline_policy")?) {
                    used.extend(refs_of(get(entry(policy)?, "policy")?));
                }
                used
            } else if OWN_POLICY.contains(&kind) {
                refs_of(get(expressions, "policy")?)
            } else {
                continue;
            };
            for reference in used.iter().filter(|r| r.starts_with(DOCUMENT)) {
                let Some(document) = self.raw.get(&block_named(&block.prefix, reference)) else {
                    continue;
                };
                let written = &document["expressions"];
                if !truthy(get(written, "statement")?)
                    || written.get("source_policy_documents").is_some()
                    || written.get("override_policy_documents").is_some()
                {
                    self.unclear.insert(name.clone());
                }
            }
        }
        Ok(())
    }

    fn expand(&mut self) -> Result<(), String> {
        self.unread()?;
        let blocks: Vec<(String, String)> = self
            .configuration
            .iter()
            .filter(|(name, _)| self.planned.contains_key(*name))
            .map(|(name, block)| (name.clone(), block.kind.clone()))
            .collect();
        for (name, kind) in &blocks {
            let (name, kind) = (name.as_str(), kind.as_str());
            let expressions = self.expressions(name);
            if let Some((_, target)) = RESOURCE_POLICY.iter().find(|(k, _)| *k == kind) {
                let policy = get(expressions, "policy")?;
                let who = self.principals(name, policy)?;
                if !self.names_someone(name, &who) {
                    continue;
                }
                let what = refs_of(get(expressions, target)?);
                self.replace(
                    name,
                    "aws_iam_role_policy",
                    named([("role", who), (target, what)]),
                );
            } else if OWN_POLICY.contains(&kind) && !refs_of(get(expressions, "policy")?).is_empty()
            {
                let who = self.principals(name, get(expressions, "policy")?)?;
                if self.names_someone(name, &who) {
                    let arguments =
                        self.inside(name, [("role", who), ("itself", self.itself(name))]);
                    self.grant(name, "policy", "aws_iam_role_policy", arguments, &|_| {
                        Map::new()
                    });
                }
                self.leave_out(name, &["policy"]);
            } else if kind == "aws_iam_role" {
                self.role(name, expressions)?;
                self.leave_out(name, &["inline_policy", "managed_policy_arns"]);
            } else if kind == "aws_lambda_permission" {
                self.permission(name, expressions)?;
            } else if let Some((_, new, principal, renamed)) =
                RENAMED.iter().find(|(k, ..)| *k == kind)
            {
                let arguments = &self.configuration[name].named;
                let who = principal
                    .iter()
                    .filter_map(|n| arguments.get(*n))
                    .flatten()
                    .cloned()
                    .collect();
                let mut others = named([(renamed, who)]);
                for (argument, some) in arguments {
                    if !principal.contains(&argument.as_str())
                        && !UNUSED.contains(&argument.as_str())
                    {
                        others.insert(argument.clone(), some.clone());
                    }
                }
                self.replace(name, new, others);
            } else if kind == "azurerm_key_vault" {
                self.written_in(
                    name,
                    "access_policy",
                    &["object_id"],
                    "principal_id",
                    "azurerm_role_assignment",
                    expressions,
                )?;
                self.leave_out(name, &["access_policy"]);
            } else if kind == "google_bigquery_dataset" {
                self.written_in(
                    name,
                    "access",
                    &["user_by_email", "iam_member"],
                    "member",
                    "google_bigquery_dataset_iam_member",
                    expressions,
                )?;
                self.leave_out(name, &["access"]);
            } else if let Ok(Some(found)) = GOOGLE_POLICY.captures(kind) {
                let base = found.get(1).map_or("", |m| m.as_str()).to_string();
                self.google_policy(name, &base, expressions)?;
            }
        }
        Ok(())
    }
}

/// The configuration and resources with each grant in another form rewritten, and the blocks
/// whose grants cannot be told.
pub fn expand<'a>(
    plan: &'a Plan,
    configuration: Configuration,
    resources: &Resources<'a>,
) -> Result<(Configuration, Resources<'a>, BTreeSet<String>), String> {
    let mut raw = HashMap::new();
    for (prefix, module) in terraform::modules(plan.configuration())? {
        for r in terraform::items(&module["resources"], "\"resources\"")? {
            let address = terraform::text(&r["address"], "a resource's \"address\"")?;
            raw.insert(format!("{prefix}{address}"), r);
        }
    }
    let changes = terraform::items(&plan.json["resource_changes"], "\"resource_changes\"")?;
    let created = changes
        .iter()
        .filter(|c| {
            listed(&c["change"]["actions"])
                .iter()
                .any(|a| a == "create")
        })
        .filter_map(|c| c["address"].as_str())
        .collect();
    let mut planned: HashMap<String, Vec<String>> = HashMap::new();
    for (address, resource) in resources {
        if resource.managed {
            planned
                .entry(unindexed(address))
                .or_default()
                .push(address.clone());
        }
    }
    let mut forms = Forms {
        configuration,
        resources: resources.clone(),
        raw,
        planned,
        unclear: BTreeSet::new(),
        created,
    };
    forms.expand()?;
    Ok((forms.configuration, forms.resources, forms.unclear))
}

/// (The one instance an argument of a permission means, whether it means something that cannot be
/// told).
fn end<'a>(
    permission: &str,
    prefix: &str,
    written: &[String],
    planned: &HashMap<String, Vec<&'a str>>,
) -> (Option<&'a str>, bool) {
    let targets: IndexSet<String> = written.iter().map(|r| block_named(prefix, r)).collect();
    let mut found: Vec<&str> = Vec::new();
    for target in &targets {
        let Some(all) = planned.get(target) else {
            continue;
        };
        let mut some: Vec<&str> = all
            .iter()
            .copied()
            .filter(|a| agrees(permission, a))
            .collect();
        let followed: Vec<&String> = written
            .iter()
            .filter(|r| r.starts_with('@') && block_named(prefix, r) == *target)
            .collect();
        if !followed.is_empty() {
            some.retain(|a| followed.iter().any(|r| fits(permission, a, r)));
        }
        let keys: Vec<String> = picked(written, target).iter().map(py::hashed).collect();
        let key = |a: &str| key_of(a).map(|k| py::hashed(&k));
        if !keys.is_empty() {
            some.retain(|a| key(a).is_some_and(|k| keys.contains(&k)));
        } else if written
            .iter()
            .any(|r| r == "each.key" || r == "count.index")
        {
            some.retain(|a| key(a).is_none_or(|k| Some(k) == key(permission)));
        } else if written
            .iter()
            .any(|r| r == "@each.key" || r == "@count.index")
        {
            let levels = module_keys(permission);
            some.retain(|a| key(a).is_none_or(|k| levels.contains(&k)));
        }
        found.extend(some);
    }
    let by_data = written
        .iter()
        .any(|r| starts(r, &["each.value", "@each.value"]));
    if let [one] = found.as_slice()
        && !(by_data && planned.get(&unindexed(one)).is_some_and(|a| a.len() > 1))
    {
        return (Some(one), false);
    }
    let named = targets.iter().any(|t| planned.contains_key(t))
        || written.iter().any(|r| {
            by_instance(r) || starts(r, &PASSED) || starts(r, &["var.", "local.", "module."])
        });
    (None, named)
}

/// (source address, function address, permission block) for Lambda permissions whose source_arn
/// names a part, and the permissions whose ends cannot be told.
pub fn invocations(
    configuration: &Configuration,
    resources: &Resources,
    holders: &Holders,
) -> (Vec<(String, String, String)>, BTreeSet<String>) {
    let mut planned: HashMap<String, Vec<&str>> = HashMap::new();
    for (address, resource) in resources {
        if resource.managed {
            planned.entry(unindexed(address)).or_default().push(address);
        }
    }
    let (mut paths, mut unclear) = (Vec::new(), BTreeSet::new());
    for (name, block) in configuration {
        if block.kind != "aws_lambda_permission_source" {
            continue;
        }
        for permission in planned.get(name).into_iter().flatten() {
            let [source, function] = ["source_arn", "function_name"].map(|argument| {
                let written = block.named.get(argument).map_or(&[][..], Vec::as_slice);
                end(permission, &block.prefix, written, &planned)
            });
            if source.1 || function.1 {
                unclear.insert(permission.to_string());
            }
            if let (Some(source), Some(function)) = (source.0, function.0)
                && holders.contains_key(source)
                && holders.contains_key(function)
                && source != function
            {
                paths.push((
                    source.to_string(),
                    function.to_string(),
                    unindexed(permission),
                ));
            }
        }
    }
    (paths, unclear)
}
