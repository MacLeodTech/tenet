//! `tf-settings`, `tf-encrypted` and `tf-tls`: the listed resources of a plan set as their rules
//! ask.

use super::buckets::Buckets;
use super::compose::runtime;
use super::findings::{NO_PLAN, Subject};
use super::fronts::{Fronts, hangs_off};
use super::servers::configured_server;
use super::terraform::as_asked;
use super::{Judged, Run, key, list, loaded, text};
use crate::py::{self, truthy};
use crate::terraform::follow::Modules;
use crate::terraform::{Plan, addresses, instances, map, object, sensitive};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

/// What the two checks of one property call it.
fn property(kind: &str) -> Option<&'static str> {
    match kind {
        "tf-encrypted" => Some("encryption at rest"),
        "tf-tls" => Some("encryption in transit"),
        _ => None,
    }
}

/// The servers each kind of settings resource can configure. Kept here, not in the control, so a
/// design cannot narrow it.
pub fn configures(kind: &str) -> Option<&'static [&'static str]> {
    const DB: [&str; 3] = [
        "aws_db_instance",
        "aws_rds_cluster",
        "aws_rds_cluster_instance",
    ];
    Some(match kind {
        "azurerm_postgresql_flexible_server_configuration" => {
            &["azurerm_postgresql_flexible_server"]
        }
        "azurerm_mysql_flexible_server_configuration" => &["azurerm_mysql_flexible_server"],
        "aws_db_parameter_group" => &DB,
        "aws_rds_cluster_parameter_group" => &["aws_rds_cluster", "aws_rds_cluster_instance"],
        "aws_docdb_cluster_parameter_group" => &["aws_docdb_cluster", "aws_docdb_cluster_instance"],
        "aws_neptune_cluster_parameter_group" => {
            &["aws_neptune_cluster", "aws_neptune_cluster_instance"]
        }
        "aws_redshift_parameter_group" => &["aws_redshift_cluster"],
        _ => return None,
    })
}

/// Every value at a dotted path, through nested blocks. Null stands for "not set".
pub fn at<'a>(value: &'a Value, path: &str) -> Vec<&'a Value> {
    let mut values = vec![value];
    for name in path.split('.') {
        let mut next = Vec::new();
        for block in values {
            match &block[name] {
                Value::Array(items) if items.is_empty() => next.push(&Value::Null),
                Value::Array(items) => next.extend(items),
                one => next.push(one),
            }
        }
        values = next;
    }
    values
}

fn marked(marks: &Value, path: &str) -> bool {
    at(marks, path)
        .iter()
        .any(|v| py::equal(v, &Value::Bool(true)))
}

/// One part of a resource and the rules it is judged by.
struct Set<'a> {
    values: &'a Value,
    marks: &'a Value,
    unknown: &'a Value,
    rules: Vec<&'a Value>,
}

/// What a resource is judged by, and what hides a setting. A rule with `when` is about one setting
/// held by name; `each` says that name sits in a list of blocks.
struct Applies<'a> {
    sets: Vec<Set<'a>>,
    hidden: Vec<String>,
}

fn applies<'a>(
    resource: &'a Value,
    rules: &[&'a Value],
    unknown: &'a Value,
) -> Result<Applies<'a>, String> {
    let (values, marks) = (&resource["values"], &resource["sensitive_values"]);
    map(values, "\"values\"")?;
    let mut sets = vec![Set {
        values,
        marks,
        unknown,
        rules: rules
            .iter()
            .filter(|r| r.get("when").is_none())
            .copied()
            .collect(),
    }];
    let mut hidden = Vec::new();
    for rule in rules.iter().copied().filter(|r| r.get("when").is_some()) {
        let block = match rule.get("each") {
            Some(each) if truthy(each) => Some(each.as_str().ok_or("\"each\" must be text")?),
            _ => None,
        };
        if let Some(block) = block
            && unknown[block] == Value::Bool(true)
        {
            hidden.push(block.to_string());
            continue;
        }
        let items: Vec<&Value> = match block {
            Some(block) => match &values[block] {
                Value::Array(items) => items.iter().collect(),
                Value::Null => Vec::new(),
                one => vec![one],
            },
            None => vec![values],
        };
        for (i, item) in items.iter().copied().enumerate() {
            if !item.is_object() {
                continue;
            }
            let beside = |tree: &'a Value| -> &'a Value {
                match block {
                    None => tree,
                    // What is marked whole is so for every block of it.
                    Some(_) if *tree == Value::Bool(true) => tree,
                    Some(block) => match &tree[block] {
                        all @ Value::Bool(true) => all,
                        Value::Array(items) => items.get(i).unwrap_or(&Value::Null),
                        one if i == 0 => one,
                        _ => &Value::Null,
                    },
                }
            };
            let pending = beside(unknown);
            if !pending.is_null() {
                object(pending, "\"after_unknown\"")?;
            }
            if pending["name"] == Value::Bool(true) {
                hidden.push("name".into());
                continue;
            }
            let wanted = key(key(rule, "when")?, "name")?;
            if !py::equal(&item["name"], wanted) {
                continue;
            }
            sets.push(Set {
                values: item,
                marks: beside(marks),
                unknown: beside(unknown),
                rules: vec![rule],
            });
        }
    }
    sets.retain(|s| !s.rules.is_empty());
    hidden.sort();
    hidden.dedup();
    Ok(Applies { sets, hidden })
}

