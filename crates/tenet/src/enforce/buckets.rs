//! `tools/tlspolicy.py`: whether a policy on a bucket refuses requests made without TLS.
//!
//! A policy built from the bucket's ARN is unknown until the bucket exists. A policy document is
//! then listed in the plan with everything but the ARNs filled in; text made with `jsonencode` is
//! not.

use crate::py::{self, truthy};
use crate::terraform::refs::{
    Configuration, agrees, arguments, block_named, block_of, by_instance, every_reference, key_of,
    picked, traced, unindexed,
};
use crate::terraform::tied::referred;
use crate::terraform::{Plan, items, map, modules, object};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const DOCUMENT: &str = "data.aws_iam_policy_document.";
/// What can stand beside a document and only choose its instance. `each.value.x` could bring
/// statements.
const PICKS: [&str; 3] = ["each.key", "each.value", "count.index"];
const NEGATED: [&str; 6] = [
    "NotAction",
    "NotPrincipal",
    "NotResource",
    "not_actions",
    "not_principals",
    "not_resources",
];

fn listed(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(items) => items.iter().collect(),
        Value::Null => Vec::new(),
        one => vec![one],
    }
}

/// Whether anything under a part of `after_unknown` is unknown.
fn unknown_in(mask: &Value) -> bool {
    match mask {
        Value::Object(map) => map.values().any(unknown_in),
        Value::Array(items) => items.iter().any(unknown_in),
        other => *other == Value::Bool(true),
    }
}

type Condition<'a> = (&'a Value, &'a Value, Vec<&'a Value>);

/// Whether one statement refuses everyone every S3 action on the objects when TLS is not used.
/// `resources` is `None` where they are references, which a document's arguments do not spell out.
fn refusal(
    effect: &Value,
    actions: &[&Value],
    who: &[&Value],
    conditions: &[Condition],
    resources: Option<&[&Value]>,
    bucket: &Value,
) -> bool {
    let low = |v: &Value| py::string(v).to_lowercase();
    if effect != "Deny"
        || !actions
            .iter()
            .any(|a| matches!(low(a).as_str(), "*" | "s3:*"))
        || !who.iter().any(|w| **w == "*")
    {
        return false;
    }
    // A second condition would leave some requests without TLS let through.
    let [(test, variable, values)] = conditions else {
        return false;
    };
    if !(*test == "Bool" || *test == "BoolIfExists") || low(variable) != "aws:securetransport" {
        return false;
    }
    if values.len() != 1 || low(values[0]) != "false" {
        return false;
    }
    resources.is_none_or(|r| {
        r.iter()
            .any(|r| r.as_str().is_some_and(|r| covers(r, bucket)))
    })
}

/// Whether `text` is taken whole by a pattern of `*` and `?`.
fn matches(pattern: &[char], text: &[char]) -> bool {
    let mut reached = vec![false; text.len() + 1];
    reached[0] = true;
    for &p in pattern {
        if p == '*' {
            for i in 1..=text.len() {
                reached[i] |= reached[i - 1] && text[i - 1] != '\n';
            }
            continue;
        }
        for i in (1..=text.len()).rev() {
            let c = text[i - 1];
            reached[i] = reached[i - 1] && (c == p || p == '?' && c != '\n');
        }
        reached[0] = false;
        if !reached.contains(&true) {
            return false;
        }
    }
    reached[text.len()]
}

/// Whether a resource pattern takes in every object of the bucket: of one with an unknown name,
/// only a pattern for any bucket does.
fn covers(pattern: &str, bucket: &Value) -> bool {
    let pattern = match pattern
        .strip_prefix("arn:")
        .and_then(|rest| rest.split_once(':'))
    {
        Some((_, rest)) => format!("arn:aws:{rest}"),
        None => pattern.to_string(),
    };
    let pattern: Vec<char> = pattern.chars().collect();
    let name = if truthy(bucket) {
        py::string(bucket)
    } else {
        "\u{1}".into()
    };
    // A short object name and a long one, so a pattern of a fixed length does not pass.
    [1, 100].iter().all(|&length| {
        let object = format!("arn:aws:s3:::{name}/{}", "\0".repeat(length));
        matches(&pattern, &object.chars().collect::<Vec<_>>())
    })
}

