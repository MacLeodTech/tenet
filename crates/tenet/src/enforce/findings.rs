//! What a run of the checks found, each with the line of text printed for it.

use super::Input;
use crate::py;
use serde_json::{Map, Value, json};

/// The reason a check of a plan gives when there is none.
pub const NO_PLAN: &str = "no --tfshow plan JSON given";

/// What a finding is about: a part, or the design as a whole.
#[derive(Clone, PartialEq, Debug)]
pub struct Element {
    pub kind: &'static str,
    pub id: Value,
}

impl Element {
    /// How a finding's text names it.
    pub fn named(&self) -> String {
        if py::truthy(&self.id) {
            format!("{} '{}'", self.kind, py::string(&self.id))
        } else {
            self.kind.to_string()
        }
    }
}

/// A control's id and a check's message are whatever the design holds.
#[derive(Clone, Copy)]
pub struct Subject<'a> {
    pub element: &'a Element,
    pub control: &'a Value,
    pub message: &'a Value,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Finding {
    pub text: String,
    pub json: Value,
}

#[derive(Default)]
pub struct Findings {
    pub violations: Vec<Finding>,
    pub unverified: Vec<Finding>,
    pub only: Option<Input>,
}

fn finding(
    severity: &str,
    unverified: bool,
    element: &Value,
    control: &Value,
    message: Value,
    place: (Value, Value),
) -> Value {
    let mut map = Map::new();
    map.insert("severity".into(), severity.into());
    if unverified {
        map.insert("unverified".into(), true.into());
    }
    map.insert("source".into(), "enforce".into());
    map.insert("element".into(), element.clone());
    map.insert("control".into(), control.clone());
    map.insert("message".into(), message);
    map.insert("file".into(), place.0);
    map.insert("line".into(), place.1);
    Value::Object(map)
}

fn nowhere() -> (Value, Value) {
    (Value::Null, Value::Null)
}

impl Findings {
    pub fn not_compared(&mut self, element: &Element, control: &Value, only: Input) {
        let message = format!(
            "not verified: no check of this control reads a {}",
            only.name()
        );
        self.unverified.push(Finding {
            text: format!(
                "NOT VERIFIED {} ({}): {message}",
                py::string(control),
                element.named()
            ),
            json: finding(
                "info",
                false,
                &element.id,
                control,
                message.into(),
                nowhere(),
            ),
        });
    }

    /// What was assumed while reading a file: said once, however many checks read it.
    pub fn assumed(&mut self, notes: &[String]) {
        for note in notes {
            let found = Finding {
                text: format!("NOTE {note}"),
                json: finding(
                    "info",
                    false,
                    &Value::Null,
                    &Value::Null,
                    json!(note),
                    nowhere(),
                ),
            };
            if !self.unverified.contains(&found) {
                self.unverified.push(found);
            }
        }
    }

    /// A check that could not be made, and why.
    fn open(&mut self, about: Subject, detail: &str) {
        let message = py::string(about.message);
        self.unverified.push(Finding {
            text: format!(
                "NOT VERIFIED {} ({}): {message}  [{detail}]",
                py::string(about.control),
                about.element.named()
            ),
            json: finding(
                "warning",
                true,
                &about.element.id,
                about.control,
                format!("{message} [{detail}]").into(),
                nowhere(),
            ),
        });
    }

    pub fn unchecked(&mut self, about: Subject, patterns: &Value) {
        let detail = format!("not verified: no files match {}", py::string(patterns));
        self.open(about, &detail);
    }

    pub fn skipped(&mut self, about: Subject, reason: &str) {
        self.open(about, &format!("not verified: {reason}"));
        // A Compose comparison takes no plan: saying so is right, failing --strict for it
        // would leave no way out.
        if self.only == Some(Input::Compose)
            && reason == NO_PLAN
            && let Some(last) = self.unverified.last_mut()
            && let Some(map) = last.json.as_object_mut()
        {
            map.shift_remove("unverified");
        }
    }

    pub fn add(&mut self, about: Subject, detail: &str) {
        self.violation(about, detail, nowhere());
    }

    /// A violation at a file, and at a line of it.
    pub fn add_at(&mut self, about: Subject, detail: &str, file: &str, line: Option<usize>) {
        let line = line.map_or(Value::Null, Value::from);
        self.violation(about, detail, (file.into(), line));
    }

    fn violation(&mut self, about: Subject, detail: &str, place: (Value, Value)) {
        let message = py::string(about.message);
        let head = format!(
            "VIOLATION {} ({}): {message}",
            py::string(about.control),
            about.element.named()
        );
        let (text, said) = if detail.is_empty() {
            (head, about.message.clone())
        } else {
            (
                format!("{head}  [{detail}]"),
                format!("{message} [{detail}]").into(),
            )
        };
        self.violations.push(Finding {
            text,
            json: finding(
                "error",
                false,
                &about.element.id,
                about.control,
                said,
                place,
            ),
        });
    }
}