/// Why a resource is not set as its rules ask, and what cannot be told.
fn judge_set(
    set: &Set,
    what: Option<&str>,
    written: &HashSet<String>,
    faults: &mut Vec<String>,
    notes: &mut Vec<String>,
) -> Result<(), String> {
    // Every rule must hold, except those marked one-of: one of them is enough.
    let (mut own, mut either, mut met) = (Vec::new(), Vec::new(), false);
    let said = |rule: &Value, name: &str| rule.get(name).is_some_and(truthy);
    for &rule in &set.rules {
        if said(rule, "unverifiable") {
            notes.push(format!(
                "{} cannot be told from the plan",
                what.unwrap_or("None")
            ));
            continue;
        }
        let name = match rule.get("attribute") {
            None | Some(Value::Null) => continue,
            Some(name) => name.as_str().ok_or("\"attribute\" must be text")?,
        };
        let values = at(set.values, name);
        // A value that was written but is not known yet. A block never written is marked whole,
        // not here.
        let pending = marked(set.unknown, name);
        if said(rule, "present") {
            if !(pending || values.iter().all(|v| !v.is_null())) {
                own.push(format!("{name} is not set, or not known until apply"));
            }
            continue;
        }
        let source = match rule.get("inherits") {
            Some(source) if truthy(source) => {
                Some(source.as_str().ok_or("\"inherits\" must be text")?)
            }
            _ => None,
        };
        // An id the provider fills in reads as unknown whether or not anyone wrote it.
        if let Some(source) = source
            && values.iter().all(|v| v.is_null())
            && (truthy(&set.values[source])
                || written.contains(source) && marked(set.unknown, source))
        {
            notes.push(format!("{name} comes from {source}"));
            continue;
        }
        let right = values
            .iter()
            .map(|v| as_asked(v, rule))
            .collect::<Result<Vec<_>, _>>()?;
        let shown = if rule.get("when").is_some() {
            py::string(&set.values["name"])
        } else {
            name.to_string()
        };
        let sensitive = sensitive(set.marks, name);
        let wrong: Vec<String> = values
            .iter()
            .zip(&right)
            .filter(|(v, ok)| !v.is_null() && !**ok)
            .map(|(v, _)| {
                let value = if sensitive {
                    "(sensitive)".to_string()
                } else {
                    py::repr(v)
                };
                format!("{shown} = {value}")
            })
            .collect();
        let no_wrong = wrong.is_empty();
        own.extend(wrong);
        let holds = values
            .iter()
            .zip(&right)
            .all(|(v, ok)| *ok || v.is_null() && said(rule, "absent-ok"));
        if said(rule, "one-of") {
            either.push(shown);
            met = met || holds;
        } else if pending {
            own.push(format!("{shown} is not known until apply"));
        } else if !holds && no_wrong {
            own.push(format!("{shown} is not set, or not known until apply"));
        } else if values.iter().any(|v| v.is_null())
            && name
                .match_indices('.')
                .any(|(i, _)| marked(set.unknown, &name[..i]))
        {
            notes.push(format!(
                "{name} cannot be told from the plan: its block is not known until apply"
            ));
        }
    }
    if !either.is_empty() && !met && own.is_empty() {
        own = vec![format!(
            "{} is not set, or not known until apply",
            either.join(" or ")
        )];
    }
    faults.extend(own);
    Ok(())
}

/// The plan resources that are a part.
struct Targets<'a> {
    mine: Vec<&'a Value>,
    /// Addresses it names that are not there.
    missing: Vec<String>,
}