/// `Some(true)` or `Some(false)` for a policy's text; `None` when it is not a policy that can be
/// read.
fn text_refuses(text: &str, bucket: &Value) -> Option<bool> {
    let policy: Value = serde_json::from_str(text).ok()?;
    let statements = policy.as_object()?.get("Statement")?;
    for one in listed(statements) {
        let Some(one) = one.as_object() else { continue };
        if NEGATED.iter().any(|name| one.contains_key(*name)) {
            continue;
        }
        let get = |name: &str| one.get(name).unwrap_or(&Value::Null);
        let principal = get("Principal");
        let who = match principal.as_object() {
            Some(principal) => listed(principal.get("AWS").unwrap_or(&Value::Null)),
            None => listed(principal),
        };
        let mut conditions = Vec::new();
        let mut held = Vec::new();
        if truthy(get("Condition")) {
            for (test, pairs) in get("Condition").as_object()? {
                for (variable, values) in pairs.as_object()? {
                    held.push((json!(test), json!(variable), values));
                }
            }
        }
        for (test, variable, values) in &held {
            conditions.push((test, variable, listed(values)));
        }
        if refusal(
            get("Effect"),
            &listed(get("Action")),
            &who,
            &conditions,
            Some(&listed(get("Resource"))),
            bucket,
        ) {
            return Some(true);
        }
    }
    Some(false)
}

fn statement_refuses(one: &Value, mask: &Value, bucket: &Value) -> Result<Option<bool>, String> {
    if *mask == Value::Bool(true) {
        return Ok(None);
    }
    object(mask, "\"after_unknown\"")?;
    object(one, "a policy \"statement\"")?;
    let unsure = ["effect", "actions", "principals", "condition"]
        .iter()
        .chain(&NEGATED)
        .any(|name| unknown_in(&mask[*name]));
    if unsure {
        // An Allow refuses nothing, whatever else it says.
        let allow = one["effect"] == "Allow" && !unknown_in(&mask["effect"]);
        return Ok(allow.then_some(false));
    }
    if NEGATED.iter().any(|name| truthy(&one[*name])) {
        return Ok(Some(false));
    }
    let mut who = Vec::new();
    for principal in listed(&one["principals"]) {
        object(principal, "a policy's \"principals\"")?;
        if principal["type"] == "*" || principal["type"] == "AWS" {
            who.extend(listed(&principal["identifiers"]));
        }
    }
    let mut conditions = Vec::new();
    for condition in listed(&one["condition"]) {
        object(condition, "a policy's \"condition\"")?;
        conditions.push((
            &condition["test"],
            &condition["variable"],
            listed(&condition["values"]),
        ));
    }
    // The bucket's own ARN is not known before it exists, so what an unknown resource covers is
    // taken on trust.
    let resources = (!unknown_in(&mask["resources"])).then(|| listed(&one["resources"]));
    let allow = json!("Allow");
    let effect = if truthy(&one["effect"]) {
        &one["effect"]
    } else {
        &allow
    };
    Ok(Some(refusal(
        effect,
        &listed(&one["actions"]),
        &who,
        &conditions,
        resources.as_deref(),
        bucket,
    )))
}

/// The same for a policy document as the plan lists it.
fn document_refuses(values: &Value, mask: &Value, bucket: &Value) -> Result<Option<bool>, String> {
    let given = |name: &str| truthy(&values[name]) || unknown_in(&mask[name]);
    // An override can replace a statement written here.
    if given("override_json") || given("override_policy_documents") {
        return Ok(None);
    }
    let masks = &mask["statement"];
    if *masks == Value::Bool(true) || !truthy(&values["statement"]) {
        return Ok(None);
    }
    let masks = items(masks, "\"after_unknown\"")?;
    let nothing = json!({});
    let mut results = Vec::new();
    for (i, one) in items(&values["statement"], "a policy document's \"statement\"")?
        .iter()
        .enumerate()
    {
        results.push(statement_refuses(
            one,
            masks.get(i).unwrap_or(&nothing),
            bucket,
        )?);
    }
    if results.contains(&Some(true)) {
        return Ok(Some(true));
    }
    // Other documents bring statements of their own.
    let others =
        results.contains(&None) || given("source_json") || given("source_policy_documents");
    Ok((!others).then_some(false))
}

