//! `tools/enforce.py`: the checks a design's controls declare, against the design and a
//! repository. A design is read as that tool reads it; a setting it could not use stops the run
//! and names the control, so nothing is judged by a guess.

mod buckets;
mod code;
pub(crate) mod compose;
pub(crate) mod exposure;
pub mod findings;
mod fronts;
mod kubernetes;
mod model;
pub(crate) mod ports;
pub mod repo;
mod servers;
mod settings;
mod terraform;

use crate::compose::InputError;
use crate::kube::Inventory;
use crate::py::{self, truthy};
use crate::terraform::{Plan, addresses as terraform_addresses, instances};
use findings::{Element, Findings, NO_PLAN, Subject};
use serde_json::Value;
use std::cell::OnceCell;
use std::collections::HashSet;
use std::ops::Range;
use std::path::PathBuf;

/// The deployment input that `--only` compares.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Input {
    Compose,
    Terraform,
    Kubernetes,
}

impl Input {
    pub fn parse(text: &str) -> Option<Input> {
        match text {
            "compose" => Some(Input::Compose),
            "terraform" => Some(Input::Terraform),
            "kubernetes" => Some(Input::Kubernetes),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Input::Compose => "Compose file",
            Input::Terraform => "Terraform plan",
            Input::Kubernetes => "Kubernetes manifest",
        }
    }

    /// The checks that read this input.
    fn checks(self) -> &'static [&'static str] {
        match self {
            Input::Compose => &[
                "compose-socket-holders",
                "compose-images-pinned",
                "compose-not-published",
                "tf-encrypted",
            ],
            Input::Terraform => &[
                "tf-attribute",
                "tf-settings",
                "tf-encrypted",
                "tf-tls",
                "tf-exposure",
                "tf-ports",
            ],
            Input::Kubernetes => &["compose-images-pinned", "tf-ports"],
        }
    }
}

/// Checks that need no repository.
const NOT_A_PLAN: &str =
    "the file holds no planned or deployed resources: it is not `tofu show -json` output";
const MODEL_CHECKS: [&str; 2] = ["paths-must-traverse", "zone-rule"];

#[derive(Default)]
pub struct Options {
    pub repo: PathBuf,
    /// The Compose file, relative to the repository.
    pub compose: Option<String>,
    pub model_only: bool,
    pub only: Option<Input>,
    /// The plan, as `tofu show -json` writes it.
    pub tfshow: Option<PathBuf>,
    /// The folder of the root `.tf` files.
    pub tf_dir: Option<PathBuf>,
    /// Rendered manifests, a file or a folder.
    pub kubernetes: Option<PathBuf>,
}

#[derive(Default)]
pub struct Report {
    pub ran: usize,
    pub violations: Vec<findings::Finding>,
    pub unverified: Vec<findings::Finding>,
}

/// A value the check cannot do without.
fn key<'a>(map: &'a Value, name: &str) -> Result<&'a Value, String> {
    map.get(name)
        .ok_or_else(|| format!("\"{name}\" is missing"))
}

fn text<'a>(map: &'a Value, name: &str) -> Result<&'a str, String> {
    key(map, name)?
        .as_str()
        .ok_or_else(|| format!("\"{name}\" must be text"))
}

/// A list, or nothing where it is not said.
fn list<'a>(map: &'a Value, name: &str) -> Result<&'a [Value], String> {
    match map.get(name) {
        None => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        Some(_) => Err(format!("\"{name}\" must be a list")),
    }
}

fn texts<'a>(map: &'a Value, name: &str) -> Result<Vec<&'a str>, String> {
    let items: Option<Vec<&str>> = list(map, name)?.iter().map(Value::as_str).collect();
    items.ok_or_else(|| format!("\"{name}\" must be a list of text"))
}