/// A part that names no address is judged by every resource of the listed types. An error says why
/// none can be told.
fn targets<'a>(node: Option<&Value>, found: &[&'a Value]) -> Result<Targets<'a>, &'static str> {
    let runtime: Option<&Map<String, Value>> = node.and_then(runtime);
    let Some(named) = runtime.and_then(|r| r.get("terraform-address")) else {
        if runtime.is_some_and(|r| r.contains_key("compose-service")) {
            return Err("the node runs in Compose (runtime.compose-service)");
        }
        return Ok(Targets {
            mine: found.to_vec(),
            missing: Vec::new(),
        });
    };
    let all: Vec<&str> = found.iter().filter_map(|r| r["address"].as_str()).collect();
    let mut targets = Targets {
        mine: Vec::new(),
        missing: Vec::new(),
    };
    for address in addresses(named) {
        let matched = instances(&all, address);
        if matched.is_empty() {
            targets.missing.push(py::string(address));
        }
        // A deposed object shares its address.
        for one in matched {
            targets
                .mine
                .extend(found.iter().filter(|r| r["address"] == one));
        }
    }
    Ok(targets)
}

/// The part a control is judged at: a connection at the end that accepts it.
pub fn part<'a>(run: &Run<'a>, about: Subject) -> Option<&'a Value> {
    match about.element.kind {
        "node" => Some(
            &run.nodes
                .iter()
                .find(|n| n["unique-id"] == about.element.id)?["unique-id"],
        ),
        "relationship" => run.arch["relationships"]
            .as_array()?
            .iter()
            .rev()
            .find(|r| r["unique-id"] == about.element.id)
            .map(|r| &r["relationship-type"]["connects"]["destination"]["node"])
            .filter(|end| !end.is_null()),
        _ => None,
    }
}

