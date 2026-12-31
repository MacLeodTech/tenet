/**
 * The context view: the solution on one page. A design asks for it with "context", and says of its parts and
 * connections what only that page needs.
 */
export const STATUSES = ['new', 'retained', 'retiring', 'planned', 'transitional', 'out-of-scope'];
export const AREAS = ['people', 'inbound', 'solution', 'outbound', 'supporting'];

import {zonesOf} from './zones.mjs';

const DRAWN = ['status', 'area', 'notes', 'says'];

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = v => typeof v === 'string' && v.trim() !== '';

/** One letter added, left out, changed or swapped with the next. */
function oneOff(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const rest = (x, y) => a.slice(x) === b.slice(y);
  return rest(i + 1, i + 1) || rest(i + 1, i) || rest(i, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(i + 2, i + 2));
}

/** Keys of parts and connections that look like ones the page reads, so that a slip does not leave something off it. */
export function misspellings(arch) {
  return [...arch.nodes, ...arch.relationships].flatMap(element => Object.keys(element).flatMap(key => {
    if (DRAWN.includes(key)) return [];
    const meant = DRAWN.find(name => key.toLowerCase() === name || oneOff(key.toLowerCase(), name));
    return meant ? [{element: element['unique-id'], key, meant}] : [];
  }));
}

/**
 * Refuse a value the page could not show. `data` is the design with its blocks written out, and `fail` reports at
 * a path in it. A design without "context" may use these names for anything, so it is not looked at.
 */
export function checkContext(data, fail) {
  if (!Object.hasOwn(data, 'context')) return;
  const context = data.context ?? {};
  if (!isObject(context)) fail('"context" must be a map; {} is enough', 'context');
  const unknown = Object.keys(context).find(key => key !== 'banner');
  if (unknown !== undefined) fail(`"context" has no key called '${unknown}'`, 'context', unknown);
  if (context.banner !== undefined && !isText(context.banner)) fail('"banner" must be text', 'context', 'banner');

  const oneOf = (values, spec, key, what, path) => {
    if (spec[key] !== undefined && !values.includes(spec[key]))
      fail(`"${key}" of ${what} is one of ${values.join(', ')}`, ...path, key);
  };
  const connection = (spec, what, path) => {
    if (!isObject(spec)) return;
    oneOf(STATUSES, spec, 'status', what, path);
    if (spec.says !== undefined && !isText(spec.says)) fail(`"says" of ${what} must be text`, ...path, 'says');
  };

  for (const [id, spec] of Object.entries(data.nodes ?? {})) {
    if (!isObject(spec)) continue;
    oneOf(STATUSES, spec, 'status', `'${id}'`, ['nodes', id]);
    oneOf(AREAS, spec, 'area', `'${id}'`, ['nodes', id]);
    if (spec.notes !== undefined && !(Array.isArray(spec.notes) && spec.notes.every(isText)))
      fail(`"notes" of '${id}' must be a list of texts`, 'nodes', id, 'notes');
  }
  [data.connects ?? []].flat().forEach((entry, i) => {
    const [pair, detail] = isObject(entry) ? Object.entries(entry)[0] ?? [] : [];
    if (pair !== undefined) connection(detail, `'${pair}'`, ['connects', i, pair]);
  });
  [data.relationships ?? []].flat().forEach((relationship, i) =>
    connection(relationship, `'${relationship?.['unique-id']}'`, ['relationships', i]));
}

const idOf = node => node['unique-id'];
const holderOf = r => r['relationship-type']?.['composed-of'] ?? r['relationship-type']?.['deployed-in'];
const endsOf = r => {
  const {connects, interacts} = r['relationship-type'] ?? {};
  if (connects) return [[connects.source?.node, connects.destination?.node]];
  return interacts ? [interacts.nodes ?? []].flat().map(node => [interacts.actor, node]) : [];
};
const runtimeOf = node => [node.metadata ?? []].flat().find(m => isObject(m?.runtime))?.runtime ?? {};
const external = node => runtimeOf(node).external === true || node.zone === 'internet' || node.zone === 'external';

/**
 * The page's boxes: one for each part no other holds, with the copies of one block in different environments as one.
 * Firewalls are left out. `blocks` is node id to block name, and `fail` reports at a part.
 */
