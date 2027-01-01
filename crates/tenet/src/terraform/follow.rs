//! `tools/follow.py`: where a reference leads, past the indirections between two resources.
//! Instance and map keys are kept all the way, so that `r["web"]` never leads to what only
//! `r["api"]` has.

use super::refs::every_reference;
use super::{Plan, hcl, items, map};
use fancy_regex::Regex;
use serde_json::{Map, Value};
use std::cell::Cell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// Indirections in a row; past this the chain is named as not followed.
const DEEPEST: usize = 200;
/// References followed in one plan. Branches that each lead on again would not end in any useful
/// time; past this, what is left is named as not followed.
const STEPS: usize = 2_000_000;

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a pattern of ours")
}

static TOKEN: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"\[\s*("(?:\\.|[^"\\])*"|[^\]]*?)\s*\]|([^.\[\]]+)"#));
/// A dotted name inside a `${...}` expression of a `.tf` file.
static NAME: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?<![\p{L}\p{N}_."-])[A-Za-z_][\p{L}\p{N}_-]*(?:\[[^\]]*\])*(?:\.(?:\*|[A-Za-z_][\p{L}\p{N}_-]*)(?:\[[^\]]*\])*)+"#,
    )
});
/// Quoted text that is not the key of an index.
static QUOTED: LazyLock<Regex> = LazyLock::new(|| regex(r#"(?<!\[)"(?:\\.|[^"\\])*""#));
/// One thing named and nothing done to it: an index picks an entry as it is, without arithmetic
/// or a condition.
static PLAIN: LazyLock<Regex> = LazyLock::new(|| {
    let word = r"[\p{L}\p{N}_-]";
    let keyed = format!(r#"(?:\.{word}+|\["[^"$\[\]]*"\])"#);
    regex(&format!(
        r#"^[A-Za-z_]{word}*(?:\.(?:[A-Za-z_]{word}*|\*|\p{{Nd}}+)|\[\s*(?:"[^"$\[\]]*"|\p{{Nd}}+|\*|each\.key|count\.index|(?:each\.value|(?:var|local){keyed}){keyed}*)\s*\])*$"#
    ))
});
static WHOLE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?s)^\$\{\s*(.*?)\s*\}$"));
static ONE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?s)^one\(\s*(.*?)\s*\)$"));

fn first<'t>(pattern: &Regex, text: &'t str) -> Option<&'t str> {
    Some(pattern.captures(text).ok()??.get(1)?.as_str())
}

/// A name or an `[index]` of a reference. The value of an index that is not a number or a quoted
/// text is null: any.
#[derive(Clone, PartialEq, Debug)]
pub struct Token {
    pub index: bool,
    pub value: Value,
}

impl Token {
    pub fn text(&self) -> String {
        crate::py::string(&self.value)
    }
}

pub fn tokens(reference: &str) -> Vec<Token> {
    TOKEN
        .captures_iter(reference)
        .filter_map(Result::ok)
        .filter_map(|c| {
            if let Some(name) = c.get(2) {
                return Some(Token {
                    index: false,
                    value: name.as_str().into(),
                });
            }
            let index = c.get(1)?.as_str();
            let value = if index.len() >= 2 && index.starts_with('"') {
                index[1..index.len() - 1].into()
            } else if !index.is_empty() && index.bytes().all(|b| b.is_ascii_digit()) {
                index.parse::<u64>().map_or(Value::Null, Value::from)
            } else {
                Value::Null
            };
            Some(Token { index: true, value })
        })
        .collect()
}

/// A plan lists `local.a.b` and also `local.a`: only the longest says what was meant.
pub fn most_specific(written: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let unique: Vec<&String> = written.iter().filter(|r| seen.insert(r.as_str())).collect();
    let mut ordered: Vec<&str> = unique.iter().map(|r| r.as_str()).collect();
    ordered.sort_unstable();
    // What starts with `r.` or `r[` stands together in order, at or after that text.
    let longer = |r: &str| {
        [".", "["].iter().any(|next| {
            let start = format!("{r}{next}");
            let at = ordered.partition_point(|o| *o < start.as_str());
            ordered.get(at).is_some_and(|o| o.starts_with(&start))
        })
    };
    unique
        .iter()
        .filter(|r| !longer(r))
        .map(|r| r.to_string())
        .collect()
}

