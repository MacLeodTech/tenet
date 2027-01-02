//! Where each box and line of an architecture goes (`layout.mjs`). `containment` decides what is inside what, and
//! the layout engine places it, keeping room for a label on each line.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Once;

use indexmap::IndexMap;
use serde_json::{Value, json};

use super::containment::{self, Edge, Plan};
use super::shapes::{Size, round, text_width};
use crate::design::js;

const MAX_COPIES: usize = 1000;
const LABEL_HEIGHT: f64 = 12.0;
const THREAD: &str = "tenet-layout";
/// Deeply nested groups are laid out by recursion.
const STACK: usize = 256 << 20;

#[derive(Debug, Clone, PartialEq)]
pub struct PlacedBox {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub depth: usize,
    pub group: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Label {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PlacedLine {
    pub relationship: Value,
    pub variant: String,
    pub points: Vec<(f64, f64)>,
    pub label: Option<Label>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Placed {
    pub width: f64,
    pub height: f64,
    pub boxes: Vec<PlacedBox>,
    pub lines: Vec<PlacedLine>,
    /// Words over rows of boxes, where the parts were placed in rows: the words and where they start.
    pub captions: Vec<(String, f64, f64)>,
    /// Too many copies were asked for, so each part is drawn in one group only.
    pub limited: bool,
}

#[derive(Debug)]
pub struct LayoutError(pub String);

impl fmt::Display for LayoutError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for LayoutError {}

/// How many boxes beyond one each the plan would draw.
fn copies(plan: &Plan) -> usize {
    fn count<'a>(plan: &'a Plan, id: &'a str, seen: &mut HashMap<&'a str, usize>) -> usize {
        if let Some(&n) = seen.get(id) {
            return n;
        }
        let parents = plan.parents_of.get(id).into_iter().flatten();
        let n = parents
            .fold(0usize, |sum, p| sum.saturating_add(count(plan, p, seen)))
            .max(1);
        seen.insert(id, n);
        n
    }
    let mut seen = HashMap::new();
    plan.parents_of.keys().fold(0usize, |sum, id| {
        sum.saturating_add(count(plan, id, &mut seen) - 1)
    })
}

/// What the layout engine is given, and what each thing in it stands for.
struct Graph {
    id_of: HashMap<String, String>,
    children: Vec<Value>,
    edges: Vec<Edge>,
    extra: usize,
}

struct Builder<'a> {
    plan: &'a Plan,
    /// The size of each part's box, and of the heading of a group.
    sizes: &'a IndexMap<String, (Size, Size)>,
    taken: HashSet<String>,
    id_of: HashMap<String, String>,
    instances: HashMap<String, Vec<String>>,
    ancestors: HashMap<String, Vec<String>>,
}

impl Builder<'_> {
    fn free(&mut self, base: String) -> String {
        let mut id = base.clone();
        let mut n = 2;
        while !self.taken.insert(id.clone()) {
            id = format!("{base}_{n}");
            n += 1;
        }
        id
    }

    fn build(&mut self, id: &str, parent: Option<&str>, ancestors: &mut Vec<String>) -> Value {
        let first = self.plan.parents_of.get(id).and_then(|p| p.first());
        let drawn = match parent {
            Some(parent) if first.map(String::as_str) != Some(parent) => {
                self.free(format!("{id}__in__{parent}"))
            }
            _ => id.to_string(),
        };
        self.id_of.insert(drawn.clone(), id.into());
        self.instances
            .entry(id.into())
            .or_default()
            .push(drawn.clone());
        self.ancestors.insert(drawn.clone(), ancestors.clone());
        let plan = self.plan;
        let (leaf, heading) = self.sizes[id];
        let members = plan.children_of.get(id).filter(|m| !m.is_empty());
        let Some(members) = members else {
            return json!({"id": drawn, "width": leaf.width, "height": leaf.height});
        };
        ancestors.push(drawn.clone());
        let children: Vec<Value> = members
            .iter()
            .map(|m| self.build(m, Some(&drawn), ancestors))
            .collect();
        ancestors.pop();
        json!({"id": drawn, "children": children, "layoutOptions": {
            "elk.padding": format!("[top={},left=16,bottom=16,right=16]", js::number_text(heading.height)),
            // Laying out downwards, ELK reads a group's least size as (height, width).
            "elk.nodeSize.constraints": "MINIMUM_SIZE",
            "elk.nodeSize.minimum": format!("(0, {})", js::number_text(heading.width))}})
    }
}

