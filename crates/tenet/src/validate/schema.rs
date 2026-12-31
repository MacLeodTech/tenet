//! JSON Schema 2020-12, reporting errors as Ajv does (the library inside `calm validate`): the
//! same paths, the same words, and the same errors from inside `anyOf`, `oneOf` and `contains`.
//! A keyword Ajv would act on and this does not is refused, never skipped.

use super::documents::Documents;
use super::formats;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::rc::Rc;

const META: &str = "https://json-schema.org/draft/2020-12/schema";
const DEEPEST: usize = 200;

#[derive(Debug, Clone)]
pub struct Error {
    /// A JSON pointer into the instance.
    pub path: String,
    /// Ajv's message.
    pub message: String,
    /// The value a `const` or `enum` wanted, which CALM adds to the message in some places.
    pub expected: Option<String>,
}

/// What `instance` breaks in `schema`. `Err` is a schema that cannot be used at all.
pub fn errors(schema: &Value, instance: &Value, docs: &Documents) -> Result<Vec<Error>, String> {
    docs.register(schema);
    if schema.get("$id").is_some_and(|id| !id.is_string()) {
        return Err("id.replace is not a function".into());
    }
    // As Ajv does, a schema is first held to its own meta schema.
    let meta_id = schema["$schema"]
        .as_str()
        .unwrap_or(META)
        .trim_end_matches('#');
    let meta = docs
        .load(meta_id)
        .map_err(|_| format!("no schema with key or ref \"{meta_id}\""))?;
    let mut checker = Evaluator::new(docs);
    checker.formats = false;
    let wrong = checker.run(&meta, meta_id, schema)?;
    if !wrong.is_empty() {
        let list: Vec<String> = wrong
            .iter()
            .map(|e| format!("data{} {}", e.path, e.message))
            .collect();
        return Err(format!("schema is invalid: {}", list.join(", ")));
    }
    let base = schema["$id"].as_str().unwrap_or("");
    check_references(schema, base, schema, docs, &mut HashSet::new())?;
    Evaluator::new(docs).run(schema, base, instance)
}

/// Ajv compiles a whole schema before using it, so a reference that leads nowhere, or a keyword
/// it refuses, is an error even in a part the instance never reaches.
fn check_references(
    schema: &Value,
    base: &str,
    root: &Value,
    docs: &Documents,
    seen: &mut HashSet<String>,
) -> Result<(), String> {
    let map = match schema {
        Value::Object(map) => map,
        Value::Array(list) => {
            for value in list {
                check_references(value, base, root, docs, seen)?;
            }
            return Ok(());
        }
        _ => return Ok(()),
    };
    if map.contains_key("id") {
        return Err("NOT SUPPORTED: keyword \"id\", use \"$id\" for schema ID".into());
    }
    for keyword in ["$recursiveRef", "$async"] {
        if map.contains_key(keyword) {
            return Err(format!("\"{keyword}\" is not supported by tenet"));
        }
    }
    let inner = map
        .get("$id")
        .and_then(Value::as_str)
        .map(|id| resolve(base, id));
    let base = inner.as_deref().unwrap_or(base);
    let root = if inner.is_some() { schema } else { root };
    for (key, value) in map {
        match key.as_str() {
            "$ref" => {
                if let Some(reference) = value.as_str() {
                    let url = resolve(base, reference);
                    if seen.insert(url.clone()) {
                        let (target, target_base, target_root) = follow(&url, base, root, docs)?;
                        check_references(&target, &target_base, &target_root, docs, seen)?;
                    }
                }
            }
            // The keys of these are names, not keywords.
            "properties" | "patternProperties" | "$defs" | "definitions" | "dependentSchemas"
            | "dependencies" => {
                for value in value.as_object().into_iter().flat_map(Map::values) {
                    check_references(value, base, root, docs, seen)?;
                }
            }
            "const" | "enum" | "examples" | "default" => {}
            _ => check_references(value, base, root, docs, seen)?,
        }
    }
    Ok(())
}

