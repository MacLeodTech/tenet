//! The control library: `library.mjs`, with the library of this repository held inside the
//! program.

use super::js;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const RULE_WIDTH: &str = "SEC-FW-01";
/// The control whose findings are about one real firewall rule, which its waiver names.
pub const RULE_EXTRA: &str = "SEC-FW-02";

#[derive(Clone)]
pub struct Control {
    pub requirement_url: Value,
    pub config: Value,
    pub domain: String,
}

/// Where a requirement's schema is read from.
#[derive(Clone, Debug, PartialEq)]
pub enum Schema {
    File(PathBuf),
    BuiltIn(&'static str),
}

#[derive(Clone, Default)]
pub struct Library {
    /// In the order first added; a later directory replaces a control where it stands.
    pub controls: Vec<(String, Control)>,
    /// In the order written, so that the same entry is reported each time.
    pub url_map: Vec<(String, Schema)>,
    pub limits: Option<Value>,
    /// Where the design's blocks are, when it names them.
    pub blocks: Option<super::blocks::Blocks>,
}

macro_rules! inside {
    ($folder:literal: $($name:literal)*) => {
        &[$(($name, include_str!(concat!("../../../../controls/", $folder, "/", $name)))),*]
    };
}

const URL_MAP: &str = include_str!("../../../../controls/url-map.json");
/// In the order their names sort, as a directory is read.
const EXAMPLES: &[(&str, &str)] = inside!("examples":
    "sec-authn-01.control.json" "sec-data-01.control.json" "sec-expose-01.control.json"
    "sec-fw-01.control.json" "sec-fw-02.control.json" "sec-layer-01.control.json"
    "sec-log-01.control.json" "sec-net-01.control.json" "sec-pin-01.control.json"
    "sec-port-01.control.json" "sec-secret-01.control.json" "sec-tls-01.control.json"
    "sec-zone-01.control.json" "sec-zone-02.control.json" "sec-zone-03.control.json"
    "sec-zone-04.control.json");
const SCHEMAS: &[(&str, &str)] = inside!("schemas":
    "enforcement.defs.json" "sec-authn-01.requirement.json" "sec-data-01.requirement.json"
    "sec-expose-01.requirement.json" "sec-layer-01.requirement.json"
    "sec-log-01.requirement.json" "sec-net-01.requirement.json" "sec-pin-01.requirement.json"
    "sec-port-01.requirement.json" "sec-secret-01.requirement.json"
    "sec-tls-01.requirement.json" "sec-zone-01.requirement.json"
    "sec-zone-02.requirement.json" "sec-zone-03.requirement.json"
    "sec-zone-04.requirement.json");

/// The group names the sample, the starter and their patterns use.
const DOMAINS: [(&str, &str); 6] = [
    ("log", "audit"),
    ("tls", "transport"),
    ("secret", "secrets"),
    ("layer", "layering"),
    ("net", "network"),
    ("pin", "supply-chain"),
];

/// Other ids take their middle part.
fn domain_of(id: &str) -> String {
    let name = id.to_lowercase().replacen("sec-", "", 1);
    let name = name
        .rsplit_once('-')
        .map_or(name.as_str(), |(head, _)| head);
    DOMAINS
        .iter()
        .find(|(short, _)| *short == name)
        .map_or(name, |(_, long)| long)
        .to_string()
}

fn json(text: &str, name: &str) -> Result<Value, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|e| format!("{name} is not valid JSON: {e}"))?;
    Ok(js::normal(value))
}

fn read(file: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
    json(&text, &file.display().to_string())
}

impl Library {
    pub fn control(&self, id: &str) -> Option<&Control> {
        self.controls
            .iter()
            .find(|(own, _)| own == id)
            .map(|(_, control)| control)
    }

    pub fn schema(&self, url: &str) -> Option<&Schema> {
        let found = self.url_map.iter().find(|(own, _)| own == url);
        found.map(|(_, schema)| schema)
    }

    fn map_url(&mut self, url: &str, schema: Schema) {
        match self.url_map.iter_mut().find(|(own, _)| own == url) {
            Some(found) => found.1 = schema,
            None => self.url_map.push((url.to_string(), schema)),
        }
    }

    pub fn ids(&self) -> Vec<&str> {
        self.controls.iter().map(|(id, _)| id.as_str()).collect()
    }

    fn add(&mut self, mut example: Value, name: &str) -> Result<(), String> {
        let config = example.get_mut("config").map(Value::take);
        let Some(config @ Value::Object(_)) = config else {
            return Err(format!("{name}: a control needs \"config\""));
        };
        let Some(id) = config["control-id"].as_str().map(String::from) else {
            return Err(format!(
                "{name}: a control needs a \"control-id\" in its config, as text"
            ));
        };
        if id == RULE_WIDTH {
            // Settings for every firewall rule, not a control a part can carry.
            self.limits = Some(config);
            return Ok(());
        }
        if id == RULE_EXTRA {
            return Ok(());
        }
        let control = Control {
            requirement_url: example["requirement-url"].clone(),
            domain: domain_of(&id),
            config,
        };
        match self.controls.iter_mut().find(|(own, _)| *own == id) {
            Some(found) => found.1 = control,
            None => self.controls.push((id, control)),
        }
        Ok(())
    }

    /// The library of this repository.
    pub fn built_in() -> Library {
        let mut library = Library::default();
        let map = json(URL_MAP, "url-map.json").unwrap_or_default();
        for (url, path) in map.as_object().into_iter().flatten() {
            let name = path
                .as_str()
                .unwrap_or_default()
                .trim_start_matches("schemas/");
            if let Some((_, text)) = SCHEMAS.iter().find(|(own, _)| *own == name) {
                library.map_url(url, Schema::BuiltIn(text));
            }
        }
        for (name, text) in EXAMPLES {
            // A test holds these to the files of the repository.
            let added = json(text, name).and_then(|example| library.add(example, name));
            debug_assert!(added.is_ok(), "{added:?}");
        }
        library
    }

    /// Adds a folder that holds `url-map.json`, `schemas/` and `examples/`. Later folders win.
    pub fn extend(&mut self, folder: &Path) -> Result<(), String> {
        if !folder.is_dir() {
            return Err(format!("library {} is not a directory", folder.display()));
        }
        let map = folder.join("url-map.json");
        if map.exists() {
            for (url, path) in read(&map)?.as_object().into_iter().flatten() {
                let Some(path) = path.as_str() else {
                    return Err(format!("url-map.json: the entry for {url} must be a path"));
                };
                let file = folder.join(path);
                let file = std::path::absolute(&file).unwrap_or(file);
                self.map_url(url, Schema::File(file));
            }
        }
        let examples = folder.join("examples");
        if !examples.exists() {
            return Ok(());
        }
        let entries =
            std::fs::read_dir(&examples).map_err(|e| format!("{}: {e}", examples.display()))?;
        let mut names: Vec<String> = entries
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name.ends_with(".control.json"))
            .collect();
        names.sort();
        for name in names {
            self.add(read(&examples.join(&name))?, &name)?;
        }
        Ok(())
    }
}

pub fn load(folders: &[PathBuf]) -> Result<Library, String> {
    let mut library = Library::default();
    for folder in folders {
        library.extend(folder)?;
    }
    Ok(library)
}