/// The policy documents a plan lists because they are read at apply.
fn planned_documents(plan: &Plan) -> Result<IndexMap<&str, &Value>, String> {
    let mut found = IndexMap::new();
    let mut pending = vec![&plan.json["planned_values"]["root_module"]];
    while let Some(module) = pending.pop() {
        map(module, "a module")?;
        for r in items(&module["resources"], "\"resources\"")? {
            if r["mode"] == "data"
                && r["type"] == "aws_iam_policy_document"
                && let Some(address) = r["address"].as_str()
            {
                found.insert(address, &r["values"]);
            }
        }
        let children = items(&module["child_modules"], "\"child_modules\"")?;
        pending.extend(children.iter().rev());
    }
    Ok(found)
}

/// The one answer they all give, or `None`.
fn agreed(results: Vec<Option<bool>>) -> Option<bool> {
    let first = *results.first()?;
    results.iter().all(|r| *r == first).then_some(first)?
}

pub struct Buckets<'a> {
    unknown: &'a HashMap<&'a str, &'a Value>,
    written: &'a HashMap<String, HashSet<String>>,
    documents: IndexMap<&'a str, &'a Value>,
    raw: HashMap<String, &'a Value>,
    configuration: Configuration,
    managed: &'a [&'a Value],
    buckets: IndexMap<&'a str, &'a Value>,
    /// For each bucket, what its policies do: true, false or `None` where it cannot be told.
    found: HashMap<&'a str, Vec<Option<bool>>>,
    loose: bool,
}

fn address_of(r: &Value) -> &str {
    r["address"].as_str().unwrap_or_default()
}