/// A reference resolved against the schema's own address.
fn resolve(base: &str, reference: &str) -> String {
    if reference.contains("://") || reference.starts_with("urn:") {
        return reference.to_string();
    }
    let document = base.split('#').next().unwrap_or("");
    if reference.starts_with('#') {
        return format!("{document}{reference}");
    }
    if reference.starts_with('/') || !document.contains("://") {
        return reference.to_string();
    }
    let folder = document.rfind('/').map_or("", |at| &document[..=at]);
    format!("{folder}{reference}")
}

/// The schema a resolved reference names, with its address and the document holding it.
fn follow(
    url: &str,
    base: &str,
    root: &Value,
    docs: &Documents,
) -> Result<(Rc<Value>, String, Rc<Value>), String> {
    let (document, fragment) = url.split_once('#').unwrap_or((url, ""));
    // As Ajv words it where it compiles with `compileAsync`, as CALM always does.
    let missing = || format!("AnySchema {document} is loaded but {url} cannot be resolved");
    let whole = if document.is_empty() || document == base.split('#').next().unwrap_or("") {
        Rc::new(root.clone())
    } else {
        let load = if document.starts_with("https://json-schema.org/") {
            docs.load(document)
        } else {
            docs.load_schema(document)
        };
        load.map_err(|_| {
            format!("Schema with ID '{document}' could not be found in the schema directory.")
        })?
    };
    let fragment = percent_encoding::percent_decode_str(fragment).decode_utf8_lossy();
    let target = if fragment.is_empty() {
        Some(&*whole)
    } else if fragment.starts_with('/') {
        whole.pointer(&fragment)
    } else {
        anchored(&whole, &fragment)
    };
    let target = Rc::new(target.ok_or_else(missing)?.clone());
    let address = if document.is_empty() {
        base.to_string()
    } else {
        document.to_string()
    };
    Ok((target, address, whole))
}

fn anchored<'a>(schema: &'a Value, name: &str) -> Option<&'a Value> {
    match schema {
        Value::Object(map) => {
            let is = |key| map.get(key).and_then(Value::as_str) == Some(name);
            if is("$anchor") || is("$dynamicAnchor") {
                return Some(schema);
            }
            // A schema with an `$id` of its own has its own anchors.
            map.values()
                .filter(|v| v.get("$id").is_none())
                .find_map(|v| anchored(v, name))
        }
        Value::Array(list) => list.iter().find_map(|v| anchored(v, name)),
        _ => None,
    }
}

/// The properties and items a schema has looked at, which `unevaluated*` leave alone.
#[derive(Default)]
struct Seen {
    all_properties: bool,
    properties: HashSet<String>,
    all_items: bool,
    /// How many items from the start.
    items: usize,
}

impl Seen {
    fn add(&mut self, other: Seen) {
        self.all_properties |= other.all_properties;
        self.properties.extend(other.properties);
        self.all_items |= other.all_items;
        self.items = self.items.max(other.items);
    }
}

struct Evaluator<'a> {
    docs: &'a Documents,
    errors: Vec<Error>,
    /// The documents entered on the way here, outermost first, for `$dynamicRef`.
    scope: Vec<(String, Rc<Value>)>,
    depth: usize,
    /// Whether `format` is checked.
    formats: bool,
}

/// A JavaScript `JSON.stringify`, which writes a whole number without a decimal point.
fn written(value: &Value) -> String {
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f) if n.is_f64() && f.fract() == 0.0 && f.abs() < 1e15 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        Value::Array(list) => format!(
            "[{}]",
            list.iter().map(written).collect::<Vec<_>>().join(",")
        ),
        Value::Object(map) => format!(
            "{{{}}}",
            map.iter()
                .map(|(k, v)| format!("{}:{}", Value::String(k.clone()), written(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => value.to_string(),
    }
}

fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && a.iter().all(|(k, v)| b.get(k).is_some_and(|w| equal(v, w)))
        }
        _ => a == b,
    }
}

