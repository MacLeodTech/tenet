//! A Compose project as the Python tools see it: the files it includes merged the way
//! `docker compose` merges them, and the override files beside it. No env file is read.

use crate::py::{listed, truthy};
use crate::yaml11;
use fancy_regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

/// A file that cannot be compared. Never holds a line of the file: it may hold secrets.
#[derive(Debug)]
pub struct InputError(pub String);

fn refused<T>(why: String) -> Result<T, InputError> {
    Err(InputError(why))
}

/// Docker's own order. Without `-f` it also merges the override file beside the one it picks.
pub const NAMES: [&str; 4] = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
];

/// Services by name, networks by name, and what was assumed on the way.
pub struct Project {
    pub services: Map<String, Value>,
    pub networks: Map<String, Value>,
    pub notes: Vec<String>,
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// A file's name and text. Windows tools write a byte-order mark, and PowerShell's `>` UTF-16.
pub fn read(path: &Path) -> Result<(String, String), InputError> {
    let name = name_of(path);
    if name == ".env" || name.starts_with(".env.") || name.ends_with(".env") {
        return refused(format!("{name}: environment files are not read"));
    }
    let cannot = |kind: &str| InputError(format!("{name}: cannot be read ({kind})"));
    let data = std::fs::read(path).map_err(|e| {
        cannot(match e.kind() {
            ErrorKind::NotFound => "FileNotFoundError",
            ErrorKind::PermissionDenied => "PermissionError",
            ErrorKind::IsADirectory => "IsADirectoryError",
            _ => "OSError",
        })
    })?;
    let order: Option<fn([u8; 2]) -> u16> = match data.get(..2) {
        Some([0xff, 0xfe]) => Some(u16::from_le_bytes),
        Some([0xfe, 0xff]) => Some(u16::from_be_bytes),
        _ => None,
    };
    let text = match order {
        Some(unit) if data.len() % 2 == 0 => {
            let units: Vec<u16> = data[2..]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|p| unit(*p))
                .collect();
            String::from_utf16(&units).ok()
        }
        Some(_) => None,
        None => {
            let data = data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data);
            std::str::from_utf8(data).ok().map(str::to_string)
        }
    };
    let text = text.ok_or_else(|| cannot("UnicodeDecodeError"))?;
    Ok((name, text))
}

pub fn parse_yaml(text: &str, name: &str) -> Result<Value, InputError> {
    yaml11::load(text).map_err(|error| yaml_refused(&error, name))
}

/// What is said of a file that is not YAML: never a line or value of it.
pub fn yaml_refused(error: &yaml11::Error, name: &str) -> InputError {
    let at = error
        .line
        .map(|l| format!(" at line {l}"))
        .unwrap_or_default();
    if let Some(why) = &error.why {
        return InputError(format!("{name}: {why}{at}"));
    }
    // Compose's own tags, for taking a value out when files are merged.
    match error.tag.as_deref() {
        Some(tag @ ("!reset" | "!override")) => InputError(format!(
            "{name}: uses {tag}{at}, which is not read; compare the output of `docker compose config --no-interpolate` instead"
        )),
        _ => InputError(format!("{name}: not valid YAML{at}")),
    }
}

/// A value of a map that is true in Python, or nothing.
fn set<'a>(map: &'a Value, key: &str) -> Option<&'a Value> {
    map.get(key).filter(|v| truthy(v))
}

fn has(value: &Value, key: &str) -> bool {
    value.as_object().is_some_and(|m| m.contains_key(key))
}

/// A file that pulls in others cannot be read on its own.
fn refuse_composed(data: &Value, name: &str) -> Result<(), InputError> {
    let extends = data["services"]
        .as_object()
        .is_some_and(|services| services.values().any(|s| has(s, "extends")));
    if has(data, "include") || extends {
        return refused(format!(
            "{name}: uses include or extends; compare the output of `docker compose config --no-interpolate` instead"
        ));
    }
    Ok(())
}

/// `$$`, `${NAME}`, `${NAME:-default}`, `${NAME-default}`, `${NAME:?message}`, `${NAME?message}` and `$NAME`.
fn filled(path: &str, file: &str, notes: &mut Vec<String>) -> Result<String, InputError> {
    static VARIABLE: LazyLock<Regex> = LazyLock::new(|| {
        const NAME: &str = r"[A-Za-z_][\p{L}\p{N}_]*";
        Regex::new(&format!(
            r"\$(?:(\$)|\{{({NAME})(?:(:?[-?])([^{{}}$]*))?\}}|({NAME}))"
        ))
        .expect("a pattern of ours")
    });
    let mut out = String::new();
    let mut end = 0;
    for found in VARIABLE.captures_iter(path) {
        let Ok(found) = found else { break };
        let group = |i| found.get(i).map(|m| m.as_str());
        let whole = found.get(0).expect("a match");
        out.push_str(&path[end..whole.start()]);
        end = whole.end();
        if group(1).is_some() {
            out.push('$');
            continue;
        }
        let name = group(2).or(group(5)).unwrap_or_default();
        let (op, given) = (group(3).unwrap_or_default(), group(4).unwrap_or_default());
        let value = std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
        let empty = value.as_deref().is_none_or(str::is_empty);
        let missing = value.is_none() || (op.starts_with(':') && empty);
        if op.ends_with('-') && missing {
            notes.push(format!(
                "{file}: {name} is not set in the shell, so an include path used the default '{given}'; no .env file is read"
            ));
            out.push_str(given);
            continue;
        }
        match value.filter(|v| !v.is_empty()) {
            Some(value) => out.push_str(&value),
            None => {
                return refused(format!(
                    "{file}: an include path needs {name}; set it in the shell, for example {name}=<folder>"
                ));
            }
        }
    }
    out.push_str(&path[end..]);
    if out.contains("${") {
        return refused(format!(
            "{file}: an include path holds a variable that cannot be read"
        ));
    }
    Ok(out)
}

