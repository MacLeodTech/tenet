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
    fn walk(&self, asked: &Asked, out: &mut Paths) -> Result<(), String> {
        simple_paths(&self.edges, &asked.from, &asked.to, &mut |path| {
            out.total += 1;
            if out.total > MOST_PATHS {
                return Err("there are too many paths to go through".into());
            }
            let mut passed = Vec::new();
            if !asked.types.is_empty() {
                for id in path {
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
            Ok(())
        })
    }
}

type Found<'f, T> = dyn FnMut(&[T]) -> Result<(), String> + 'f;

struct Walk<T> {
    names: Vec<T>,
    to: usize,
    next: Vec<Vec<usize>>,
    before: Vec<Vec<usize>>,
    path: Vec<T>,
    on_path: Vec<bool>,
}

impl<T: PartialEq + Clone> Walk<T> {
    /// The parts not on the path from which the end can still be reached.
    fn live(&self) -> Vec<bool> {
        let mut live = vec![false; self.names.len()];
        let mut to_visit = vec![self.to];
        live[self.to] = !self.on_path[self.to];
        while let Some(at) = to_visit.pop() {
            for &from in &self.before[at] {
                if !live[from] && !self.on_path[from] {
                    live[from] = true;
                    to_visit.push(from);
                }
            }
        }
        live
    }

    fn from(&mut self, at: usize, found: &mut Found<T>) -> Result<(), String> {
        if at == self.to {
            return found(&self.path);
        }
        // Without this, parts that lead nowhere are walked in every order.
        let live = self.live();
        for i in 0..self.next[at].len() {
            let next = self.next[at][i];
            if live[next] {
                self.on_path[next] = true;
                self.path.push(self.names[next].clone());
                self.from(next, found)?;
                self.path.pop();
                self.on_path[next] = false;
            }
        }
        Ok(())
    }
}

/// Every path from `from` to `to` that passes no part twice, in the order of the edges.
pub fn simple_paths<T: PartialEq + Clone>(
    edges: &[(T, T)],
    from: &T,
    to: &T,
    found: &mut Found<T>,
) -> Result<(), String> {
    let mut names = vec![from.clone()];
    let place = |name: &T, names: &mut Vec<T>| {
        names.iter().position(|n| n == name).unwrap_or_else(|| {
            names.push(name.clone());
            names.len() - 1
        })
    };
    let to = place(to, &mut names);
    let pairs: Vec<(usize, usize)> = edges
        .iter()
        .map(|(a, b)| (place(a, &mut names), place(b, &mut names)))
        .collect();
    let mut walk = Walk {
        to,
        next: vec![Vec::new(); names.len()],
        before: vec![Vec::new(); names.len()],
        path: vec![from.clone()],
        on_path: vec![false; names.len()],
        names,
    };
    for (a, b) in pairs {
        walk.next[a].push(b);
        walk.before[b].push(a);
    }
    walk.on_path[0] = true;
    walk.from(0, found)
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
    graph.walk(asked, &mut out).map_err(Failed::Design)?;
    Ok(out)
}
