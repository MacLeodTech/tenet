//! The options of the commands that replace the Python tools: `--name value` and `--name=value`.

use std::collections::HashMap;

#[derive(Default)]
pub struct Args(HashMap<String, Vec<String>>);

impl Args {
    /// `valued` take a value, `flags` do not. Anything else is an error.
    pub fn parse(args: &[String], valued: &[&str], flags: &[&str]) -> Result<Args, String> {
        let mut found: HashMap<String, Vec<String>> = HashMap::new();
        let mut args = args.iter();
        while let Some(arg) = args.next() {
            let (name, given) = match arg.split_once('=') {
                Some((name, value)) if arg.starts_with("--") => (name, Some(value.to_string())),
                _ => (arg.as_str(), None),
            };
            let value = if flags.contains(&name) && given.is_none() {
                String::new()
            } else if valued.contains(&name) {
                let value = given.or_else(|| args.next().filter(|v| !v.starts_with("--")).cloned());
                value.ok_or_else(|| format!("{name} needs a value"))?
            } else {
                return Err(format!("unrecognized argument: {arg}"));
            };
            found.entry(name.to_string()).or_default().push(value);
        }
        Ok(Args(found))
    }

    pub fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    /// The value of an option; the last one given wins.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name)?.last().map(String::as_str)
    }

    /// Every value of an option that may be repeated.
    pub fn all(&self, name: &str) -> &[String] {
        self.0.get(name).map_or(&[], Vec::as_slice)
    }
}
