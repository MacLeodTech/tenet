//! The data of a design and where each value was written. Blocks add parts, so a path into the
//! data is not always a path into the file.

use super::yaml::{Document, Step};
use serde_json::Value;
use std::collections::HashMap;

/// A step of a path, owned, so that a path can be rewritten.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Part {
    Key(String),
    Index(usize),
}

/// How paths into the expanded data differ from paths into the file.
#[derive(Default)]
pub struct Moved {
    /// A part of a block, by its node id: what brought it in.
    pub origins: HashMap<String, Vec<Part>>,
    /// The nodes that use a block.
    pub uses: Vec<String>,
    /// The connections at and past this index in "connects" came from the use named.
    pub first: usize,
    pub added: Vec<String>,
    /// Index in "connects" to the pair written there and the pair it became.
    pub rewritten: HashMap<usize, (String, String)>,
}

pub struct Source<'d> {
    pub data: Value,
    doc: &'d Document,
    moved: Option<Moved>,
}

pub(crate) fn key(name: &str) -> Part {
    Part::Key(name.to_string())
}

pub(crate) fn at(index: usize) -> Part {
    Part::Index(index)
}

impl<'d> Source<'d> {
    pub fn new(doc: &'d Document) -> Self {
        Source {
            data: doc.data.clone(),
            doc,
            moved: None,
        }
    }

    pub fn moved(doc: &'d Document, data: Value, moved: Moved) -> Self {
        Source {
            data,
            doc,
            moved: Some(moved),
        }
    }

    fn written(&self, path: &[Part]) -> Vec<Part> {
        let Some(moved) = &self.moved else {
            return path.to_vec();
        };
        let by_use = |id: &String| vec![key("nodes"), key(id), key("use")];
        match path {
            [Part::Key(list), Part::Key(id), rest @ ..] if list == "nodes" => {
                if let Some(origin) = moved.origins.get(id) {
                    return origin.clone();
                }
                if rest.first() == Some(&key("contains")) && moved.uses.contains(id) {
                    return by_use(id);
                }
                path.to_vec()
            }
            [Part::Key(list), Part::Index(i), rest @ ..] if list == "connects" => {
                if let Some(id) = i.checked_sub(moved.first).and_then(|n| moved.added.get(n)) {
                    return by_use(id);
                }
                match (moved.rewritten.get(i), rest) {
                    (Some((written, became)), [Part::Key(pair), tail @ ..]) if pair == became => {
                        let mut out = vec![key("connects"), at(*i), key(written)];
                        out.extend_from_slice(tail);
                        out
                    }
                    _ => path.to_vec(),
                }
            }
            _ => path.to_vec(),
        }
    }

    fn steps(path: &[Part]) -> Vec<Step<'_>> {
        path.iter()
            .map(|part| match part {
                Part::Key(k) => Step::Key(k),
                Part::Index(i) => Step::Index(*i),
            })
            .collect()
    }

    /// Whether a list is written at the path, itself and not by way of an alias.
    pub fn is_list(&self, path: &[Part]) -> bool {
        self.doc.is_list(&Self::steps(&self.written(path)))
    }

    pub fn line(&self, path: &[Part]) -> Option<usize> {
        self.doc.line(&Self::steps(&self.written(path)))
    }

    pub fn key_line(&self, path: &[Part]) -> Option<usize> {
        self.doc.key_line(&Self::steps(&self.written(path)))
    }
}