/// A map, where an empty value of any kind stands for an empty one.
fn map_or_empty<'a>(
    value: &'a Value,
    what: &str,
) -> Result<Option<&'a serde_json::Map<String, Value>>, String> {
    match value {
        value if !truthy(value) => Ok(None),
        Value::Object(map) => Ok(Some(map)),
        _ => Err(format!("{what} is not a map")),
    }
}

/// One control of the design or of a part, with its checks (there may be none).
struct Control<'a> {
    element: Element,
    id: Value,
    checks: Vec<&'a Value>,
    config: &'a Value,
}

fn controls(arch: &Value) -> Result<Vec<Control<'_>>, String> {
    let mut found = Vec::new();
    let kinds = [
        ("design", std::slice::from_ref(arch)),
        ("node", list(arch, "nodes")?),
        ("relationship", list(arch, "relationships")?),
        ("flow", list(arch, "flows")?),
    ];
    for (kind, elements) in kinds {
        for element in elements {
            let domains =
                map_or_empty(element, "a part of the design")?.and_then(|m| m.get("controls"));
            let Some(domains) = domains else { continue };
            let Some(domains) = map_or_empty(domains, "\"controls\"")? else {
                continue;
            };
            for domain in domains.values() {
                if !domain.is_object() {
                    return Err("an entry of \"controls\" is not a map".into());
                }
                for requirement in list(domain, "requirements")? {
                    if !requirement.is_object() {
                        return Err("a requirement is not a map".into());
                    }
                    let config = &requirement["config"];
                    let held = map_or_empty(config, "a requirement's \"config\"")?;
                    let id = held
                        .and_then(|c| c.get("control-id"))
                        .cloned()
                        .unwrap_or_else(|| "?".into());
                    let listed: &[Value] = match held.and_then(|c| c.get("enforcement")) {
                        Some(checks) if truthy(checks) => checks.as_array().ok_or_else(|| {
                            format!(
                                "control {}: \"enforcement\" must be a list",
                                py::string(&id)
                            )
                        })?,
                        _ => &[],
                    };
                    let checks = listed.iter().collect();
                    let element = Element {
                        kind,
                        id: match kind {
                            "design" => Value::Null,
                            _ => key(element, "unique-id")?.clone(),
                        },
                    };
                    found.push(Control {
                        element,
                        id,
                        checks,
                        config,
                    });
                }
            }
        }
    }
    Ok(found)
}

/// The controls whose parts may say where their code is. Another control may mean something else
/// by these words.
const PART_CODE: [&str; 2] = ["SEC-AUTHN-01", "SEC-LOG-01"];

fn part_code(control: &Control) -> bool {
    control
        .id
        .as_str()
        .is_some_and(|id| PART_CODE.contains(&id))
        && ["code", "marker", "handlers", "routes"]
            .iter()
            .any(|k| control.config.get(k).is_some())
}

struct Run<'a> {
    arch: &'a Value,
    options: &'a Options,
    nodes: &'a [Value],
    out: Findings,
    searched: repo::Searched,
    /// The plan, read once.
    plan: OnceCell<Result<Plan, InputError>>,
    /// The manifests, read once, and whether a check has read them.
    manifests: OnceCell<Result<Inventory, InputError>>,
    manifests_read: bool,
    /// Server settings a part that names its server was judged by.
    answered: HashSet<Setting>,
    /// What a part that names nothing was told about them, as ranges of the violations.
    unnamed: Vec<(Setting, Range<usize>)>,
}

/// A control, the address of a settings resource, and the rules it was judged by.
type Setting = (String, String, String);