impl<'a> Buckets<'a> {
    pub fn new(
        managed: &'a [&'a Value],
        plan: &'a Plan,
        unknown: &'a HashMap<&'a str, &'a Value>,
        written: &'a HashMap<String, HashSet<String>>,
    ) -> Result<Buckets<'a>, String> {
        let mut raw = HashMap::new();
        for (prefix, module) in modules(plan.configuration())? {
            for r in items(&module["resources"], "\"resources\"")? {
                raw.insert(format!("{prefix}{}", address_of(r)), &r["expressions"]);
            }
        }
        let configuration = if truthy(plan.configuration()) {
            let data = ["aws_iam_policy_document"];
            traced(plan, &arguments(plan, &data)?, None)?.0
        } else {
            Configuration::new()
        };
        let mut found = Buckets {
            unknown,
            written,
            documents: planned_documents(plan)?,
            raw,
            configuration,
            managed,
            buckets: managed
                .iter()
                .filter(|r| r["type"] == "aws_s3_bucket")
                .map(|r| (address_of(r), *r))
                .collect(),
            found: HashMap::new(),
            loose: false,
        };
        let policies = || {
            managed
                .iter()
                .filter(|r| r["type"] == "aws_s3_bucket_policy")
        };
        // One loop asks the same of the same bucket for every instance.
        let mut answered: HashMap<(String, String), Option<bool>> = HashMap::new();
        for r in policies() {
            let Some(targets) = found.targets(r) else {
                found.loose = true;
                continue;
            };
            for &address in &targets {
                let name = found
                    .buckets
                    .get(address)
                    .map_or(&Value::Null, |b| &b["values"]["bucket"]);
                // With several buckets, which one this instance is on is not known: the whole
                // loop has to agree.
                let block = block_of(address_of(r));
                let result = if targets.len() == 1 {
                    found.refuses(r, name)?
                } else {
                    let key = (block.clone(), name.to_string());
                    match answered.get(&key) {
                        Some(result) => *result,
                        None => {
                            let results = policies()
                                .filter(|p| block_of(address_of(p)) == block)
                                .map(|p| found.refuses(p, name))
                                .collect::<Result<Vec<_>, _>>()?;
                            let result = agreed(results);
                            answered.insert(key, result);
                            result
                        }
                    }
                };
                found.found.entry(address).or_default().push(result);
            }
        }
        Ok(found)
    }

    /// The buckets in the plan this policy is on, or `None` when which cannot be told.
    fn targets(&self, policy: &Value) -> Option<Vec<&'a str>> {
        if let Some(name) = policy["values"]["bucket"].as_str() {
            return Some(
                self.buckets
                    .iter()
                    .filter(|(_, b)| b["values"]["bucket"] == name)
                    .map(|(a, _)| *a)
                    .collect(),
            );
        }
        let address = address_of(policy);
        let all: Vec<&'a str> = self.buckets.keys().copied().collect();
        let found = referred(
            &self.configuration,
            &all,
            address,
            "bucket",
            &["aws_s3_bucket"],
        )?;
        // A loop that names several buckets puts each instance on one of them. With fewer
        // instances than buckets, some are left out, and which cannot be told.
        let block = block_of(address);
        let instances = self
            .managed
            .iter()
            .filter(|r| r["type"] == "aws_s3_bucket_policy" && block_of(address_of(r)) == block)
            .count();
        (!found.is_empty() && found.len() <= instances).then_some(found)
    }

    /// What the policy of one resource does, from its text if known, else from the documents it
    /// is made of.
    fn refuses(&self, policy: &Value, bucket: &Value) -> Result<Option<bool>, String> {
        let address = address_of(policy);
        if let Some(text) = policy["values"]["policy"].as_str()
            && !text.is_empty()
            && self
                .unknown
                .get(address)
                .is_none_or(|u| u["policy"] != Value::Bool(true))
        {
            return Ok(text_refuses(text, bucket));
        }
        let block = unindexed(address);
        let prefix = self
            .configuration
            .get(&block)
            .map_or("", |e| e.prefix.as_str());
        let used = self
            .raw
            .get(&block)
            .map_or_else(Vec::new, |e| every_reference(&e["policy"]));
        let mut documents: Vec<String> = used
            .iter()
            .filter(|r| r.starts_with(DOCUMENT))
            .map(|r| block_named(prefix, r))
            .collect();
        documents.sort();
        documents.dedup();
        // Only a policy that is one document and nothing else can be judged by it.
        let [document] = documents.as_slice() else {
            return Ok(None);
        };
        if used
            .iter()
            .any(|r| !r.starts_with(DOCUMENT) && !PICKS.contains(&r.as_str()))
        {
            return Ok(None);
        }
        let plain = unindexed(document);
        let mut some: Vec<&str> = self
            .documents
            .keys()
            .copied()
            .filter(|a| unindexed(a) == plain && agrees(address, a))
            .collect();
        let inside = document.strip_prefix(prefix).unwrap_or(document);
        let keys = picked(&used, inside);
        if !keys.is_empty() {
            some.retain(|a| key_of(a).is_some_and(|k| keys.contains(&k)));
        } else if some.len() > 1 && used.iter().any(|r| by_instance(r)) {
            some.retain(|a| key_of(a) == key_of(address));
        }
        let mut results = Vec::new();
        for a in some {
            let values = self.documents.get(a).copied().unwrap_or(&Value::Null);
            let mask = self.unknown.get(a).copied().unwrap_or(&Value::Null);
            results.push(document_refuses(values, mask, bucket)?);
        }
        Ok(agreed(results))
    }

    /// (faults, notes) for one bucket.
    pub fn judge(&self, bucket: &Value) -> Result<(Vec<String>, Vec<String>), String> {
        let address = address_of(bucket);
        let mut results = self.found.get(address).cloned().unwrap_or_default();
        let values = &bucket["values"];
        // Unwritten, `policy` reports whatever is attached to a deployed bucket, which this plan
        // may be removing.
        let written = self
            .written
            .get(&unindexed(address))
            .is_some_and(|w| w.contains("policy"));
        let hidden = self
            .unknown
            .get(address)
            .is_some_and(|u| u["policy"] == Value::Bool(true));
        if (self.configuration.is_empty() || written) && (truthy(&values["policy"]) || hidden) {
            results.push(self.refuses(bucket, &values["bucket"])?);
        }
        let one = |text: &str| vec![text.to_string()];
        Ok(if results.contains(&Some(true)) {
            (Vec::new(), Vec::new())
        } else if results.contains(&None) || self.loose {
            let why = "whether a bucket policy refuses requests made without TLS cannot be told from the plan";
            (Vec::new(), one(why))
        } else if results.is_empty() {
            (
                one("no bucket policy refuses requests made without TLS"),
                Vec::new(),
            )
        } else {
            (
                one("its bucket policy does not refuse requests made without TLS"),
                Vec::new(),
            )
        })
    }
}