/// The two equal items Ajv names, in the order it names them. It searches from the end, and
/// names them the other way round where the items are all single values.
fn identical(map: &Map<String, Value>, list: &[Value]) -> Option<(usize, usize)> {
    let types = &map
        .get("items")
        .map_or(&Value::Null, |items| &items["type"]);
    let kinds: Vec<&str> = match types {
        Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
        one => one.as_str().into_iter().collect(),
    };
    let single = !kinds.is_empty() && !kinds.iter().any(|k| *k == "object" || *k == "array");
    if single {
        (0..list.len()).rev().find_map(|i| {
            (i + 1..list.len())
                .find(|j| equal(&list[i], &list[*j]))
                .map(|j| (j, i))
        })
    } else {
        (1..list.len()).rev().find_map(|i| {
            (0..i)
                .rev()
                .find(|j| equal(&list[i], &list[*j]))
                .map(|j| (j, i))
        })
    }
}

fn is_type(value: &Value, name: &str) -> bool {
    match name {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|f| f.fract() == 0.0),
        _ => false,
    }
}

/// A pattern as JavaScript reads it with its `u` flag, which is how Ajv and CALM use one.
pub fn javascript_regex(pattern: &str) -> Result<regress::Regex, String> {
    regress::Regex::with_flags(pattern, "u")
        .map_err(|e| format!("Invalid regular expression: /{pattern}/u: {e}"))
}

fn matches(pattern: &str, text: &str) -> Result<bool, String> {
    Ok(javascript_regex(pattern)?.find(text).is_some())
}