impl<'a> Run<'a> {
    /// `SEC-PORT-01`, each finding named to the parts that are the resource.
    fn ports(&mut self, about: Subject, check: &Value) -> Result<(), String> {
        let manifests = self.options.kubernetes.is_some();
        if manifests && !kubernetes::ports(self, about) {
            return Ok(());
        }
        let plan = match loaded(&self.plan, self.options) {
            None => {
                // The manifests stand alone unless the design says Terraform deploys something too.
                let terraform = || {
                    self.nodes.iter().any(|node| {
                        compose::runtime(node).is_some_and(|r| r.contains_key("terraform-address"))
                    })
                };
                if self.options.only != Some(Input::Kubernetes) && (!manifests || terraform()) {
                    self.out.skipped(about, NO_PLAN);
                }
                return Ok(());
            }
            Some(Err(why)) => {
                self.out.add(about, why);
                return Ok(());
            }
            Some(Ok(plan)) => plan,
        };
        let held = plan.json.get("planned_values").or(plan.json.get("values"));
        if !held.is_some_and(Value::is_object) {
            self.out.add(about, NOT_A_PLAN);
            return Ok(());
        }
        let managed: Vec<&Value> = plan
            .resources()?
            .into_iter()
            .filter(|r| r["mode"] != "data")
            .collect();
        key(check, "resources")?;
        let types = list(check, "resources")?
            .iter()
            .map(|rule| text(rule, "resource-type"))
            .collect::<Result<Vec<_>, _>>()?;
        let unknown = plan.unknown()?;
        let (faults, mut notes) = ports::check(&managed, &unknown, plan, &types)?;
        if !managed
            .iter()
            .any(|r| r["type"].as_str().is_some_and(|t| types.contains(&t)))
        {
            notes.push((
                None,
                "no firewall or security group rules in the plan".into(),
            ));
        }
        let all: Vec<&str> = managed
            .iter()
            .filter_map(|r| r["address"].as_str())
            .collect();
        let parts = naming(self.nodes, &all);
        // The parts that name the resource, else where the control is.
        let named = |address: &Option<String>| -> Vec<&Element> {
            let found: Vec<&Element> = address
                .as_deref()
                .into_iter()
                .flat_map(|a| parts.iter().filter(move |(_, held)| held.contains(a)))
                .map(|(element, _)| element)
                .collect();
            if found.is_empty() {
                vec![about.element]
            } else {
                found
            }
        };
        for (address, why) in &faults {
            let why = format!("{}: {why}", address.as_deref().unwrap_or("None"));
            for element in named(address) {
                self.out.add(Subject { element, ..about }, &why);
            }
        }
        for (address, why) in &notes {
            let why = match address {
                Some(address) => format!("{address}: {why}"),
                None => why.clone(),
            };
            for element in named(address) {
                self.out.skipped(Subject { element, ..about }, &why);
            }
        }
        Ok(())
    }
}

/// Each part that names resources of a plan, and which.
fn naming<'p>(nodes: &[Value], all: &[&'p str]) -> Vec<(Element, HashSet<&'p str>)> {
    // The last node of an id stands for it.
    let mut by_id: Vec<(&Value, &Value)> = Vec::new();
    for node in nodes {
        let id = &node["unique-id"];
        match by_id.iter_mut().find(|(held, _)| py::equal(held, id)) {
            Some(entry) => entry.1 = node,
            None => by_id.push((id, node)),
        }
    }
    by_id
        .into_iter()
        .filter_map(|(id, node)| {
            let given = compose::runtime(node)?.get("terraform-address")?;
            let held: HashSet<&str> = terraform_addresses(given)
                .iter()
                .flat_map(|a| instances(all, a))
                .collect();
            let element = Element {
                kind: "node",
                id: id.clone(),
            };
            truthy(given).then_some((element, held))
        })
        .collect()
}

/// The plan, or nothing when there is none to name; what is wrong with the file otherwise.
fn loaded<'p>(
    cell: &'p OnceCell<Result<Plan, InputError>>,
    options: &Options,
) -> Option<Result<&'p Plan, &'p str>> {
    let path = options.tfshow.as_ref()?;
    let read = cell.get_or_init(|| Plan::load(path));
    Some(read.as_ref().map_err(|e| e.0.as_str()))
}

/// What a control's sources could not judge: the message of the check, and why.
#[derive(Default)]
pub(crate) struct Judged {
    pub(crate) any: bool,
    pub(crate) skipped: Vec<(Value, String)>,
    unsaid: Vec<(Value, String)>,
}