export function groupBoxes(arch, blocks, fail) {
  const walls = new Set(zonesOf(arch)?.firewalls.map(f => f.id));
  const nodes = new Map(arch.nodes.map(n => [idOf(n), n]));
  const children = new Map(), all = new Map(), held = new Set();
  for (const r of arch.relationships ?? []) {
    const holder = holderOf(r);
    // What a firewall holds has a box of its own, since the firewall has none.
    if (!holder || walls.has(holder.container)) continue;
    for (const member of [holder.nodes ?? []].flat()) if (nodes.has(member)) {
      all.set(holder.container, [...all.get(holder.container) ?? [], member]);
      // A part held twice is shown by the first to hold it.
      if (held.has(member)) continue;
      held.add(member);
      children.set(holder.container, [...children.get(holder.container) ?? [], member]);
    }
  }
  const seen = new Set();
  const under = id => (children.get(id) ?? []).flatMap(child => {
    if (seen.has(child)) return [];
    seen.add(child);
    return [nodes.get(child), ...under(child)];
  });
  // Everything inside, however many hold it: what a box says is inside it.
  const within = id => {
    const found = new Set(), queue = [...all.get(id) ?? []];
    while (queue.length) {
      const next = queue.pop();
      if (found.has(next)) continue;
      found.add(next);
      queue.push(...all.get(next) ?? []);
    }
    return arch.nodes.filter(n => found.has(idOf(n)) && !walls.has(idOf(n)));
  };
  const tops = arch.nodes.filter(n => !held.has(idOf(n)) && !walls.has(idOf(n)))
    .map(node => ({node, members: under(idOf(node)).filter(m => !walls.has(idOf(m))), within: within(idOf(node))}));
  const lost = arch.nodes.find(n => held.has(idOf(n)) && !seen.has(idOf(n)));
  if (lost) fail(`'${idOf(lost)}' is in parts that hold each other, so it has no box on the context view`, idOf(lost));

  // Where a use of a block runs: the one environment its parts name.
  const useOf = top => {
    const block = blocks.get(idOf(top.node));
    const places = [...new Set(top.members.map(m => m.environment).filter(e => e !== undefined))];
    return block && top.members.length && places.length === 1 ? {block, environment: places[0]} : null;
  };
  const uses = new Map();
  for (const top of tops) {
    const use = useOf(top);
    if (use) uses.set(use.block, [...uses.get(use.block) ?? [], {top, environment: use.environment}]);
  }
  const merged = new Map();
  for (const [block, list] of uses)
    // Two in one environment are two things, such as two databases from one block.
    if (new Set(list.map(u => u.environment)).size === list.length)
      for (const {top} of list) merged.set(top, {block, tops: list.map(u => u.top)});

  return tops.flatMap(top => {
    const group = merged.get(top) ?? {tops: [top]};
    if (group.tops[0] !== top) return [];
    const holders = group.tops.map(t => t.node);
    const areas = [...new Set(holders.map(n => n.area).filter(a => a !== undefined))];
    if (areas.length > 1) fail(`the uses of block '${group.block}' are one box on the context view, so they cannot name different "area"s`,
      idOf(holders.find(n => n.area === areas[1])));
    const names = [...new Set(holders.map(n => n.name))];
    return [{id: idOf(holders[0]), name: names.length === 1 ? names[0] : group.block, area: areas[0], holders,
      members: group.tops.flatMap(t => t.members), within: [...new Set(group.tops.flatMap(t => t.within))], uses: group.tops}];
  });
}

/** How many parts have each status, in the order of STATUSES, or null. */
const counted = statuses => {
  const counts = STATUSES.map(status => [status, statuses.filter(s => s === status).length]).filter(([, n]) => n);
  return counts.length ? counts : null;
};

/** The first of these that either end has is the line's. */
const CARRIED = ['retiring', 'planned', 'transitional', 'new'];