/// The same port or volume named by two files is one.
fn once(values: Vec<Value>) -> Value {
    let mut kept: Vec<Value> = Vec::new();
    for value in values {
        if !kept.contains(&value) {
            kept.push(value);
        }
    }
    Value::Array(kept)
}

/// The names of a list, or of a map.
fn names(value: Option<&Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::Object(map)) => map.keys().map(|k| Value::from(k.clone())).collect(),
        _ => Vec::new(),
    }
}

/// What a file says: an empty value there erases nothing.
fn stated(value: Option<&Value>) -> Map<String, Value> {
    let mut map = value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    map.retain(|_, v| !v.is_null());
    map
}

fn add_networks(networks: &mut Map<String, Value>, more: &Map<String, Value>) {
    for (name, spec) in more {
        let mut both = networks
            .get(name)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        both.extend(stated(Some(spec)));
        networks.insert(name.clone(), Value::Object(both));
    }
}

#[derive(Default)]
struct Document {
    services: Map<String, Value>,
    networks: Map<String, Value>,
}

/// Two documents: `high` wins for a single value; networks, ports and volumes add up.
fn merge(low: Document, high: Document) -> Document {
    let mut services = low.services;
    for (name, over) in &high.services {
        let base = services
            .get(name)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let mut both = base.clone();
        both.extend(stated(Some(over)));
        for key in ["ports", "volumes"] {
            if base.contains_key(key) || has(over, key) {
                let mut all = listed(base.get(key));
                all.extend(listed(over.get(key)));
                both.insert(key.into(), once(all));
            }
        }
        if base.contains_key("networks") || has(over, "networks") {
            let mut all = names(base.get("networks"));
            all.extend(names(over.get("networks")));
            both.insert("networks".into(), once(all));
        }
        services.insert(name.clone(), Value::Object(both));
    }
    let mut networks = low.networks;
    add_networks(&mut networks, &high.networks);
    Document { services, networks }
}

/// A service names its networks in a list or a map.
fn named_networks<'a>(
    services: impl Iterator<Item = &'a Value>,
    file: &str,
) -> Result<(), InputError> {
    for service in services {
        let given = &service["networks"];
        let named = given.is_null()
            || given.is_object()
            || given
                .as_array()
                .is_some_and(|l| l.iter().all(Value::is_string));
        if !named {
            return refused(format!(
                "{file}: a service's networks is not a list or a map of names"
            ));
        }
    }
    Ok(())
}

/// A map whose values are maps or nothing, or nothing at all.
fn maps(value: Option<&Value>) -> Option<Map<String, Value>> {
    match value.filter(|v| truthy(v)) {
        None => Some(Map::new()),
        Some(Value::Object(map)) => map
            .values()
            .all(|v| v.is_null() || v.is_object())
            .then(|| map.clone()),
        Some(_) => None,
    }
}

/// The services and networks of one parsed file, refused when it is not a Compose file.
fn document(data: &Value, file: &str) -> Result<Document, InputError> {
    let not = || InputError(format!("{file}: not a Compose file"));
    if !data.is_object() {
        return Err(not());
    }
    let services = maps(data.get("services")).ok_or_else(not)?;
    let networks = maps(data.get("networks")).ok_or_else(not)?;
    if services.values().any(|s| has(s, "extends")) {
        return refused(format!(
            "{file}: uses extends; compare the output of `docker compose config --no-interpolate` instead"
        ));
    }
    named_networks(services.values(), file)?;
    Ok(Document { services, networks })
}

/// The path with `.` and `..` taken as written, as `docker compose` joins them.
fn normal(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            part => out.push(part),
        }
    }
    out
}