impl<'a> Run<'a> {
    fn services(&mut self, about: Subject, check: &Value) -> Result<(), String> {
        compose::services(
            &mut self.out,
            &self.options.repo,
            self.options.compose.as_deref(),
            self.nodes,
            about,
            check,
        )
    }

    fn compose_beside(&self) -> bool {
        let named = self.options.compose.as_deref();
        self.options.only != Some(Input::Kubernetes)
            && (named.is_some_and(|c| !c.is_empty())
                || crate::compose::NAMES
                    .iter()
                    .any(|name| self.options.repo.join(name).exists()))
    }

    fn check(
        &mut self,
        control: &Control,
        check: &Value,
        judged: &mut Judged,
    ) -> Result<(), String> {
        let kind = text(check, "check")?;
        let message = check.get("message").cloned().unwrap_or_else(|| "".into());
        let about = Subject {
            element: &control.element,
            control: &control.id,
            message: &message,
        };
        match kind {
            "tf-attribute" => match loaded(&self.plan, self.options) {
                None => self.out.add(about, NO_PLAN),
                Some(Err(why)) => self.out.add(about, why),
                Some(Ok(plan)) => terraform::attribute(&mut self.out, plan, about, check)?,
            },
            "tf-ports" if control.element.kind != "design" => self.out.add(
                about,
                "SEC-PORT-01 reads every rule in the plan: put it on the design",
            ),
            "tf-ports" => self.ports(about, check)?,
            "tf-exposure" => {
                let plan = match loaded(&self.plan, self.options) {
                    None => {
                        self.out.skipped(about, NO_PLAN);
                        return Ok(());
                    }
                    Some(Err(why)) => {
                        self.out.add(about, why);
                        return Ok(());
                    }
                    Some(Ok(plan)) => plan,
                };
                let held = plan.json.get("planned_values").or(plan.json.get("values"));
                if !held.is_some_and(Value::is_object) {
                    self.out.add(about, NOT_A_PLAN);
                    return Ok(());
                }
                let part = match about.element.kind {
                    "design" => None,
                    _ => match settings::part(self, about) {
                        None if about.element.kind == "relationship" => {
                            self.out.skipped(
                                about,
                                "the control is on a relationship that names no part",
                            );
                            return Ok(());
                        }
                        part => part,
                    },
                };
                let managed: Vec<&Value> = plan
                    .resources()?
                    .into_iter()
                    .filter(|r| r["mode"] != "data")
                    .collect();
                key(check, "resources")?;
                let types = list(check, "resources")?
                    .iter()
                    .map(|rule| text(rule, "resource-type"))
                    .collect::<Result<Vec<_>, _>>()?;
                let unknown = plan.unknown()?;
                let (faults, notes) =
                    exposure::check(self.arch, part, &managed, &unknown, &types, plan)?;
                for fault in faults {
                    self.out.add(about, &fault);
                }
                for note in notes {
                    self.out.skipped(about, &note);
                }
            }
            "tf-settings" | "tf-encrypted" | "tf-tls" => {
                settings::check(self, judged, about, check, control.config)?;
            }
            "zone-rule" => model::zone_rule(&mut self.out, self.arch, about, check)?,
            "paths-must-traverse" => {
                model::paths_must_traverse(&mut self.out, self.arch, self.nodes, about, check)?;
            }
            "forbid-pattern" => repo::forbid_pattern(
                &mut self.out,
                &mut self.searched,
                &self.options.repo,
                about,
                check,
            )?,
            "require-pattern" if part_code(control) => code::part_code(
                &mut self.out,
                about,
                &self.options.repo,
                check,
                control.config,
            )?,
            "require-pattern" => {
                repo::require_pattern(&mut self.out, &self.options.repo, about, check)?;
            }
            "forbid-file" => repo::forbid_file(&mut self.out, &self.options.repo, about, check)?,
            "compose-images-pinned" if self.options.kubernetes.is_some() => {
                // The manifests are the deployment; a Compose file beside them is read as well.
                if kubernetes::images(self, about, check)? && self.compose_beside() {
                    self.services(about, check)?;
                }
            }
            "compose-socket-holders" | "compose-images-pinned" => self.services(about, check)?,
            "compose-not-published" => compose::not_published(
                &mut self.out,
                judged,
                &self.options.repo,
                self.options.compose.as_deref(),
                self.nodes,
                about,
            )?,
            other => {
                let said = Value::from(format!("unknown check type '{other}'"));
                self.out.add(
                    Subject {
                        message: &said,
                        ..about
                    },
                    "",
                );
            }
        }
        Ok(())
    }

