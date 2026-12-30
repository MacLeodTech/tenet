import {basename} from 'node:path';
import {addressChanges, readAddresses} from './addresses.mjs';
import {approvedAddresses, readBoth} from './approved.mjs';
import {changes, ordered} from './changes.mjs';
import {draw} from './diagram.mjs';
import {zonesOf} from './zones.mjs';

/** The relationships of a design by what they join. */
function links(arch) {
  const connections = new Map();
  for (const relationship of arch.relationships) {
    const {connects, interacts} = relationship['relationship-type'];
    const pairs = connects ? [[connects.source.node, connects.destination.node]]
      : interacts ? [interacts.nodes].flat().map(node => [interacts.actor, node]) : [];
    for (const [from, to] of pairs) {
      const key = JSON.stringify([from, to]);
      connections.set(key, {relationships: [...connections.get(key)?.relationships ?? [], relationship]});
    }
  }
  return connections;
}

/** What a picture of the difference shows: what is new, and what was approved and is gone. Wording is no difference. */
export function compareDesigns(approved, asBuilt) {
  const marks = new Map();
  const ids = arch => new Set(arch.nodes.map(node => node['unique-id']));
  const [before, after] = [ids(approved), ids(asBuilt)];
  for (const id of after) if (!before.has(id)) marks.set(id, 'added');
  for (const id of before) if (!after.has(id)) marks.set(id, 'removed');

  const [old, now] = [links(approved), links(asBuilt)];
  // A line is added when everything it joins is new: an "interacts" may have gained only one of several.
  const kept = new Set([...now].filter(([key]) => old.has(key)).flatMap(([, c]) => c.relationships));
  for (const [key, c] of now)
    if (!old.has(key)) c.relationships.filter(r => !kept.has(r)).forEach(r => marks.set(r['unique-id'], 'added'));
  const removed = [...old].filter(([key]) => !now.has(key)).flatMap(([, c]) => c.relationships);

  // Draw what is built, plus what was approved and is gone.
  const used = new Set(asBuilt.relationships.map(r => r['unique-id']));
  const gone = [...new Set(removed)].map(r => used.has(r['unique-id']) ? {...r, 'unique-id': `removed-${r['unique-id']}`} : r);
  gone.forEach(r => marks.set(r['unique-id'], 'removed'));
  const merged = {...asBuilt,
    nodes: [...asBuilt.nodes, ...approved.nodes.filter(n => !after.has(n['unique-id']))],
    relationships: [...asBuilt.relationships, ...gone]};
  return {marks, merged};
}

/**
 * How a design differs from the approved one: the file given, or else the approval the design names.
 * Neither design is checked.
 */
export async function diff(approvedFile, asBuiltFile, {library = [], locked = false, updateStandards, updateApproval} = {}) {
  const {approval, approved, asBuilt} = await readBoth(asBuiltFile, {approvedFile, library, locked, updateStandards, updateApproval});
  if (!approval) throw new Error(`${basename(asBuiltFile)} names no approved design; add "approved:" to it, or give both files`);
  const known = new Set(approved.arch.nodes.map(node => node['unique-id']));
  const places = zonesOf(asBuilt.arch)?.places;
  const parts = asBuilt.arch.nodes.map(node => node['unique-id']).filter(id => known.has(id))
    .map(id => ({id, internet: places?.[id]?.zone === 'internet'}));
  const list = ordered([...changes(approved, asBuilt),
    ...addressChanges(approvedAddresses(approval, approved.arch), readAddresses(asBuiltFile, asBuilt.arch), parts)]);
  const findings = list.map(c => ({severity: c.warn ? 'warning' : c.group === 'noted' ? 'info' : 'error', source: 'diff', element: c.element,
    control: c.control, group: c.group, message: c.group === 'security' ? `[security] ${c.message}` : c.message, file: null, line: null}));
  // An approval that is not pinned can change with the project: the job's output says so, not only the list.
  if (approval.warning)
    findings.push({severity: 'warning', source: 'diff', element: null, control: null, group: null, message: approval.warning, file: null, line: null});
  const {marks, merged} = compareDesigns(approved.arch, asBuilt.arch);
  const needed = list.some(c => c.group !== 'noted');
  const svg = await draw(merged, findings, {checked: true, marks, subtitle: 'Compared with the approved design',
    passed: needed ? null : list.length ? 'No change needs the board' : 'No differences from the approved design'});
  return {findings, svg, ran: true, changes: list, approved, asBuilt,
    approval: {...approval, title: String(asBuilt.arch.title ?? 'Design')}};
}
