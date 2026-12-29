/**
 * Where each box and line of an architecture goes. The bundled renderer decides what is inside what, and ELK
 * places it, keeping room for a label on each line.
 */
import ELKImport from 'elkjs/lib/elk.bundled.js';
import {expandEdgesToInstances, isNestedContainment, planContainment, relationshipToEdges} from '../vendor/calm-diagram.mjs';
import {textWidth} from './shapes.mjs';

const ELK = ELKImport.default ?? ELKImport;
const MAX_COPIES = 1000;
const LABEL = {height: 12};
const round = n => Math.round(n * 10) / 10;

/** How many boxes beyond one each the plan would draw. */
function copies(plan) {
  const counts = new Map();
  const count = id => {
    if (!counts.has(id)) counts.set(id, (plan.parentsOf.get(id) ?? []).reduce((sum, p) => sum + count(p), 0) || 1);
    return counts.get(id);
  };
  return [...plan.parentsOf.keys()].reduce((sum, id) => sum + count(id) - 1, 0);
}

/**
 * `sizeOf(node, false)` is the size of a part's box; `sizeOf(node, true)` is the least width of a group and the
 * height of the heading above what it holds.
 */
export async function layout(arch, sizeOf, labelOf = r => r.protocol) {
  const nodes = new Map((arch.nodes ?? []).map(n => [n['unique-id'], n]));
  if (!nodes.size) return {width: 0, height: 0, boxes: [], lines: []};
  const relationships = arch.relationships ?? [];
  const byId = new Map(relationships.map(r => [r['unique-id'], r]));
  const known = new Set(nodes.keys());
  const connections = relationships.filter(r => !isNestedContainment(r)).flatMap(relationshipToEdges);

  const graphOf = plan => {
    const idOf = new Map(), instancesOf = new Map(), ancestorsOf = new Map(), taken = new Set(known);
    const free = base => {
      let id = base;
      for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
      taken.add(id);
      return id;
    };
    const build = (id, parent, ancestors = []) => {
      const drawn = parent === plan.parentsOf.get(id)?.[0] ? id : free(`${id}__in__${parent}`);
      idOf.set(drawn, id);
      instancesOf.set(id, [...instancesOf.get(id) ?? [], drawn]);
      ancestorsOf.set(drawn, ancestors);
      const members = plan.childrenOf.get(id);
      if (!members?.length) return {id: drawn, ...sizeOf(nodes.get(id), false)};
      const heading = sizeOf(nodes.get(id), true);
      return {id: drawn, children: members.map(m => build(m, drawn, [...ancestors, drawn])), layoutOptions: {
        'elk.padding': `[top=${heading.height},left=16,bottom=16,right=16]`,
        // Laying out downwards, ELK reads a group's least size as (height, width).
        'elk.nodeSize.constraints': 'MINIMUM_SIZE', 'elk.nodeSize.minimum': `(0, ${heading.width})`}};
    };
    const children = [...nodes.keys()].filter(id => !plan.parentsOf.has(id)).map(id => build(id));
    const all = [...connections, ...plan.fallbackEdges];
    return {idOf, children, extra: all.length, edges: expandEdgesToInstances(all, instancesOf, ancestorsOf)};
  };

  let plan = planContainment(relationships, known);
  let limited = copies(plan) > MAX_COPIES;
  if (limited) plan = planContainment(relationships, known, {sharedMembers: false});
  let graph = graphOf(plan);
  if (graph.edges.length - graph.extra > MAX_COPIES) {
    plan = planContainment(relationships, known, {sharedMembers: false});
    limited = true;
    graph = graphOf(plan);
  }
  if (limited) console.warn('The diagram is too large to draw a node in each of its containers. Each node is drawn in one container only.');

  const labelled = edge => {
    const relationship = byId.get(edge.relationshipId);
    const text = relationship && labelOf(relationship);
    return typeof text === 'string' && text ? [{text, width: Math.ceil(textWidth(text, 9.5)) + 8, height: LABEL.height}] : [];
  };
  const edges = new Map(graph.edges.map(e => [e.id, e]));
  const placed = await new ELK().layout({id: 'root', children: graph.children, layoutOptions: {
    'elk.algorithm': 'layered', 'elk.direction': 'DOWN', 'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    'elk.layered.spacing.nodeNodeBetweenLayers': '56', 'elk.spacing.nodeNode': '36',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    // Lines and their labels come back measured from the corner of the picture, not of the group holding them.
    'org.eclipse.elk.json.edgeCoords': 'ROOT'},
    edges: graph.edges.map(e => ({id: e.id, sources: [e.source], targets: [e.target], labels: labelled(e)}))});

  const boxes = [];
  const place = (children, left, top, depth) => {
    for (const child of children ?? []) {
      const x = left + child.x, y = top + child.y, id = graph.idOf.get(child.id);
      boxes.push({id, x: round(x), y: round(y), width: round(child.width), height: round(child.height), depth,
        group: Boolean(child.children?.length)});
      place(child.children, x, y, depth + 1);
    }
  };
  place(placed.children, 0, 0, 0);
  // Outer groups first, so that what they hold is drawn over them.
  boxes.sort((a, b) => b.group - a.group || (a.group ? a.depth - b.depth : 0));

  const lines = (placed.edges ?? []).flatMap(found => (found.sections ?? []).map((section, i) => {
    const edge = edges.get(found.id), [label] = i ? [] : found.labels ?? [];
    return {relationship: byId.get(edge.relationshipId), variant: edge.variant,
      points: [section.startPoint, ...section.bendPoints ?? [], section.endPoint].map(p => ({x: round(p.x), y: round(p.y)})),
      ...(label && {label: {text: label.text, x: round(label.x), y: round(label.y), width: label.width, height: label.height}})};
  }));
  return {width: Math.ceil(placed.width), height: Math.ceil(placed.height), boxes, lines};
}