    fn control(&mut self, control: &Control, report: &mut Report) -> Result<(), String> {
        let mut checks = control.checks.clone();
        if let Some(only) = self.options.only {
            let mut kept = Vec::new();
            for check in checks {
                if only.checks().contains(&text(check, "check")?) {
                    kept.push(check);
                }
            }
            checks = kept;
            if checks.is_empty() {
                self.out.not_compared(&control.element, &control.id, only);
            }
        }
        let mut judged = Judged::default();
        for check in checks {
            if self.options.model_only && !MODEL_CHECKS.contains(&text(check, "check")?) {
                continue;
            }
            report.ran += 1;
            self.check(control, check, &mut judged)?;
        }
        let about = |message| Subject {
            element: &control.element,
            control: &control.id,
            message,
        };
        for (message, reason) in &judged.unsaid {
            self.out.skipped(about(message), reason);
        }
        if !judged.skipped.is_empty() && (judged.any || self.options.only == Some(Input::Compose)) {
            for (message, reason) in &judged.skipped {
                self.out.skipped(about(message), reason);
            }
        } else if let Some((message, _)) = judged.skipped.first() {
            let reasons: Vec<&str> = judged.skipped.iter().map(|(_, r)| r.as_str()).collect();
            self.out.add(
                about(message),
                &format!("could not be judged: {}", reasons.join("; ")),
            );
        }
        Ok(())
    }
}

/// Every check of every control. An error means nothing can be said.
pub fn run(arch: &Value, options: &Options) -> Result<Report, String> {
    if !arch.is_object() {
        return Err("the design is not a map".into());
    }
    let mut run = Run {
        arch,
        options,
        nodes: list(arch, "nodes")?,
        out: Findings {
            only: options.only,
            ..Findings::default()
        },
        searched: Default::default(),
        plan: OnceCell::new(),
        manifests: OnceCell::new(),
        manifests_read: false,
        answered: HashSet::new(),
        unnamed: Vec::new(),
    };
    let mut report = Report::default();
    let mut shaped = false;
    for control in controls(arch)? {
        let done = run.control(&control, &mut report).and_then(|()| {
            // Once a control has read the plan: what it found nothing in may not be what Terraform writes.
            match run.plan.get() {
                Some(Ok(plan)) if !shaped => {
                    shaped = true;
                    plan.shape()
                }
                _ => Ok(()),
            }
        });
        done.map_err(|why| format!("control {}: {why}", py::string(&control.id)))?;
    }
    if options.kubernetes.is_some() && !run.manifests_read {
        run.out.assumed(&[
            "no control here reads the Kubernetes manifests (SEC-PIN-01 and SEC-PORT-01 do)".into(),
        ]);
    }
    // A part that names nothing need not repeat what the server's own parts were told.
    let mut violations = run.out.violations;
    let repeated: HashSet<usize> = run
        .unnamed
        .iter()
        .filter(|(setting, _)| run.answered.contains(setting))
        .flat_map(|(_, range)| range.clone())
        .collect();
    let mut at = 0;
    violations.retain(|_| {
        at += 1;
        !repeated.contains(&(at - 1))
    });
    report.violations = violations;
    report.unverified = run.out.unverified;
    Ok(report)
}
