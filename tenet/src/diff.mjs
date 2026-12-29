import {readFileSync} from 'node:fs';
import {controlIds, draw} from './diagram.mjs';
import {blocksFor, libraryFor} from './pipeline.mjs';
import {convert, DesignError} from './yaml-to-calm.mjs';

const finding = (element, message, control = null) =>
  ({severity: 'warning', source: 'diff', element, control, message, file: null, line: null});

/** The connections of a design by what they join, and what contains what. */
function links(arch) {
  const connections = new Map();
  const contains = new Map();
  for (const relationship of arch.relationships) {
    const type = relationship['relationship-type'];
    const {connects, interacts} = type;
    const holder = type['composed-of'] ?? type['deployed-in'];
    const pairs = connects ? [[connects.source.node, connects.destination.node]]
      : interacts ? [interacts.nodes].flat().map(node => [interacts.actor, node]) : [];
    for (const [from, to] of pairs) {
      const key = JSON.stringify([from, to]);
      const found = connections.get(key) ?? {from, to, id: relationship['unique-id'], protocols: new Set(),
        controls: new Set(), relationships: []};
      if (relationship.protocol) found.protocols.add(relationship.protocol);
      controlIds(relationship).forEach(id => found.controls.add(id));
      found.relationships.push(relationship);
      connections.set(key, found);
    }
    for (const member of holder ? [holder.nodes].flat() : [])
      contains.set(JSON.stringify([holder.container, member]), {container: holder.container, member});
  }
  return {connections, contains};
}

const protocols = connection => [...connection.protocols].sort().join(', ') || 'no protocol stated';

/**
 * How the as-built design differs from the approved one: parts, connections, types, protocols,
 * containment and controls. Names and descriptions are wording, so they are ignored.
 */
export function compareDesigns(approved, asBuilt) {
  const findings = [];
  const marks = new Map();
  const byId = arch => new Map(arch.nodes.map(node => [node['unique-id'], node]));
  const [before, after] = [byId(approved), byId(asBuilt)];
  const lost = (element, old, now, what) => controlIds(old).filter(id => !controlIds(now).includes(id))
    .forEach(id => findings.push(finding(element, `${what}${id} is approved but not in the as-built design`, id)));

  for (const [id, node] of after)
    if (!before.has(id)) {
      marks.set(id, 'added');
      findings.push(finding(id, `'${id}' is in the as-built design but not the approved one`));
    }
  for (const [id, node] of before) {
    const now = after.get(id);
    if (!now) {
      marks.set(id, 'removed');
      findings.push(finding(id, `'${id}' is approved but not in the as-built design`));
      continue;
    }
    if (node['node-type'] !== now['node-type'])
      findings.push(finding(id, `'${id}' is a ${node['node-type']} in the approved design, a ${now['node-type']} as built`));
    lost(id, node, now, '');
  }

  const [old, now] = [links(approved), links(asBuilt)];
  const removed = [];
  // A line is added when everything it joins is new: an "interacts" may have gained only one of several.
  const kept = new Set([...now.connections].filter(([key]) => old.connections.has(key)).flatMap(([, c]) => c.relationships));
  for (const [key, c] of now.connections)
    if (!old.connections.has(key))
      c.relationships.filter(r => !kept.has(r)).forEach(r => marks.set(r['unique-id'], 'added'));
  for (const [key, c] of now.connections)
    if (!old.connections.has(key))
      findings.push(finding(c.id, `connection ${c.from} -> ${c.to} (${protocols(c)}) is not in the approved design`));
  for (const [key, c] of old.connections) {
    const built = now.connections.get(key);
    if (!built) {
      removed.push(...c.relationships);
      findings.push(finding(c.id, `connection ${c.from} -> ${c.to} is approved but not in the as-built design`));
      continue;
    }
    if (protocols(c) !== protocols(built))
      findings.push(finding(built.id, `${c.from} -> ${c.to}: approved ${protocols(c)}, as built ${protocols(built)}`));
    for (const control of c.controls)
      if (!built.controls.has(control))
        findings.push(finding(built.id, `${c.from} -> ${c.to}: ${control} is approved but not in the as-built design`, control));
  }

  for (const [mine, theirs, message] of [[old.contains, now.contains, 'is approved but not so as built'],
    [now.contains, old.contains, 'as built, which is not approved']])
    for (const [key, {container, member}] of mine)
      // A part that was added or removed is already reported.
      if (!theirs.has(key) && [container, member].every(id => before.has(id) && after.has(id)))
        findings.push(finding(member, `'${member}' inside '${container}' ${message}`));
  lost(null, approved, asBuilt, 'for the whole design, ');

  // Draw what is built, plus what was approved and is gone.
  const used = new Set(asBuilt.relationships.map(r => r['unique-id']));
  const gone = [...new Set(removed)].map(r => used.has(r['unique-id']) ? {...r, 'unique-id': `removed-${r['unique-id']}`} : r);
  gone.forEach(r => marks.set(r['unique-id'], 'removed'));
  const merged = {...asBuilt,
    nodes: [...asBuilt.nodes, ...approved.nodes.filter(n => !after.has(n['unique-id']))],
    relationships: [...asBuilt.relationships, ...gone]};
  return {findings, marks, merged};
}

/** Read both designs without checking them, and draw the difference. */
export async function diff(approvedFile, asBuiltFile, {library = [], locked = false} = {}) {
  const text = readFileSync(approvedFile, 'utf8');
  const {lib} = await libraryFor(approvedFile, text, {library, locked});
  // One control library for both, but each design says where its own blocks are.
  const read = async (file, content) => {
    try {
      const {blocks} = await blocksFor(file, content, {locked});
      return convert(content, {...lib, blocks}).arch;
    } catch (error) {
      if (error instanceof DesignError) error.file = file;
      throw error;
    }
  };
  const {findings, marks, merged} = compareDesigns(await read(approvedFile, text),
    await read(asBuiltFile, readFileSync(asBuiltFile, 'utf8')));
  const svg = await draw(merged, findings, {checked: true, marks, subtitle: 'Compared with the approved design',
    passed: findings.length ? null : 'No differences from the approved design'});
  return {findings, svg, ran: true};
}
