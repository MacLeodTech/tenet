//! `tools/add_control.py`: a control of the library, added to a part of an architecture.

use crate::py;
use serde_json::{Value, json};
use std::path::Path;

macro_rules! library {
    ($($name:literal)*) => {
        /// The control examples, built in: each file's name and what it holds.
        const LIBRARY: &[(&str, &str)] = &[$((
            concat!($name, ".control.json"),
            include_str!(concat!("../../../controls/examples/", $name, ".control.json")),
        )),*];
    };
}

library!(
    "sec-authn-01"
    "sec-data-01"
    "sec-expose-01"
    "sec-fw-01"
    "sec-fw-02"
    "sec-layer-01"
    "sec-log-01"
    "sec-net-01"
    "sec-pin-01"
    "sec-port-01"
    "sec-secret-01"
    "sec-tls-01"
    "sec-zone-01"
    "sec-zone-02"
    "sec-zone-03"
    "sec-zone-04"
);

pub struct Asked<'a> {
    pub arch: &'a str,
    pub element: &'a str,
    pub control: &'a str,
    pub domain: Option<&'a str>,
    /// A folder of examples in place of the built-in ones.
    pub examples: Option<&'a Path>,
}

/// The example of a control, or the names of those there are.
fn example(asked: &Asked) -> Result<String, String> {
    let file = format!("{}.control.json", asked.control.to_lowercase());
    let mut names: Vec<String> = match asked.examples {
        Some(folder) => {
            if let Ok(text) = std::fs::read_to_string(folder.join(&file)) {
                return Ok(text);
            }
            std::fs::read_dir(folder)
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.ends_with(".control.json"))
                .collect()
        }
        None => {
            if let Some((_, text)) = LIBRARY.iter().find(|(name, _)| *name == file) {
                return Ok((*text).to_string());
            }
            LIBRARY
                .iter()
                .map(|(name, _)| (*name).to_string())
                .collect()
        }
    };
    names.sort();
    let names: Vec<String> = names
        .iter()
        .map(|n| n.split('.').next().unwrap_or_default().to_uppercase())
        .collect();
    Err(format!(
        "unknown control {}; available: {}",
        asked.control,
        names.join(", ")
    ))
}

/// Whole numbers too long to be held, and `-0`, each replaced by a text that stands for it, and
/// what Python writes for them. The text must already be known to be valid JSON.
fn set_aside(text: &str) -> (String, Vec<String>) {
    let (mut out, mut numbers) = (String::new(), Vec::new());
    let (mut in_text, mut escaped) = (false, false);
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        let mut length = c.len_utf8();
        if in_text {
            in_text = escaped || c != '"';
            escaped = !escaped && c == '\\';
        } else if c == '"' {
            in_text = true;
        } else if c == '-' || c.is_ascii_digit() {
            length = rest
                .find(|c: char| !c.is_ascii_digit() && !"-+.eE".contains(c))
                .unwrap_or(rest.len());
            let number = &rest[..length];
            let changes = !number.contains(['.', 'e', 'E'])
                && (number == "-0"
                    || number.parse::<i64>().is_err() && number.parse::<u64>().is_err());
            if changes {
                out.push_str(&format!("\"\\ue000number {}\"", numbers.len()));
                numbers.push(if number == "-0" { "0" } else { number }.to_string());
                rest = &rest[length..];
                continue;
            }
        }
        out.push_str(&rest[..length]);
        rest = &rest[length..];
    }
    (out, numbers)
}

/// Writes the architecture again with the control on the element, and says what was added.
pub fn add(asked: &Asked) -> Result<String, String> {
    let snippet: Value = serde_json::from_str(&example(asked)?)
        .map_err(|e| format!("the example is not valid JSON: {e}"))?;
    let shown = asked.arch;
    let text = std::fs::read_to_string(shown).map_err(|e| format!("{shown}: {e}"))?;
    let invalid = |e: serde_json::Error| format!("{shown} is not valid JSON: {e}");
    serde_json::from_str::<Value>(&text).map_err(invalid)?;
    // Read again with the numbers that would change set aside, to be put back as written.
    let (text, numbers) = set_aside(&text);
    let mut design: Value = serde_json::from_str(&text).map_err(invalid)?;
    let lists = ["nodes", "relationships"];
    let found = lists.iter().find_map(|list| {
        let at = design[*list]
            .as_array()?
            .iter()
            .position(|e| e["unique-id"] == asked.element)?;
        Some((*list, at))
    });
    let Some((list, at)) = found else {
        return Err(format!(
            "no node or relationship '{}' in {shown}",
            asked.element
        ));
    };
    let control = asked.control;
    let domain = asked.domain.map_or_else(
        || {
            let name = control.to_lowercase().replace("sec-", "");
            name.rsplit_once('-')
                .map_or(name.as_str(), |(d, _)| d)
                .to_string()
        },
        str::to_string,
    );
    let wrong = || {
        format!(
            "the controls of '{}' are not as CALM writes them",
            asked.element
        )
    };
    let controls = design[list][at]
        .as_object_mut()
        .ok_or_else(wrong)?
        .entry("controls")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(wrong)?;
    controls
        .entry(domain.clone())
        .or_insert_with(
            || json!({"description": format!("{control} controls"), "requirements": []}),
        )
        .as_object_mut()
        .and_then(|d| d.get_mut("requirements"))
        .and_then(Value::as_array_mut)
        .ok_or_else(wrong)?
        .push(snippet);
    let mut written = py::dumps(&design, Some(2)) + "\n";
    for (i, number) in numbers.iter().enumerate() {
        written = written.replacen(&format!("\"\\ue000number {i}\""), number, 1);
    }
    // Python writes the line ends of the system.
    if cfg!(windows) {
        written = written.replace('\n', "\r\n");
    }
    std::fs::write(shown, written).map_err(|e| format!("{shown}: {e}"))?;
    Ok(format!(
        "added {control} to '{}' under controls.{domain}",
        asked.element
    ))
}
