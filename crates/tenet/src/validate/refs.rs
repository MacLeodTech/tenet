//! CALM resolves each `$ref` in an architecture before its rules read it.

use super::Output;
use super::documents::Documents;
use super::walk::pointer;
use serde_json::Value;

/// The most values resolving may produce, so that references to references cannot run away.
const MOST: usize = 1_000_000;

struct Resolver<'a> {
    docs: &'a Documents,
    /// The references entered on the way here.
    entered: Vec<String>,
    made: usize,
    failed: Vec<Output>,
}

impl Resolver<'_> {
    fn fail(&mut self, path: &[String], message: String) {
        if !self.failed.iter().any(|o| o.message == message) {
            let mut at = path.to_vec();
            at.push("$ref".into());
            self.failed
                .push(Output::error("invalid-ref", message, pointer(&at)));
        }
    }

    fn walk(&mut self, value: &Value, root: &Value, path: &mut Vec<String>) -> Value {
        self.made += 1;
        if self.made > MOST {
            self.fail(path, "the references expand without end".into());
            return Value::Null;
        }
        if let Some(reference) = value.get("$ref").and_then(Value::as_str) {
            return self.follow(reference, value, root, path);
        }
        let mut into = |key: String, value: &Value| {
            path.push(key);
            let done = self.walk(value, root, path);
            path.pop();
            done
        };
        match value {
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(k, v)| (k.clone(), into(k.clone(), v)))
                    .collect(),
            ),
            Value::Array(list) => list
                .iter()
                .enumerate()
                .map(|(i, v)| into(i.to_string(), v))
                .collect(),
            _ => value.clone(),
        }
    }

    fn follow(
        &mut self,
        reference: &str,
        whole: &Value,
        root: &Value,
        path: &mut Vec<String>,
    ) -> Value {
        let (file, fragment) = reference.split_once('#').unwrap_or((reference, ""));
        let loaded = match file {
            "" => None,
            file => match self.docs.load(file) {
                Ok(found) => Some(found),
                Err(e) => {
                    self.fail(path, format!("UNKNOWN: {e}"));
                    return whole.clone();
                }
            },
        };
        let root = loaded.as_deref().unwrap_or(root);
        let fragment = percent_encoding::percent_decode_str(fragment).decode_utf8_lossy();
        let Some(target) = root.pointer(&fragment) else {
            self.fail(path, format!("'{reference}' does not exist"));
            return whole.clone();
        };
        // A reference back to one being resolved is left as it is.
        let key = format!("{file}#{fragment}");
        if self.entered.contains(&key) {
            return whole.clone();
        }
        self.entered.push(key);
        let done = self.walk(target, root, path);
        self.entered.pop();
        done
    }
}

/// The architecture with its references filled in, and those that lead nowhere.
pub fn resolve(arch: &Value, docs: &Documents) -> (Value, Vec<Output>) {
    let mut resolver = Resolver {
        docs,
        entered: Vec::new(),
        made: 0,
        failed: Vec::new(),
    };
    let done = resolver.walk(arch, arch, &mut Vec::new());
    (done, resolver.failed)
}