/// The inside of each `${...}` of a string. `$${` is literal text.
fn expressions(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    while let Some(found) = text[start..].find("${") {
        let at = start + found;
        if text[..at].ends_with('$') {
            start = at + 2;
            continue;
        }
        let (mut depth, mut end) = (1usize, at + 2);
        for c in text[at + 2..].chars() {
            end += c.len_utf8();
            match c {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
            if depth == 0 {
                break;
            }
        }
        let last = text[at + 2..end]
            .chars()
            .next_back()
            .map_or(0, char::len_utf8);
        out.push(&text[at + 2..end - last]);
        start = end;
    }
    out
}

/// The dotted names a parsed local writes; text outside `${...}` and quoted text name nothing.
fn names_in(value: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > DEEPEST {
        return;
    }
    match value {
        Value::String(text) => {
            for inside in expressions(text) {
                // A quoted key of an index stays; any other quoted text is only looked into for
                // templates.
                let mut quoted = Vec::new();
                let mut bare = String::new();
                let mut last = 0;
                for m in QUOTED.find_iter(inside).filter_map(Result::ok) {
                    bare.push_str(&inside[last..m.start()]);
                    bare.push(' ');
                    quoted.push(m.as_str()[1..m.as_str().len() - 1].to_string());
                    last = m.end();
                }
                bare.push_str(&inside[last..]);
                out.extend(
                    NAME.find_iter(&bare)
                        .filter_map(Result::ok)
                        .map(|m| m.as_str().to_string()),
                );
                for text in quoted {
                    names_in(&Value::String(text), out, depth + 1);
                }
            }
        }
        Value::Object(map) => {
            for (key, inner) in map {
                if !key.starts_with("__") {
                    names_in(inner, out, depth + 1);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|i| names_in(i, out, depth + 1)),
        _ => {}
    }
}

/// The entries of a parsed map, their keys without quotes.
pub fn entries(value: &Value) -> Map<String, Value> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, _)| !k.starts_with("__"))
        .map(|(k, v)| (k.trim_matches('"').to_string(), v.clone()))
        .collect()
}

/// The parts of a parsed local that a path of names and keys picks: all of it where it cannot be
/// told.
fn within(value: &Value, path: &[Token]) -> Vec<Value> {
    let Some((step, rest)) = path.split_first() else {
        return vec![value.clone()];
    };
    let key = &step.value;
    match value {
        Value::Object(_) => {
            let held = entries(value);
            if key.is_null() {
                return held.values().flat_map(|each| within(each, rest)).collect();
            }
            match held.get(&crate::py::string(key)) {
                Some(entry) => within(entry, rest),
                None => vec![value.clone()],
            }
        }
        Value::Array(items) => {
            if let Some(at) = key.as_u64()
                && let Some(entry) = items.get(at as usize)
            {
                return within(entry, rest);
            }
            let next = if key.is_null() { rest } else { path };
            items.iter().flat_map(|each| within(each, next)).collect()
        }
        _ => vec![value.clone()],
    }
}

/// A resource block a reference stands for, its instance key, and the keys of the modules on the
/// way.
#[derive(Clone, PartialEq, Debug)]
pub struct Target {
    pub block: String,
    pub key: Option<Value>,
    pub keys: Vec<(String, Value)>,
}

/// The configuration of each module of a plan, and the locals of those whose `.tf` files can be
/// read.
pub struct Modules<'a> {
    pub calls: HashMap<String, (String, &'a Value)>,
    config: HashMap<String, &'a Value>,
    locals: HashMap<String, Map<String, Value>>,
    data: HashMap<String, &'a Value>,
    pub problems: Vec<String>,
    texts: HashMap<String, hcl::Texts>,
    steps: Cell<usize>,
    /// Set once the steps ran out: what was followed is then not all there is.
    spent: Cell<bool>,
}