fn escaped(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

impl<'a> Evaluator<'a> {
    fn new(docs: &'a Documents) -> Self {
        Evaluator {
            docs,
            errors: Vec::new(),
            scope: Vec::new(),
            depth: 0,
            formats: true,
        }
    }

    fn run(mut self, schema: &Value, base: &str, instance: &Value) -> Result<Vec<Error>, String> {
        self.scope.push((base.to_string(), Rc::new(schema.clone())));
        self.check(schema, base, &Rc::new(schema.clone()), instance, "")?;
        Ok(self.errors)
    }

    fn fail(&mut self, path: &str, message: impl Into<String>) {
        self.errors.push(Error {
            path: path.to_string(),
            message: message.into(),
            expected: None,
        });
    }

    fn fail_expecting(&mut self, path: &str, message: &str, expected: String) {
        let (path, message) = (path.to_string(), message.to_string());
        self.errors.push(Error {
            path,
            message,
            expected: Some(expected),
        });
    }

    /// What the schema looked at, if the instance passes; its errors stay only if it does not.
    fn try_schema(
        &mut self,
        schema: &Value,
        base: &str,
        root: &Rc<Value>,
        instance: &Value,
        path: &str,
    ) -> Result<Option<Seen>, String> {
        let before = self.errors.len();
        let seen = self.check(schema, base, root, instance, path)?;
        Ok((self.errors.len() == before).then_some(seen))
    }

    fn check(
        &mut self,
        schema: &Value,
        base: &str,
        root: &Rc<Value>,
        instance: &Value,
        path: &str,
    ) -> Result<Seen, String> {
        let map = match schema {
            Value::Bool(true) => return Ok(Seen::default()),
            Value::Bool(false) => {
                self.fail(path, "boolean schema is false");
                return Ok(Seen::default());
            }
            Value::Object(map) => map,
            _ => return Err("schema must be object or boolean".into()),
        };
        self.depth += 1;
        if self.depth > DEEPEST {
            return Err("the schema refers to itself without end".into());
        }
        let own_base = map
            .get("$id")
            .and_then(Value::as_str)
            .map(|id| resolve(base, id));
        let own_root = own_base.as_ref().map(|_| Rc::new(schema.clone()));
        let base = own_base.as_deref().unwrap_or(base);
        let root = own_root.as_ref().unwrap_or(root);
        if own_base.is_some() {
            self.scope.push((base.to_string(), root.clone()));
        }

        let result = self.keywords(map, base, root, instance, path);

        if own_base.is_some() {
            self.scope.pop();
        }
        self.depth -= 1;
        result
    }

    fn reference(
        &mut self,
        url: &str,
        base: &str,
        root: &Rc<Value>,
        instance: &Value,
        path: &str,
    ) -> Result<Seen, String> {
        let (target, address, whole) = follow(url, base, root, self.docs)?;
        self.scope.push((address.clone(), whole.clone()));
        let result = self.check(&target, &address, &whole, instance, path);
        self.scope.pop();
        result
    }

    fn keywords(
        &mut self,
        map: &Map<String, Value>,
        base: &str,
        root: &Rc<Value>,
        instance: &Value,
        path: &str,
    ) -> Result<Seen, String> {
        let mut seen = Seen::default();
        if let Some(kind) = map.get("type") {
            let names: Vec<&str> = match kind {
                Value::Array(list) => list.iter().filter_map(Value::as_str).collect(),
                _ => kind.as_str().into_iter().collect(),
            };
            let nullable = map.get("nullable") == Some(&Value::Bool(true)) && instance.is_null();
            if !nullable && !names.iter().any(|name| is_type(instance, name)) {
                self.fail(path, format!("must be {}", names.join(",")));
            }
        }
        if let Some(name) = map.get("$dynamicRef").and_then(Value::as_str) {
            let anchor = name.trim_start_matches('#');
            let outermost = self.scope.iter().find_map(|(address, document)| {
                (document["$dynamicAnchor"].as_str() == Some(anchor))
                    .then(|| (address.clone(), document.clone()))
            });
            match outermost {
                Some((address, document)) => {
                    seen.add(self.check(&document, &address, &document, instance, path)?)
                }
                None => {
                    seen.add(self.reference(&resolve(base, name), base, root, instance, path)?)
                }
            }
        }
        if let Some(reference) = map.get("$ref").and_then(Value::as_str) {
            seen.add(self.reference(&resolve(base, reference), base, root, instance, path)?);
        }
        if let Some(expected) = map.get("const")
            && !equal(expected, instance)
        {
            let expected = format!("expected {}", written(expected));
            self.fail_expecting(path, "must be equal to constant", expected);
        }
        if let Some(Value::Array(allowed)) = map.get("enum")
            && !allowed.iter().any(|a| equal(a, instance))
        {
            let expected = format!("expected one of {}", written(&map["enum"]));
            self.fail_expecting(path, "must be equal to one of the allowed values", expected);
        }
        if let Some(not) = map.get("not") {
            let before = self.errors.len();
            let passed = self.try_schema(not, base, root, instance, path)?.is_some();
            self.errors.truncate(before);
            if passed {
                self.fail(path, "must NOT be valid");
            }
        }
        if let Some(Value::Array(choices)) = map.get("anyOf") {
            let before = self.errors.len();
            let mut any = false;
            for choice in choices {
                if let Some(looked) = self.try_schema(choice, base, root, instance, path)? {
                    any = true;
                    seen.add(looked);
                }
            }
            if any {
                self.errors.truncate(before);
            } else {
                self.fail(path, "must match a schema in anyOf");
            }
        }
        if let Some(Value::Array(choices)) = map.get("oneOf") {
            let before = self.errors.len();
            let mut passing = 0;
            for choice in choices {
                if let Some(looked) = self.try_schema(choice, base, root, instance, path)? {
                    passing += 1;
                    seen.add(looked);
                }
                if passing > 1 {
                    break;
                }
            }
            if passing == 1 {
                self.errors.truncate(before);
            } else {
                self.fail(path, "must match exactly one schema in oneOf");
            }
        }
        if let Some(Value::Array(all)) = map.get("allOf") {
            for part in all {
                seen.add(self.check(part, base, root, instance, path)?);
            }
        }
        if let Some(condition) = map.get("if") {
            let before = self.errors.len();
            let met = self.try_schema(condition, base, root, instance, path)?;
            self.errors.truncate(before);
            let (name, branch) = match met {
                Some(looked) => {
                    seen.add(looked);
                    ("then", map.get("then"))
                }
                None => ("else", map.get("else")),
            };
            if let Some(branch) = branch {
                match self.try_schema(branch, base, root, instance, path)? {
                    Some(looked) => seen.add(looked),
                    None => self.fail(path, format!("must match \"{name}\" schema")),
                }
            }
        }
        match instance {
            Value::Number(_) => self.number(map, instance, path),
            Value::String(text) => self.string(map, text, path)?,
            Value::Array(list) => self.array(map, base, root, list, path, &mut seen)?,
            Value::Object(object) => {
                self.object(map, base, root, instance, object, path, &mut seen)?
            }
            _ => {}
        }
        if self.formats
            && let Some(format) = map.get("format").and_then(Value::as_str)
        {
            let holds = match instance {
                Value::String(text) => formats::string(format, text),
                Value::Number(_) => formats::numeric(format, instance),
                _ => true,
            };
            if !holds {
                self.fail(path, format!("must match format \"{format}\""));
            }
        }
        self.format_limits(map, instance, path)?;
        match instance {
            Value::Array(list) => self.unevaluated_items(map, base, root, list, path, &mut seen)?,
            Value::Object(object) => {
                self.unevaluated_properties(map, base, root, object, path, &mut seen)?
            }
            _ => {}
        }
        Ok(seen)
    }

    fn format_limits(
        &mut self,
        map: &Map<String, Value>,
        instance: &Value,
        path: &str,
    ) -> Result<(), String> {
        use std::cmp::Ordering::{Equal, Greater, Less};
        let limits: [(&str, &str, &[std::cmp::Ordering]); 4] = [
            ("formatMinimum", ">=", &[Greater, Equal]),
            ("formatMaximum", "<=", &[Less, Equal]),
            ("formatExclusiveMinimum", ">", &[Greater]),
            ("formatExclusiveMaximum", "<", &[Less]),
        ];
        for (key, sign, allowed) in limits {
            let Some(limit) = map.get(key) else { continue };
            let format = map.get("format").and_then(Value::as_str);
            let (Some(format), Some(limit)) = (format, limit.as_str()) else {
                return Err(format!("\"{key}\" needs a \"format\" and a string"));
            };
            if let Value::String(text) = instance
                && formats::compare(format, text, limit).is_some_and(|o| !allowed.contains(&o))
            {
                self.fail(path, format!("should be {sign} {limit}"));
            }
        }
        Ok(())
    }

    fn unevaluated_items(
        &mut self,
        map: &Map<String, Value>,
        base: &str,
        root: &Rc<Value>,
        list: &[Value],
        path: &str,
        seen: &mut Seen,
    ) -> Result<(), String> {
        let Some(schema) = map.get("unevaluatedItems") else {
            return Ok(());
        };
        if !seen.all_items && list.len() > seen.items {
            if schema == &Value::Bool(false) {
                let message = format!("must NOT have more than {} items", seen.items);
                self.fail(path, message);
            } else {
                for (i, item) in list.iter().enumerate().skip(seen.items) {
                    self.check(schema, base, root, item, &format!("{path}/{i}"))?;
                }
            }
        }
        seen.all_items = true;
        Ok(())
    }

    fn unevaluated_properties(
        &mut self,
        map: &Map<String, Value>,
        base: &str,
        root: &Rc<Value>,
        object: &Map<String, Value>,
        path: &str,
        seen: &mut Seen,
    ) -> Result<(), String> {
        let Some(schema) = map.get("unevaluatedProperties") else {
            return Ok(());
        };
        for (key, value) in object {
            if seen.all_properties || seen.properties.contains(key) {
                continue;
            }
            if schema == &Value::Bool(false) {
                self.fail(path, "must NOT have unevaluated properties");
            } else {
                let at = format!("{path}/{}", escaped(key));
                self.check(schema, base, root, value, &at)?;
            }
        }
        seen.all_properties = true;
        Ok(())
    }

    fn number(&mut self, map: &Map<String, Value>, instance: &Value, path: &str) {
        let n = instance.as_f64().unwrap_or(0.0);
        type Holds = fn(f64, f64) -> bool;
        let limits: [(&str, &str, Holds); 4] = [
            ("maximum", "<=", |n, l| n <= l),
            ("minimum", ">=", |n, l| n >= l),
            ("exclusiveMaximum", "<", |n, l| n < l),
            ("exclusiveMinimum", ">", |n, l| n > l),
        ];
        for (key, sign, holds) in limits {
            if let Some(limit) = map.get(key)
                && limit.as_f64().is_some_and(|l| !holds(n, l))
            {
                self.fail(path, format!("must be {sign} {}", written(limit)));
            }
        }
        if let Some(of) = map.get("multipleOf")
            && of
                .as_f64()
                .is_some_and(|m| m != 0.0 && (n / m).fract() != 0.0)
        {
            self.fail(path, format!("must be multiple of {}", written(of)));
        }
    }

    /// The `maxX` and `minX` keywords, on a length.
    fn size(
        &mut self,
        map: &Map<String, Value>,
        length: usize,
        keys: [&str; 2],
        noun: &str,
        path: &str,
    ) {
        if let Some(max) = map.get(keys[0]).and_then(Value::as_u64)
            && length as u64 > max
        {
            self.fail(path, format!("must NOT have more than {max} {noun}"));
        }
        if let Some(min) = map.get(keys[1]).and_then(Value::as_u64)
            && (length as u64) < min
        {
            self.fail(path, format!("must NOT have fewer than {min} {noun}"));
        }
    }

    fn string(&mut self, map: &Map<String, Value>, text: &str, path: &str) -> Result<(), String> {
        self.size(
            map,
            text.chars().count(),
            ["maxLength", "minLength"],
            "characters",
            path,
        );
        if let Some(pattern) = map.get("pattern").and_then(Value::as_str)
            && !matches(pattern, text)?
        {
            self.fail(path, format!("must match pattern \"{pattern}\""));
        }
        Ok(())
    }

    fn array(
        &mut self,
        map: &Map<String, Value>,
        base: &str,
        root: &Rc<Value>,
        list: &[Value],
        path: &str,
        seen: &mut Seen,
    ) -> Result<(), String> {
        // As in Ajv, `items` and `contains` leave nothing unevaluated.
        seen.all_items |= map.contains_key("items") || map.contains_key("contains");
        self.size(map, list.len(), ["maxItems", "minItems"], "items", path);
        if map.get("uniqueItems") == Some(&Value::Bool(true))
            && let Some((j, i)) = identical(map, list)
        {
            self.fail(
                path,
                format!("must NOT have duplicate items (items ## {j} and {i} are identical)"),
            );
        }
        let first = map.get("prefixItems").and_then(Value::as_array);
        let prefixed = first.map_or(0, Vec::len);
        seen.items = seen.items.max(prefixed);
        for (i, (schema, item)) in first.into_iter().flatten().zip(list).enumerate() {
            self.check(schema, base, root, item, &format!("{path}/{i}"))?;
        }
        match map.get("items") {
            Some(Value::Bool(false)) if list.len() > prefixed => {
                self.fail(path, format!("must NOT have more than {prefixed} items"));
            }
            Some(items) => {
                for (i, item) in list.iter().enumerate().skip(prefixed) {
                    self.check(items, base, root, item, &format!("{path}/{i}"))?;
                }
            }
            None => {}
        }
        if let Some(wanted) = map.get("contains") {
            let min = map.get("minContains").and_then(Value::as_u64).unwrap_or(1);
            let max = map.get("maxContains").and_then(Value::as_u64);
            let before = self.errors.len();
            let mut count = 0;
            for (i, item) in list.iter().enumerate() {
                let at = format!("{path}/{i}");
                count += u64::from(self.try_schema(wanted, base, root, item, &at)?.is_some());
                if max.is_none() && count >= min {
                    break;
                }
            }
            if count >= min && max.is_none_or(|max| count <= max) {
                self.errors.truncate(before);
            } else {
                let most = max.map_or(String::new(), |max| format!(" and no more than {max}"));
                self.fail(
                    path,
                    format!("must contain at least {min}{most} valid item(s)"),
                );
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn object(
        &mut self,
        map: &Map<String, Value>,
        base: &str,
        root: &Rc<Value>,
        instance: &Value,
        object: &Map<String, Value>,
        path: &str,
        seen: &mut Seen,
    ) -> Result<(), String> {
        self.size(
            map,
            object.len(),
            ["maxProperties", "minProperties"],
            "properties",
            path,
        );
        for key in map
            .get("required")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !object.contains_key(key) {
                self.fail(path, format!("must have required property '{key}'"));
            }
        }
        for (keyword, value) in ["dependentRequired", "dependentSchemas", "dependencies"]
            .iter()
            .filter_map(|k| map.get(*k).map(|v| (*k, v)))
        {
            for (present, needed) in value.as_object().into_iter().flatten() {
                if !object.contains_key(present) {
                    continue;
                }
                // `dependencies`, from older drafts, holds either of the other two.
                match needed {
                    Value::Array(list) if keyword != "dependentSchemas" => {
                        let names: Vec<&str> = list.iter().filter_map(Value::as_str).collect();
                        let noun = if names.len() == 1 {
                            "property"
                        } else {
                            "properties"
                        };
                        for _ in names.iter().filter(|key| !object.contains_key(**key)) {
                            let message = format!(
                                "must have {noun} {} when property {present} is present",
                                names.join(", ")
                            );
                            self.fail(path, message);
                        }
                    }
                    schema if keyword != "dependentRequired" => {
                        seen.add(self.check(schema, base, root, instance, path)?);
                    }
                    _ => {}
                }
            }
        }
        if let Some(names) = map.get("propertyNames") {
            for key in object.keys() {
                let name = Value::String(key.clone());
                if self.try_schema(names, base, root, &name, path)?.is_none() {
                    self.fail(path, "property name must be valid");
                }
            }
        }
        let none = Map::new();
        let properties = map
            .get("properties")
            .and_then(Value::as_object)
            .unwrap_or(&none);
        let patterns = map
            .get("patternProperties")
            .and_then(Value::as_object)
            .unwrap_or(&none);
        seen.all_properties |= map.contains_key("additionalProperties");
        seen.properties.extend(properties.keys().cloned());
        for key in object.keys() {
            for pattern in patterns.keys() {
                if matches(pattern, key)? {
                    seen.properties.insert(key.clone());
                }
            }
        }
        if let Some(others) = map.get("additionalProperties") {
            for (key, value) in object {
                let mut named = properties.contains_key(key);
                for pattern in patterns.keys() {
                    named = named || matches(pattern, key)?;
                }
                if named {
                    continue;
                }
                if others == &Value::Bool(false) {
                    self.fail(path, "must NOT have additional properties");
                } else {
                    self.check(
                        others,
                        base,
                        root,
                        value,
                        &format!("{path}/{}", escaped(key)),
                    )?;
                }
            }
        }
        for (key, schema) in properties {
            if let Some(value) = object.get(key) {
                self.check(
                    schema,
                    base,
                    root,
                    value,
                    &format!("{path}/{}", escaped(key)),
                )?;
            }
        }
        for (pattern, schema) in patterns {
            for (key, value) in object {
                if matches(pattern, key)? {
                    self.check(
                        schema,
                        base,
                        root,
                        value,
                        &format!("{path}/{}", escaped(key)),
                    )?;
                }
            }
        }
        Ok(())
    }
}