pub fn check(
    run: &mut Run,
    judged: &mut Judged,
    about: Subject,
    check: &Value,
    config: &Value,
) -> Result<(), String> {
    let kind = text(check, "check")?;
    let what = property(kind);
    if kind == "tf-tls" && config["minimum-tls-version"] == "1.3" {
        run.out
            .skipped(about, "only TLS 1.2 or higher is checked, not 1.3");
    }
    let node =
        part(run, about).and_then(|id| run.nodes.iter().rev().find(|n| n["unique-id"] == *id));
    let cannot = |judged: &mut Judged, why: &str| {
        let entry = (about.message.clone(), why.to_string());
        if what.is_some() {
            judged.unsaid.push(entry);
        } else {
            judged.skipped.push(entry);
        }
    };
    let plan: &Plan = match loaded(&run.plan, run.options) {
        None => {
            cannot(judged, NO_PLAN);
            return Ok(());
        }
        Some(Err(why)) => {
            run.out.add(about, why);
            judged.any |= what.is_none();
            return Ok(());
        }
        Some(Ok(plan)) => plan,
    };
    let mut rules: Vec<(&str, Vec<&Value>)> = Vec::new();
    for rule in {
        key(check, "resources")?;
        list(check, "resources")?
    } {
        let of = text(rule, "resource-type")?;
        match rules.iter_mut().find(|(kind, _)| *kind == of) {
            Some((_, rules)) => rules.push(rule),
            None => rules.push((of, vec![rule])),
        }
    }
    let rules_of = |r: &Value| -> &[&Value] {
        rules
            .iter()
            .find(|(kind, _)| r["type"] == *kind)
            .map_or(&[], |(_, rules)| rules)
    };
    let managed: Vec<&Value> = plan
        .resources()?
        .into_iter()
        .filter(|r| r["mode"] != "data")
        .collect();
    let Targets { mine, missing } = match targets(node, &managed) {
        Ok(targets) => targets,
        Err(why) => {
            cannot(judged, why);
            return Ok(());
        }
    };
    for address in &missing {
        run.out.add(about, &format!("{address} is not in the plan"));
        judged.any |= what.is_none();
    }
    let unknown = plan.unknown()?;
    let written_all = plan.written()?;
    let unknown_of = |r: &Value| -> &Value {
        r["address"]
            .as_str()
            .and_then(|a| unknown.get(a).copied())
            .unwrap_or(&Value::Null)
    };
    let kinds: HashSet<&str> = mine.iter().filter_map(|r| r["type"].as_str()).collect();
    let untied = mine == managed;
    // A setting held in its own resource is not reliably tied to a server, so all of them count
    // for a part that is such a server, or that names no resource at all.
    let mut apart: Vec<&Value> = managed
        .iter()
        .copied()
        .filter(|r| {
            rules_of(r).iter().any(|rule| rule.get("when").is_some())
                && (untied
                    || mine.contains(r)
                    || match r["type"].as_str().and_then(configures) {
                        Some(servers) => servers.iter().any(|s| kinds.contains(s)),
                        None => r["type"].as_str().is_some_and(|t| kinds.contains(t)),
                    })
        })
        .collect();
    // A server's own setting is for the parts that name that server. A part that names nothing is
    // not judged by one that another part with this control answers for.
    let named_part = node
        .and_then(runtime)
        .is_some_and(|r| r.contains_key("terraform-address"));
    let mut server_of: HashMap<&str, &str> = HashMap::new();
    if apart
        .iter()
        .any(|r| r["type"].as_str().and_then(configures).is_some())
    {
        let sources = Modules::new(plan, run.options.tf_dir.as_deref())?;
        for r in &apart {
            if r["type"].as_str().and_then(configures).is_some()
                && let Some(server) = configured_server(r, &managed, plan, &sources)?
                && let Some(address) = r["address"].as_str()
            {
                server_of.insert(address, server);
            }
        }
    }
    let server_of_this = |r: &Value| {
        r["address"]
            .as_str()
            .and_then(|a| server_of.get(a).copied())
    };
    apart.retain(|r| {
        let another = named_part
            && !mine.contains(r)
            && server_of_this(r).is_some_and(|s| !mine.iter().any(|m| m["address"] == s))
            && r["type"]
                .as_str()
                .and_then(configures)
                .is_some_and(|servers| servers.iter().any(|s| kinds.contains(s)));
        !another
    });
    // A part that names a load balancer or endpoint is also its listeners, routes and proxies.
    let fronting = |r: &&Value| r.get("front-door").is_some_and(truthy);
    let facing = if rules.iter().any(|(_, of)| of.iter().any(fronting)) {
        Some(Fronts::new(&managed, plan, &unknown, &written_all)?)
    } else {
        None
    };
    if let Some(facing) = &facing {
        for r in facing.under(&mine)? {
            if !mine.contains(&r) && !apart.contains(&r) {
                apart.push(r);
            }
        }
    }
    let mut found: Vec<(&Value, Applies)> = Vec::new();
    let own = mine.iter().filter(|r| !apart.contains(r));
    for &r in own.chain(&apart) {
        let rules = rules_of(r);
        if rules.is_empty() {
            continue;
        }
        let applies = applies(r, rules, unknown_of(r))?;
        if !applies.sets.is_empty() || !applies.hidden.is_empty() {
            found.push((r, applies));
        }
    }
    if !found.is_empty()
        && let Some(node) = node
        && !runtime(node).is_some_and(|r| r.contains_key("terraform-address"))
    {
        run.out.skipped(
            about,
            "not tied to a resource, so every listed data store in the plan was judged; set runtime.terraform-address",
        );
    }
    // A settings resource alone judges no data store.
    let alone = |r: &Value| apart.contains(&r) && r["type"].as_str().and_then(hangs_off).is_none();
    if missing.is_empty() && found.iter().all(|(r, _)| alone(r)) {
        let scope = if untied {
            "plan"
        } else {
            "the node's resources"
        };
        cannot(judged, &format!("no listed data store in {scope}"));
    }
    if found.is_empty() {
        return Ok(());
    }
    judged.any |= what.is_none();
    let nothing_written = HashSet::new();
    let mut buckets = None;
    for (r, applies) in &found {
        let before = run.out.violations.len();
        let address = r["address"].as_str().unwrap_or_default();
        for hidden in &applies.hidden {
            run.out.add(
                about,
                &format!("{address}: {hidden} is not known until apply"),
            );
        }
        // Instances share their block.
        let written = written_all
            .get(&crate::terraform::without_index(address))
            .unwrap_or(&nothing_written);
        let (mut faults, mut notes) = (Vec::new(), Vec::new());
        for set in &applies.sets {
            judge_set(set, what, written, &mut faults, &mut notes)?;
        }
        let rules = rules_of(r);
        // Set by policies kept apart from the bucket, so no attribute of it says.
        if rules
            .iter()
            .any(|rule| rule.get("tls-only-policy").is_some_and(truthy))
        {
            if buckets.is_none() {
                buckets = Some(Buckets::new(&managed, plan, &unknown, &written_all)?);
            }
            if let Some(buckets) = &buckets {
                let (more_faults, more_notes) = buckets.judge(r)?;
                faults.extend(more_faults);
                notes.extend(more_notes);
            }
        }
        // What a client connects to: judged by what it does, not by one attribute.
        if rules.iter().any(fronting)
            && let Some(facing) = &facing
        {
            let (more_faults, more_notes) = facing.judge(r)?;
            faults.extend(more_faults);
            notes.extend(more_notes);
        }
        for fault in faults {
            run.out.add(about, &format!("{address}: {fault}"));
        }
        for note in notes {
            run.out.skipped(about, &format!("{address}: {note}"));
        }
        if server_of_this(r).is_some() {
            let rules = py::dumps(
                &Value::Array(rules.iter().map(|r| (*r).clone()).collect()),
                None,
            );
            let key = (about.control.to_string(), address.to_string(), rules);
            if named_part {
                run.answered.insert(key);
            } else {
                run.unnamed.push((key, before..run.out.violations.len()));
            }
        }
    }
    Ok(())
}