impl<'a> Modules<'a> {
    pub fn new(plan: &'a Plan, tf_dir: Option<&Path>) -> Result<Modules<'a>, String> {
        let mut found = Modules {
            calls: HashMap::new(),
            config: HashMap::new(),
            locals: HashMap::new(),
            data: HashMap::new(),
            problems: Vec::new(),
            texts: HashMap::new(),
            steps: Cell::new(STEPS),
            spent: Cell::new(false),
        };
        // As Python's `Path("")`, which is the folder the command runs in.
        let root = tf_dir.map(|d| {
            if d.as_os_str().is_empty() {
                PathBuf::from(".")
            } else {
                d.into()
            }
        });
        let mut pending = vec![(String::new(), plan.configuration(), root)];
        while let Some((prefix, config, folder)) = pending.pop() {
            map(config, "a module")?;
            found.config.insert(prefix.clone(), config);
            for r in items(&config["resources"], "\"resources\"")? {
                if r["mode"] == "data"
                    && let Some(address) = r["address"].as_str()
                {
                    found.data.insert(format!("{prefix}{address}"), r);
                }
            }
            if let Some(folder) = &folder {
                let read = hcl::read(folder);
                found.problems.extend(read.problems);
                found.locals.insert(prefix.clone(), read.locals);
                found.texts.insert(prefix.clone(), read.texts);
            }
            for (name, call) in map(&config["module_calls"], "\"module_calls\"")?
                .into_iter()
                .flatten()
            {
                let child = format!("{prefix}module.{name}.");
                found.calls.insert(child.clone(), (prefix.clone(), call));
                let source = call["source"].as_str().unwrap_or_default();
                let inside = folder
                    .as_ref()
                    .filter(|_| source.starts_with("./") || source.starts_with("../"))
                    .map(|f| f.join(source));
                pending.push((child, &call["module"], inside));
            }
        }
        Ok(found)
    }

    /// The entries of the map a `local.` reference names, if it is one that was read.
    pub fn map_at(&self, prefix: &str, reference: &str) -> Option<Map<String, Value>> {
        let path = tokens(reference);
        if path.len() < 2 || path[0].text() != "local" {
            return None;
        }
        let local = self.locals.get(prefix)?.get(&path[1].text())?;
        match within(local, &path[2..]).as_slice() {
            [one @ Value::Object(_)] => Some(entries(one)),
            _ => None,
        }
    }

    /// Whether the `.tf` files write an argument of a resource ("type.name") as the name of one
    /// thing, all the way to a resource. None where they were not read.
    pub fn plainly(&self, prefix: &str, block: &str, argument: &str) -> Option<bool> {
        let body = self
            .texts
            .get(prefix)?
            .get(&("resource", block.to_string()))?;
        let value = body.get(argument).unwrap_or(&Value::Null);
        self.plain(prefix, value, &HashSet::new(), body.get("for_each"))
    }

    /// `plain` of what `each.value` holds, by what is looped over.
    fn looped(
        &self,
        prefix: &str,
        looped: Option<&Value>,
        path: &[Token],
        seen: &HashSet<(String, String)>,
    ) -> Option<bool> {
        let mut over = looped?.clone();
        if let Value::String(text) = &over {
            let whole = first(&WHOLE, text)?;
            if !PLAIN.is_match(whole).unwrap_or(false) {
                return None;
            }
            let names: Vec<String> = tokens(whole)
                .iter()
                .filter(|t| !t.index)
                .map(Token::text)
                .collect();
            if !["var", "local", "module"].contains(&names[0].as_str()) {
                return Some(true); // another resource's instances
            }
            if names[0] != "local" || names.len() != 2 {
                return None;
            }
            over = self.locals.get(prefix)?.get(&names[1])?.clone();
        }
        let list: Vec<Value> = match &over {
            Value::Object(_) => entries(&over).values().cloned().collect(),
            Value::Array(items) => items.clone(),
            _ => return None,
        };
        if list.is_empty() {
            return None;
        }
        let found: Vec<Option<bool>> = list
            .iter()
            .flat_map(|entry| within(entry, path))
            .map(|each| self.plain(prefix, &each, seen, None))
            .collect();
        all(&found)
    }

    fn plain(
        &self,
        prefix: &str,
        value: &Value,
        seen: &HashSet<(String, String)>,
        looped: Option<&Value>,
    ) -> Option<bool> {
        let mut value = value.as_str()?;
        if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
            value = &value[1..value.len() - 1];
        }
        if !value.contains("${") {
            return Some(true);
        }
        let Some(mut whole) = first(&WHOLE, value) else {
            return Some(false);
        };
        if let Some(only) = first(&ONE, whole) {
            whole = only; // the one instance there is, or none
        }
        if !PLAIN.is_match(whole).unwrap_or(false) {
            return Some(false);
        }
        let path = tokens(whole);
        let names: Vec<String> = path.iter().filter(|t| !t.index).map(Token::text).collect();
        let here = (prefix.to_string(), whole.to_string());
        if seen.contains(&here) || seen.len() >= DEEPEST || !self.step() {
            return None;
        }
        let mut seen = seen.clone();
        seen.insert(here);
        let second = names.get(1).map(String::as_str);
        let found: Vec<Option<bool>> = match names.first().map(String::as_str) {
            Some("each") if second == Some("value") => {
                return self.looped(prefix, looped, path.get(2..).unwrap_or_default(), &seen);
            }
            Some("var") => {
                let Some((parent, _)) = self.calls.get(prefix) else {
                    return Some(true);
                };
                let steps = tokens(prefix);
                let back = 1 + usize::from(prefix.ends_with("]."));
                let module = steps.get(steps.len().checked_sub(back)?)?.text();
                let body = self.texts.get(parent)?.get(&("module", module))?;
                return match body.get(second?) {
                    None => Some(true),
                    Some(written) => self.plain(parent, written, &seen, body.get("for_each")),
                };
            }
            Some("local") => {
                let local = self.locals.get(prefix)?.get(second?)?;
                within(local, path.get(2..).unwrap_or_default())
                    .iter()
                    .map(|each| self.plain(prefix, each, &seen, None))
                    .collect()
            }
            Some("module") if names.len() > 2 => {
                let child = format!("{prefix}module.{}.", names[1]);
                let body = self.texts.get(&child)?.get(&("output", names[2].clone()))?;
                let written = body.get("value").unwrap_or(&Value::Null);
                return self.plain(&child, written, &seen, None);
            }
            _ => return Some(true),
        };
        all(&found)
    }