fn graph_of(plan: &Plan, sizes: &IndexMap<String, (Size, Size)>, connections: &[Edge]) -> Graph {
    let mut builder = Builder {
        plan,
        sizes,
        taken: sizes.keys().cloned().collect(),
        id_of: HashMap::new(),
        instances: HashMap::new(),
        ancestors: HashMap::new(),
    };
    let children = sizes
        .keys()
        .filter(|id| !plan.parents_of.contains_key(*id))
        .map(|id| builder.build(id, None, &mut Vec::new()))
        .collect();
    let all: Vec<Edge> = connections.iter().chain(&plan.fallback).cloned().collect();
    Graph {
        edges: containment::expand(&all, &builder.instances, &builder.ancestors),
        extra: all.len(),
        id_of: builder.id_of,
        children,
    }
}

fn number(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// Where everything in the engine's answer is, measured from the corner of the picture.
#[derive(Default)]
struct Answer<'a> {
    boxes: Vec<PlacedBox>,
    /// The corner of each drawn part, and the group around it.
    at: HashMap<&'a str, (f64, f64, Option<&'a str>)>,
    edges: HashMap<&'a str, &'a Value>,
}

impl<'a> Answer<'a> {
    fn read(
        &mut self,
        node: &'a Value,
        corner: (f64, f64),
        parent: Option<&'a str>,
        depth: usize,
        graph: &Graph,
    ) {
        for edge in list(node, "edges") {
            if let Some(id) = edge["id"].as_str() {
                self.edges.insert(id, edge);
            }
        }
        for child in list(node, "children") {
            let drawn = child["id"].as_str().unwrap_or_default();
            let (x, y) = (corner.0 + number(child, "x"), corner.1 + number(child, "y"));
            self.at.insert(drawn, (x, y, parent));
            self.boxes.push(PlacedBox {
                id: graph.id_of.get(drawn).cloned().unwrap_or_default(),
                x: round(x),
                y: round(y),
                width: round(number(child, "width")),
                height: round(number(child, "height")),
                depth,
                group: !list(child, "children").is_empty(),
            });
            self.read(child, (x, y), Some(drawn), depth + 1, graph);
        }
    }

    /// The engine measures a line from the corner of the smallest group holding both its ends, a group holding
    /// itself; for a line from a box to itself that is the group around the box.
    fn origin(&self, source: &str, target: &str) -> (f64, f64) {
        let up = |id: &str| self.at.get(id).and_then(|at| at.2);
        let mut around = HashSet::new();
        let mut current = Some(target);
        while let Some(id) = current {
            around.insert(id);
            current = up(id);
        }
        let mut current = if source == target {
            up(source)
        } else {
            Some(source)
        };
        while let Some(id) = current {
            if around.contains(id) {
                return self.at.get(id).map_or((0.0, 0.0), |at| (at.0, at.1));
            }
            current = up(id);
        }
        (0.0, 0.0)
    }
}

