//! `tools/paths.py`: every simple path from one part to another must pass through what is named.

use serde_json::Value;

pub struct Asked<'a> {
    pub from: &'a str,
    pub to: &'a str,
    pub types: &'a [String],
    pub ids: &'a [String],
}

pub struct Paths {
    pub total: usize,
    /// The paths that miss a required hop.
    pub missing: Vec<Vec<String>>,
}

pub enum Failed {
    /// `--from` or `--to` names no part.
    NoPart(String),
    Design(String),
}

/// Every path of a dense design is more than can be gone through.
const MOST_PATHS: usize = 100_000;

struct Graph<'a> {
    nodes: Vec<(&'a str, &'a str)>,
    edges: Vec<(&'a str, &'a str)>,
}

impl<'a> Graph<'a> {
    fn walk(&self, asked: &Asked, path: &mut Vec<&'a str>, out: &mut Paths) -> Result<(), String> {
        let at = path.last().copied().unwrap_or_default();
        if at == asked.to {
            out.total += 1;
            if out.total > MOST_PATHS {
                return Err("there are too many paths to go through".into());
            }
            let mut passed = Vec::new();
            if !asked.types.is_empty() {
                for id in path.iter() {
                    let node = self.nodes.iter().rev().find(|n| n.0 == *id);
                    passed.push(node.ok_or_else(|| format!("'{id}' is not a node"))?.1);
                }
            }
            if asked.types.iter().any(|t| !passed.contains(&t.as_str()))
                || asked.ids.iter().any(|i| !path.contains(&i.as_str()))
            {
                out.missing
                    .push(path.iter().map(|id| id.to_string()).collect());
            }
            return Ok(());
        }
        for &(from, to) in &self.edges {
            if from == at && !path.contains(&to) {
                path.push(to);
                self.walk(asked, path, out)?;
                path.pop();
            }
        }
        Ok(())
    }
}

fn graph(arch: &Value) -> Result<Graph<'_>, String> {
    let list = |name: &str| {
        arch[name]
            .as_array()
            .ok_or_else(|| format!("the design has no list of {name}"))
    };
    fn text<'a>(value: &'a Value, what: &str) -> Result<&'a str, String> {
        value.as_str().ok_or_else(|| format!("{what} must be text"))
    }
    let mut nodes = Vec::new();
    for node in list("nodes")? {
        nodes.push((
            text(&node["unique-id"], "a node's unique-id")?,
            text(&node["node-type"], "a node's node-type")?,
        ));
    }
    let mut edges = Vec::new();
    for relationship in list("relationships")? {
        let connects = &relationship["relationship-type"]["connects"];
        if crate::py::truthy(connects) {
            edges.push((
                text(&connects["source"]["node"], "a connection's source")?,
                text(
                    &connects["destination"]["node"],
                    "a connection's destination",
                )?,
            ));
        }
    }
    Ok(Graph { nodes, edges })
}

pub fn find(arch: &Value, asked: &Asked) -> Result<Paths, Failed> {
    let graph = graph(arch).map_err(Failed::Design)?;
    for part in [asked.from, asked.to] {
        if !graph.nodes.iter().any(|n| n.0 == part) {
            return Err(Failed::NoPart(part.to_string()));
        }
    }
    let mut out = Paths {
        total: 0,
        missing: Vec::new(),
    };
    graph
        .walk(asked, &mut vec![asked.from], &mut out)
        .map_err(Failed::Design)?;
    Ok(out)
}