fn real(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Most files one project includes, however they name each other.
const MOST_INCLUDES: usize = 10_000;

struct Includes {
    notes: Vec<String>,
    read: usize,
}

impl Includes {
    /// What a file includes, with its own content on top. Its paths are relative to `base`.
    fn whole(
        &mut self,
        name: &str,
        data: &Value,
        base: &Path,
        chain: &HashSet<PathBuf>,
    ) -> Result<Document, InputError> {
        let mut result = Document::default();
        for entry in listed(data.get("include")) {
            let entry = if entry.is_object() {
                entry
            } else {
                json!({ "path": entry })
            };
            let paths = listed(entry.get("path"));
            let directory = &entry["project_directory"];
            let readable = !paths.is_empty()
                && paths.iter().all(Value::is_string)
                && (directory.is_null() || directory.is_string());
            if !readable {
                return refused(format!("{name}: an include entry that cannot be read"));
            }
            // Every file of one entry shares a folder: the one given, or that of the first file.
            let mut folder = match set(&entry, "project_directory").and_then(Value::as_str) {
                Some(given) => Some(normal(&base.join(filled(given, name, &mut self.notes)?))),
                None => None,
            };
            let mut group = Document::default();
            for written in paths.iter().filter_map(Value::as_str) {
                let value = filled(written, name, &mut self.notes)?;
                if value.contains("://") || value.starts_with("git@") {
                    return refused(format!("{name}: remote includes are not read"));
                }
                let target = normal(&base.join(value));
                let folder = folder
                    .get_or_insert_with(|| target.parent().unwrap_or(base).to_path_buf())
                    .clone();
                let found = real(&target);
                if chain.contains(&found) {
                    continue;
                }
                if !target.is_file() {
                    return refused(format!(
                        "{written}: included by {name}, but there is no such file"
                    ));
                }
                self.read += 1;
                if self.read > MOST_INCLUDES || chain.len() > 100 {
                    return refused(format!("{name}: includes too many files"));
                }
                let (file, text) = read(&target)?;
                let data = parse_yaml(&text, &file)?;
                let mut chain = chain.clone();
                chain.insert(found);
                group = merge(group, self.whole(written, &data, &folder, &chain)?);
            }
            // An earlier include wins over a later one.
            result = merge(group, result);
        }
        Ok(merge(result, document(data, name)?))
    }
}

/// The Compose project at `path`: its own services and networks, and those of what it includes.
pub fn load(path: &Path) -> Result<Project, InputError> {
    let (name, text) = read(path)?;
    let data = parse_yaml(&text, &name)?;
    let root = normal(&std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf()));
    let mut includes = Includes {
        notes: Vec::new(),
        read: 0,
    };
    let whole = includes.whole(
        &name_of(&root),
        &data,
        root.parent().unwrap_or(&root),
        &HashSet::from([real(&root)]),
    )?;
    if whole.services.is_empty() {
        return refused(format!("{name}: not a Compose file with services"));
    }
    let mut notes: Vec<String> = Vec::new();
    for note in includes.notes {
        if !notes.contains(&note) {
            notes.push(note);
        }
    }
    Ok(Project {
        services: whole.services,
        networks: whole.networks,
        notes,
    })
}

/// The file's name, and the project as `docker compose` would see it; none if the file is absent.
pub fn project(repo: &Path, named: Option<&str>) -> Result<(String, Option<Project>), InputError> {
    let name = named.unwrap_or_else(|| {
        NAMES
            .iter()
            .find(|n| repo.join(n).exists())
            .unwrap_or(&NAMES[0])
    });
    if !repo.join(name).exists() {
        return Ok((name.to_string(), None));
    }
    let loaded = load(&repo.join(name))?;
    let mut services = loaded.services;
    for service in services.values_mut() {
        if !truthy(service) {
            *service = json!({});
        }
    }
    let mut networks = Map::new();
    let merge_networks =
        |networks: &mut Map<String, Value>, found: Option<&Value>, file: &str| match maps(found) {
            Some(found) => {
                add_networks(networks, &found);
                Ok(())
            }
            None => refused(format!("{file}: not a Compose file")),
        };
    merge_networks(&mut networks, Some(&Value::Object(loaded.networks)), name)?;
    let others = if named.is_some() { &[][..] } else { &NAMES };
    for other in others {
        let path = repo.join(other.replace("compose.", "compose.override."));
        if !path.exists() {
            continue;
        }
        let file = name_of(&path);
        let over = parse_yaml(&read(&path)?.1, &file)?;
        let not = || InputError(format!("{file}: not a Compose file"));
        let given = match &over {
            over if !truthy(over) => Map::new(),
            Value::Object(_) => maps(over.get("services")).ok_or_else(not)?,
            _ => return Err(not()),
        };
        refuse_composed(&over, &file)?;
        named_networks(given.values(), &file)?;
        merge_networks(&mut networks, over.get("networks"), &file)?;
        for (service, more) in &given {
            let base = services
                .get(service)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let more = stated(Some(more));
            let mut merged = base.clone();
            merged.extend(more.clone());
            for key in ["ports", "volumes"] {
                let mut all = listed(base.get(key));
                all.extend(listed(more.get(key)));
                merged.insert(key.into(), Value::Array(all));
            }
            let mut all = names(base.get("networks"));
            all.extend(names(more.get("networks")));
            merged.insert("networks".into(), Value::Array(all));
            services.insert(service.clone(), Value::Object(merged));
        }
    }
    let project = Project {
        services,
        networks,
        notes: loaded.notes,
    };
    Ok((name.to_string(), Some(project)))
}
