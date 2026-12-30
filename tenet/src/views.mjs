import {readdirSync, readFileSync, rmSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {draw, withBanner} from './diagram.mjs';
import {explain} from './errors.mjs';
import {outputsFor} from './pipeline.mjs';
import {isLink, writeOwn} from './write.mjs';

const MARKER = /<!--tenet-view [^>]*-->\n?/;
const VIEW = /^\.(overview|view-.+)\.svg$/;

const holderOf = r => r['relationship-type']?.['composed-of'] ?? r['relationship-type']?.['deployed-in'];
const endsOf = r => {
  const {connects, interacts} = r['relationship-type'] ?? {};
  if (connects) return [[connects.source?.node, connects.destination?.node]];
  return interacts ? [interacts.nodes ?? []].flat().map(node => [interacts.actor, node]) : [];
};

/** Who holds whom: the groups holding each node, in the order they were declared. */
function containment(arch) {
  const parents = new Map(), children = new Map();
  for (const r of arch.relationships ?? []) {
    const h = holderOf(r);
    if (!h) continue;
    for (const node of h.nodes ?? []) {
      parents.set(node, [...(parents.get(node) ?? []), h.container]);
      children.set(h.container, [...(children.get(h.container) ?? []), node]);
    }
  }
  return {parents, children};
}

const reach = (start, next) => {
  const seen = new Set();
  const queue = [...start];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(next.get(id) ?? []));
  }
  return seen;
};

/** A list of controls every one of the merged connections has, or none: an arrow must not claim more. */
function shared(relationships) {
  const [first, ...rest] = relationships.map(r => JSON.stringify(r.controls));
  return first && rest.every(c => c === first) ? relationships[0].controls : undefined;
}

function overview(arch, findings, {parents, children}) {
  // The box a node is shown in: the top of its first-declared chain of groups.
  const boxOf = id => parents.has(id) ? boxOf(parents.get(id)[0]) : id;
  const nodes = arch.nodes.filter(n => boxOf(n['unique-id']) === n['unique-id']);

  const merged = new Map();
  for (const r of arch.relationships ?? []) for (const [a, b] of endsOf(r)) {
    const [source, destination] = [boxOf(a), boxOf(b)];
    if (source === destination) continue;
    const key = JSON.stringify([source, destination]);
    merged.set(key, {source, destination, from: [...(merged.get(key)?.from ?? []), r]});
  }
  const taken = new Set((arch.relationships ?? []).map(r => r['unique-id']));
  const relationships = [...merged.values()].map(({source, destination, from}) => {
    let id = `v-${source}-${destination}`;
    for (let n = 2; taken.has(id); n++) id = `v-${source}-${destination}-${n}`;
    taken.add(id);
    const protocol = from.every(r => r.protocol === from[0].protocol) ? from[0].protocol : undefined;
    const controls = shared(from);
    return {'unique-id': id, 'relationship-type': {connects: {source: {node: source}, destination: {node: destination}}},
      ...(protocol && {protocol}), ...(controls && {controls})};
  });

  // A box is red when it, anything inside it, or a connection or containment inside it fails.
  const failing = new Set(findings.filter(f => f.severity === 'error').map(f => f.element));
  const failed = new Set();
  for (const node of nodes) {
    const id = node['unique-id'];
    const members = reach([id], children);
    const broken = [...members].some(m => failing.has(m)) || (arch.relationships ?? []).some(r => {
      if (!failing.has(r['unique-id'])) return false;
      const h = holderOf(r);
      return h ? members.has(h.container) : endsOf(r).flat().every(e => members.has(e));
    });
    if (broken) failed.add(id);
  }
  // A failing connection between two boxes marks both.
  for (const r of arch.relationships ?? []) if (failing.has(r['unique-id']))
    for (const end of endsOf(r).flat()) failed.add(boxOf(end));
  return {key: 'overview', subtitle: 'Overview', counted: arch, arch: {...arch, nodes, relationships}, findings, failed, elsewhere: 0,
    bands: bandsOf(nodes.map(n => n['unique-id']), relationships, children)};
}

/** The overview's rows: the front door, what it connects to, then the rest. */
function bandsOf(ids, relationships, children) {
  const reached = new Map(ids.map(id => [id, new Set()]));
  for (const r of relationships) for (const [a, b] of endsOf(r)) reached.get(a)?.add(b);
  // The front door is a part outside every group that connects to at least three boxes: the one with the most.
  const door = ids.filter(id => !children.has(id) && reached.get(id).size >= 3)
    .sort((a, b) => reached.get(b).size - reached.get(a).size)[0];
  if (!door) return [{ids}];
  const next = ids.filter(id => reached.get(door).has(id));
  return [{caption: 'Front door', ids: [door]}, {caption: 'What it connects to', ids: next},
    {caption: 'Everything else', ids: ids.filter(id => id !== door && !reached.get(door).has(id))}]
    .filter(band => band.ids.length);
}