fn engine(
    relationships: &[Value],
    sizes: &IndexMap<String, (Size, Size)>,
    labels: &HashMap<String, String>,
) -> Result<Placed, LayoutError> {
    let known: HashSet<String> = sizes.keys().cloned().collect();
    let mut connections = Vec::new();
    for rel in relationships.iter().filter(|r| !containment::is_nested(r)) {
        containment::edges(rel, &mut connections);
    }
    let mut plan = containment::plan(relationships, &known, true);
    let mut limited = copies(&plan) > MAX_COPIES;
    if limited {
        plan = containment::plan(relationships, &known, false);
    }
    let mut graph = graph_of(&plan, sizes, &connections);
    if graph.edges.len().saturating_sub(graph.extra) > MAX_COPIES {
        plan = containment::plan(relationships, &known, false);
        limited = true;
        graph = graph_of(&plan, sizes, &connections);
    }
    let edges: Vec<Value> = graph
        .edges
        .iter()
        .map(|e| {
            let labelled: Vec<Value> = labels
                .get(&e.relationship)
                .map(|text| {
                    json!({"text": text, "width": text_width(text, 9.5).ceil() + 8.0, "height": LABEL_HEIGHT})
                })
                .into_iter()
                .collect();
            json!({"id": e.id, "sources": [e.source], "targets": [e.target], "labels": labelled})
        })
        .collect();
    let input = json!({"id": "root", "children": std::mem::take(&mut graph.children), "layoutOptions": {
        "elk.algorithm": "layered", "elk.direction": "DOWN", "elk.hierarchyHandling": "INCLUDE_CHILDREN",
        "elk.layered.spacing.nodeNodeBetweenLayers": "56", "elk.spacing.nodeNode": "36"}, "edges": edges});
    let output = elk::create_elk()
        .layout_json(&input.to_string())
        .map_err(LayoutError)?;

    let mut answer = Answer::default();
    answer.read(&output, (0.0, 0.0), None, 0, &graph);
    let by_id: HashMap<String, &Value> = relationships
        .iter()
        .map(|r| (r.get("unique-id").map_or_else(String::new, js::text), r))
        .collect();
    let mut lines = Vec::new();
    for edge in &graph.edges {
        let Some(found) = answer.edges.get(edge.id.as_str()) else {
            continue;
        };
        let (left, top) = answer.origin(&edge.source, &edge.target);
        let point = |p: &Value| (round(left + number(p, "x")), round(top + number(p, "y")));
        for (i, section) in list(found, "sections").iter().enumerate() {
            let label = list(found, "labels").first().filter(|_| i == 0);
            lines.push(PlacedLine {
                relationship: by_id
                    .get(&edge.relationship)
                    .map_or(Value::Null, |r| (*r).clone()),
                variant: edge.variant.clone(),
                points: std::iter::once(&section["startPoint"])
                    .chain(list(section, "bendPoints"))
                    .chain([&section["endPoint"]])
                    .map(point)
                    .collect(),
                label: label.map(|l| Label {
                    text: l["text"].as_str().unwrap_or_default().into(),
                    x: round(left + number(l, "x")),
                    y: round(top + number(l, "y")),
                    width: number(l, "width"),
                    height: number(l, "height"),
                }),
            });
        }
    }
    let mut boxes = answer.boxes;
    // Outer groups first, so that what they hold is drawn over them.
    boxes.sort_by_key(|b| (!b.group, if b.group { b.depth } else { 0 }));
    Ok(Placed {
        width: number(&output, "width").ceil(),
        height: number(&output, "height").ceil(),
        boxes,
        lines,
        captions: Vec::new(),
        limited,
    })
}

/// A panic in the engine is reported by whoever asked for the layout, not printed as it happens.
fn quiet_panics() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let usual = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if std::thread::current().name() != Some(THREAD) {
                usual(info);
            }
        }));
    });
}

/// `size_of(node, false)` is the size of a part's box; `size_of(node, true)` is the least width of a group and the
/// height of the heading above what it holds. `label_of` gives the words on a line, or nothing.
pub fn layout(
    arch: &Value,
    size_of: &dyn Fn(&Value, bool) -> Size,
    label_of: &dyn Fn(&Value) -> String,
) -> Result<Placed, LayoutError> {
    let mut sizes = IndexMap::new();
    for node in list(arch, "nodes") {
        let id = node.get("unique-id").map_or_else(String::new, js::text);
        sizes.insert(id, (size_of(node, false), size_of(node, true)));
    }
    if sizes.is_empty() {
        return Ok(Placed::default());
    }
    let relationships = list(arch, "relationships");
    let labels: HashMap<String, String> = relationships
        .iter()
        .map(|r| {
            (
                r.get("unique-id").map_or_else(String::new, js::text),
                label_of(r),
            )
        })
        .filter(|(_, text)| !text.is_empty())
        .collect();
    quiet_panics();
    let placed = std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name(THREAD.into())
            .stack_size(STACK)
            .spawn_scoped(scope, || engine(relationships, &sizes, &labels))
            .map_err(|e| LayoutError(format!("cannot start the layout: {e}")))?
            .join()
            .unwrap_or_else(|_| Err(LayoutError("the layout engine failed".into())))
    })?;
    if placed.limited {
        eprintln!(
            "The diagram is too large to draw a node in each of its containers. Each node is drawn in one container only."
        );
    }
    Ok(placed)
}