    pub(super) fn step(&self) -> bool {
        let left = self.steps.get();
        self.steps.set(left.saturating_sub(1));
        if left == 0 {
            self.spent.set(true);
        }
        left > 0
    }

    /// An answer reached after the steps ran out is not to be used.
    pub fn check_spent(&self) -> Result<(), String> {
        if self.spent.get() {
            return Err("the plan's references are too many to follow".into());
        }
        Ok(())
    }

    /// What a reference written in the module `prefix` stands for. What cannot be followed is
    /// added to `lost`, by name alone.
    pub fn follow(
        &self,
        prefix: &str,
        reference: &str,
        lost: &mut BTreeSet<String>,
    ) -> Vec<Target> {
        let mut out = Vec::new();
        self.walk(prefix, reference, &mut HashSet::new(), lost, &mut out);
        out
    }

    fn walk(
        &self,
        prefix: &str,
        reference: &str,
        seen: &mut HashSet<(String, String)>,
        lost: &mut BTreeSet<String>,
        out: &mut Vec<Target>,
    ) {
        let here = (prefix.to_string(), reference.to_string());
        if seen.contains(&here) {
            return;
        }
        let path = tokens(reference);
        let names: Vec<String> = path.iter().filter(|t| !t.index).map(Token::text).collect();
        let plain = format!("{prefix}{}", names.join("."));
        if seen.len() >= DEEPEST || !self.step() {
            lost.insert(plain);
            return;
        }
        seen.insert(here.clone());
        self.steps_of(prefix, &path, &names, plain, seen, lost, out);
        seen.remove(&here);
    }