function detail(arch, findings, {parents, children}, group, key) {
  const members = reach([group], children);
  const connections = (arch.relationships ?? []).filter(r => endsOf(r).flat().some(e => members.has(e)));
  const touched = connections.flatMap(r => endsOf(r).flat());
  const keep = new Set([...members, ...reach(touched, parents)]);
  const relationships = (arch.relationships ?? []).flatMap(r => {
    const h = holderOf(r);
    if (!h) return connections.includes(r) ? [r] : [];
    const nodes = (h.nodes ?? []).filter(n => keep.has(n));
    if (!keep.has(h.container) || !nodes.length) return [];
    const [type] = Object.keys(r['relationship-type']);
    return [{...r, 'relationship-type': {[type]: {...h, nodes}}}];
  });
  const shown = new Set([...keep, ...relationships.map(r => r['unique-id'])]);
  const here = findings.filter(f => !f.element || shown.has(f.element));
  const elsewhere = findings.filter(f => f.severity === 'error' && !here.includes(f)).length;
  const subtitle = String(arch.nodes.find(n => n['unique-id'] === group)?.name ?? group);
  return {key, subtitle, arch: {...arch, nodes: arch.nodes.filter(n => keep.has(n['unique-id'])), relationships},
    findings: here, failed: new Set(), elsewhere};
}

/** An overview with each top-level group as one box, and a picture of each group. None without groups. */
export function viewsOf(arch, findings) {
  const held = containment(arch);
  const inside = id => reach(held.children.get(id) ?? [], held.children);
  for (const group of held.children.keys()) {
    if (!inside(group).has(group)) continue;
    const other = [...inside(group)].find(id => id !== group && inside(id).has(group)) ?? group;
    throw new Error(`the groups '${group}' and '${other}' contain each other, so there are no views of them`);
  }
  const groups = (arch.nodes ?? []).map(n => n['unique-id'])
    .filter(id => held.children.has(id) && !held.parents.has(id));
  if (!groups.length) return [];
  const keys = new Map();
  for (const group of groups) {
    const key = `view-${group.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')}`;
    const clash = keys.get(key.toLowerCase());
    if (clash) throw new Error(`the groups '${clash.group}' and '${group}' give their views the same file name; rename one`);
    keys.set(key.toLowerCase(), {group, key});
  }
  return [overview(arch, findings, held),
    ...[...keys.values()].map(({group, key}) => detail(arch, findings, held, group, key))];
}

const stemOf = file => basename(outputsFor(file).svg, '.svg');
/** Written into each view: whose it is and which, so a copy or another design's view is never taken for it. */
const markerFor = (file, key) =>
  `<!--tenet-view ${[stemOf(file), key].map(t => encodeURIComponent(t).replaceAll('-', '%2D')).join(' ')}-->\n`;

/** The view files of a design that tenet wrote itself. */
function owned(file) {
  const folder = dirname(file);
  const stem = stemOf(file);
  return readdirSync(folder, {withFileTypes: true})
    .filter(entry => entry.isFile() && entry.name.startsWith(stem) && VIEW.test(entry.name.slice(stem.length)))
    .map(entry => ({path: join(folder, entry.name), key: entry.name.slice(stem.length + 1, -'.svg'.length)}))
    .filter(({path, key}) => {
      try {
        return readFileSync(path, 'utf8').includes(markerFor(file, key));
      } catch {
        return false;   // unreadable, so not shown to be ours
      }
    });
}

const mark = (svg, marker) => svg.replace(/<\/svg>\s*$/, () => `${marker}</svg>\n`);

/** Draw every view beside the design, and remove the views of groups that have gone. */
export async function writeViews(file, {arch, findings, ran, passed}) {
  const stem = outputsFor(file).svg.slice(0, -'.svg'.length);
  const views = viewsOf(arch, findings);
  // Removed first: on a file system that ignores case, a renamed group's old view is the new one's file.
  const removed = owned(file).filter(({key}) => !views.some(v => v.key === key)).map(({path}) => path);
  removed.forEach(path => rmSync(path));
  const written = [];
  for (const view of views) {
    const note = view.elsewhere && !view.findings.some(f => f.severity === 'error')
      ? `✖ ${view.elsewhere} error${view.elsewhere > 1 ? 's' : ''} elsewhere in the design` : undefined;
    const svg = await draw(view.arch, view.findings, {checked: ran, passed, failed: view.failed, labels: arch, counted: view.counted, note,
      subtitle: view.subtitle, bands: view.bands});
    const path = `${stem}.${view.key}.svg`;
    writeOwn(path, mark(svg, markerFor(file, view.key)));
    written.push(path);
  }
  return {written, removed};
}

/** Say on the existing views that they are out of date. */
export function bannerViews(file, lines) {
  for (const {path, key} of owned(file)) {
    const svg = withBanner(readFileSync(path, 'utf8').replace(MARKER, ''), lines);
    writeOwn(path, mark(svg, markerFor(file, key)));
  }
}

/** writeViews, but a failure marks the views out of date and comes back as `error` instead of being thrown. */
export async function tryViews(file, result) {
  try {
    return await writeViews(file, result);
  } catch (failed) {
    const error = `${basename(file)}: views: ${explain(failed)}`;
    bannerViews(file, [error]);
    return {written: [], removed: [], error};
  }
}