/** What the context view shows of a design, with nothing placed yet. */
export function contextModel(arch, findings, blocks = new Map()) {
  const groups = groupBoxes(arch, blocks, message => { throw new Error(message); });
  const boxOf = new Map();
  for (const group of groups) for (const node of [...group.holders, ...group.members]) boxOf.set(idOf(node), group);

  const holds = new Set((arch.relationships ?? []).flatMap(r => holderOf(r)?.container ?? []));
  const outside = group => {
    const leaves = group.members.filter(m => !holds.has(idOf(m)));
    return group.holders.every(external) || (leaves.length > 0 && leaves.every(external));
  };
  const person = group => group.holders.every(n => n['node-type'] === 'actor');
  const connections = (arch.relationships ?? []).flatMap(r => endsOf(r).map(([from, to]) =>
    ({r, from: boxOf.get(from), to: boxOf.get(to), ends: [from, to]}))).filter(c => c.from && c.to);
  const areaOf = group => group.area ?? (person(group) ? 'people' : !outside(group) ? 'solution'
    : connections.some(c => c.from === group && c.to !== group && !outside(c.to) && !person(c.to)) ? 'inbound' : 'outbound');

  // A part and whatever holds it: a connection to a part of something retiring is retiring too.
  const nodes = new Map(arch.nodes.map(n => [idOf(n), n]));
  const holdersOf = new Map();
  for (const r of arch.relationships ?? []) for (const member of [holderOf(r)?.nodes ?? []].flat())
    holdersOf.set(member, [...holdersOf.get(member) ?? [], holderOf(r).container]);
  const statusesOf = id => {
    const seen = new Set(), queue = [id];
    while (queue.length) {
      const next = queue.pop();
      if (seen.has(next) || !nodes.has(next)) continue;
      seen.add(next);
      queue.push(...holdersOf.get(next) ?? []);
    }
    return [...seen].map(one => nodes.get(one).status);
  };

  const failing = new Set(findings.filter(f => f.severity === 'error').map(f => f.element));
  const failed = new Set();
  for (const r of arch.relationships ?? []) if (failing.has(idOf(r))) {
    const holder = holderOf(r);
    for (const end of holder ? [holder.container] : endsOf(r).flat()) if (boxOf.has(end)) failed.add(boxOf.get(end));
  }

  // As much of the first of a box's parts as says what to draw it as. A person is not marked outside.
  const drawnAs = group => {
    const [first] = group.holders;
    return {'node-type': first['node-type'], ...first.icon !== undefined && {icon: first.icon}, metadata: [{runtime: {
      'terraform-address': runtimeOf(first)['terraform-address'], external: outside(group) && first['node-type'] !== 'actor'}}]};
  };

  const boxes = groups.map(group => {
    const statuses = [...new Set(group.holders.map(n => n.status))];
    const status = statuses.length === 1 ? statuses[0] ?? null : null;
    // A part of one block is one part, however many environments it is in.
    const parts = new Set();
    for (const use of group.uses) {
      if (use.node.status !== undefined && use.node.status !== status) parts.add(JSON.stringify(['', use.node.status]));
      for (const member of use.within) if (member.status !== undefined && member.status !== status) {
        const id = idOf(member), prefix = `${idOf(use.node)}.`;
        parts.add(JSON.stringify([id.startsWith(prefix) ? id.slice(prefix.length) : id, member.status]));
      }
    }
    return {id: group.id, name: group.name, type: group.holders[0]['node-type'], node: drawnAs(group), area: areaOf(group), external: outside(group),
      status, inside: counted([...parts].map(p => JSON.parse(p)[1])),
      notes: [...new Set(group.holders.flatMap(n => n.notes ?? []))],
      failed: failed.has(group) || [...group.holders, ...group.within].some(n => failing.has(idOf(n)))};
  });

  // Two boxes of one name, such as two uses of a block, could not be told apart on the page or in the key.
  const named = new Map();
  for (const box of boxes) named.set(box.name, (named.get(box.name) ?? 0) + 1);
  for (const box of boxes) if (named.get(box.name) > 1) box.name = `${box.name} (${box.id})`;

  const lines = new Map(), inner = [];
  for (const {r, from, to, ends} of connections) {
    if (from === to) {
      if (r.status !== undefined) inner.push(r.status);
      continue;
    }
    const key = JSON.stringify([from.id, to.id].sort());
    const line = lines.get(key) ?? {n: lines.size + 1, from: from.id, to: to.id, heads: {from: false, to: false}, all: [], entries: []};
    lines.set(key, line);
    line.heads[line.from === from.id ? 'to' : 'from'] = true;
    const carried = ends.flatMap(statusesOf);
    const status = r.status ?? CARRIED.find(s => carried.includes(s)) ?? null;
    line.all.push(status);
    const entry = {says: r.says ?? r.protocol ?? 'connects', from: from.id, to: to.id, status};
    if (!line.entries.some(e => JSON.stringify(e) === JSON.stringify(entry))) line.entries.push(entry);
  }

  const walls = new Set(zonesOf(arch)?.firewalls.map(f => f.id));
  return {title: arch.title ?? 'Context', banner: arch.context?.banner ?? null, boxes,
    lines: [...lines.values()].map(({all, ...line}) => ({...line, status: all.every(s => s === all[0]) ? all[0] : null})),
    inner: counted(inner),
    walls: counted(arch.nodes.filter(n => walls.has(idOf(n))).map(n => n.status)),
    errors: findings.filter(f => f.severity === 'error').length, unverified: findings.filter(f => f.unverified).length};
}