    #[allow(clippy::too_many_arguments)]
    fn steps_of(
        &self,
        prefix: &str,
        path: &[Token],
        names: &[String],
        plain: String,
        seen: &mut HashSet<(String, String)>,
        lost: &mut BTreeSet<String>,
        out: &mut Vec<Target>,
    ) {
        let indexed = || {
            path.get(2)
                .filter(|t| t.index && !t.value.is_null())
                .map(|t| t.value.clone())
        };
        match names.first().map(String::as_str) {
            Some("var") => {
                let Some((parent, call)) = self.calls.get(prefix) else {
                    return;
                };
                let Some(name) = names.get(1) else { return };
                let written = every_reference(&call["expressions"][name.as_str()]);
                for inner in most_specific(&written) {
                    if !inner.starts_with("each.") {
                        self.walk(parent, &inner, seen, lost, out);
                    } else if let Some(attribute) = inner.strip_prefix("each.value") {
                        // Of the module call: that attribute of every entry of what it loops
                        // over.
                        let module = tokens(prefix).last().map(Token::text).unwrap_or_default();
                        let loops = every_reference(&call["for_each_expression"]);
                        for looped in most_specific(&loops) {
                            let Some(keyed) = self.map_at(parent, &looped) else {
                                let inner = format!("{looped}[*]{attribute}");
                                self.walk(parent, &inner, seen, lost, out);
                                continue;
                            };
                            // A map read here: each module instance gets its own entry, marked
                            // as the reader's own.
                            for key in keyed.keys() {
                                let inner = format!("{looped}[\"{key}\"]{attribute}");
                                let start = out.len();
                                self.walk(parent, &inner, seen, lost, out);
                                for target in &mut out[start..] {
                                    target.keys.push((format!("<{module}"), key.clone().into()));
                                }
                            }
                        }
                    }
                }
            }
            Some("module") => {
                if names.len() < 3 {
                    lost.insert(plain);
                    return;
                }
                let child = format!("{prefix}module.{}.", names[1]);
                let Some(config) = self.config.get(&child) else {
                    return;
                };
                let output = &config["outputs"][names[2].as_str()];
                let key = indexed();
                for inner in most_specific(&every_reference(&output["expression"])) {
                    let start = out.len();
                    self.walk(&child, &inner, seen, lost, out);
                    if let Some(key) = &key {
                        for target in &mut out[start..] {
                            target.keys.push((names[1].clone(), key.clone()));
                        }
                    }
                }
            }
            Some("local") => {
                let local = names.get(1).and_then(|n| self.locals.get(prefix)?.get(n));
                let Some(local) = local else {
                    lost.insert(plain);
                    return;
                };
                for value in within(local, path.get(2..).unwrap_or_default()) {
                    let mut written = Vec::new();
                    names_in(&value, &mut written, 0);
                    for inner in most_specific(&written) {
                        self.walk(prefix, &inner, seen, lost, out);
                    }
                }
            }
            Some("data") => {
                let first = names[..names.len().min(3)].join(".");
                let block = format!("{prefix}{first}");
                let Some(source) = self.data.get(&block) else {
                    return;
                };
                // The document itself too: its statements are read where its text is not yet
                // known.
                if names.get(1).is_some_and(|n| n == "aws_iam_policy_document") {
                    out.push(Target {
                        block,
                        key: None,
                        keys: Vec::new(),
                    });
                }
                // A policy document's condition names what limits a statement, not what it is
                // granted on.
                let mut written = Vec::new();
                for (argument, expression) in
                    source["expressions"].as_object().into_iter().flatten()
                {
                    if argument != "condition" {
                        written.extend(every_reference(&without_condition(expression)));
                    }
                }
                for inner in most_specific(&written) {
                    self.walk(prefix, &inner, seen, lost, out);
                }
            }
            _ if names.len() > 1 => out.push(Target {
                block: format!("{prefix}{}.{}", names[0], names[1]),
                key: indexed(),
                keys: Vec::new(),
            }),
            _ => {}
        }
    }
}

fn without_condition(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(k, _)| *k != "condition")
                .map(|(k, v)| (k.clone(), without_condition(v)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(without_condition).collect()),
        other => other.clone(),
    }
}

/// `False` if any is, else unknown if any is, else `True`.
fn all(found: &[Option<bool>]) -> Option<bool> {
    if found.contains(&Some(false)) {
        Some(false)
    } else if found.contains(&None) {
        None
    } else {
        Some(true)
    }
}
