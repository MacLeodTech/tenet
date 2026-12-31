/**
 * A design as a flat list of facts, so two designs can be compared without knowing every key in advance: a key
 * nobody thought of is still a fact, and its change is still seen.
 *
 * Nothing may be lost on the way: every value goes into one fact, no value overwrites another, and two of the same
 * thing stay two. Whatever is dropped here passes as "no change".
 */
import {hopsOf, zonesOf} from './zones.mjs';

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const byText = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
/** The same value with its keys in one order; where lists matter, they are left as written. */
const keyed = v => Array.isArray(v) ? v.map(keyed)
  : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, keyed(v[k])])) : v;
/** The same value written another way, lists in another order among them, reads the same. */
const canon = v => Array.isArray(v) ? v.map(canon).sort(byText)
  : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;

/** The entries of an element's metadata without the key tenet itself writes there. */
const written = (element, own) => [element.metadata ?? []].flat()
  .map(entry => isObject(entry) ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== own)) : entry)
  .filter(entry => !isObject(entry) || Object.keys(entry).length);

export function facts({arch, data = {}, sets = new Map(), pattern}) {
  const all = new Map();
  const put = (path, value, element) => all.set(JSON.stringify(path), {path, value, element});
  const add = (path, value, element) => put(path, canon(value), element);
  /** One of several under a key: a connection written twice, a flow id used twice. */
  const collect = (path, value, element) => {
    const held = all.get(JSON.stringify(path))?.value ?? [];
    put(path, [...held, canon(value)].sort(byText), element);
  };
  const controls = (kind, holder, element, given, mark = requirement => requirement) => {
    for (const [name, domain] of Object.entries(given ?? {})) {
      const {description, requirements = [], ...settings} = domain;
      if (description !== undefined) collect(['wording', kind, holder, name], description, element);
      for (const requirement of requirements)
        collect(['control', kind, holder, requirement.config?.['control-id'] ?? requirement['requirement-url']], mark(requirement), element);
      if (Object.keys(settings).length) collect(['control', kind, holder, `${name} settings`], settings, element);
    }
  };

  const model = zonesOf(arch);
  // What only the context view reads is never more than noted. Without that view these are keys like any other.
  const drawn = arch.context !== undefined;
  const quiet = path => { all.get(JSON.stringify(path)).quiet = true; };
  const walls = new Set(model?.firewalls.map(f => f.id));
  for (const node of arch.nodes) {
    const {'unique-id': id, 'node-type': type, controls: given, metadata, guards, ...rest} = node;
    add(['node', id], type, id);
    controls('node', id, id, given);
    for (const [key, value] of Object.entries(rest)) if (!(walls.has(id) && key === 'environment')) {
      add(['node', id, key], value, id);
      if (drawn && (key === 'notes' || key === 'area')) quiet(['node', id, key]);
    }
    // In a design without zones "guards" is only a key like any other.
    if (guards !== undefined && !walls.has(id)) add(['node', id, 'guards'], guards, id);
    // The checks read the first "runtime" there is, so that one is the part's; anything else is kept as written.
    const entries = written(node);
    const first = entries.findIndex(entry => isObject(entry) && isObject(entry.runtime));
    if (first >= 0) {
      const {runtime, ...beside} = entries[first];
      for (const [key, value] of Object.entries(runtime)) add(['runtime', id, key], value, id);
      entries.splice(first, 1, ...Object.keys(beside).length ? [beside] : []);
    }
    if (entries.length) put(['node', id, 'metadata'], keyed(entries), id);
  }
  for (const f of model?.firewalls ?? []) add(['firewall', f.id], {guards: f.guards, environment: f.environment}, f.id);
  for (const [kind, list] of [['environment', model?.environments ?? []], ['zone', model?.zones ?? []]])
    for (const {id, name, ...settings} of list) {
      add([kind, id], true, id);
      add([kind, id, 'name'], name, id);
      for (const [key, value] of Object.entries(settings)) if (value !== false && value !== null) add([kind, id, key], value, id);
    }

  const relationships = (arch.relationships ?? []).map(relationship => {
    const type = relationship['relationship-type'];
    const {connects, interacts} = type;
    const holder = type['composed-of'] ?? type['deployed-in'];
    const pairs = connects ? [[connects.source?.node, connects.destination?.node]]
      : interacts ? [interacts.nodes].flat().map(node => [interacts.actor, node]) : [];
    return {relationship, type, kind: Object.keys(type).sort().join('+'), holder, pairs};
  });
  const copies = new Map();
  for (const {pairs} of relationships) for (const pair of pairs) copies.set(JSON.stringify(pair), (copies.get(JSON.stringify(pair)) ?? 0) + 1);
  /** What each id stands for, so that what names a relationship is compared by what it names. */
  const called = new Map();
  for (const {relationship, kind, holder, pairs} of relationships) {
    const id = relationship['unique-id'];
    called.set(id, [...called.get(id) ?? [], ...pairs.length ? pairs : [[kind, holder?.container ?? id]]].sort(byText));
  }
  /** What a journey's step stands on. Of several connections between the same parts, which one counts. */
  const stepOn = new Map(relationships.map(({relationship, pairs}) => {
    const id = relationship['unique-id'];
    const several = pairs.some(pair => copies.get(JSON.stringify(pair)) > 1);
    return [id, several ? [called.get(id), canon({protocol: relationship.protocol ?? null, controls: relationship.controls ?? null})] : called.get(id)];
  }));
  // A pattern speaks of relationships by their ids.
  const idsMatter = pattern !== undefined || [...sets.values()].some(rules => rules.some(rule => rule.pattern !== undefined));

  const byId = new Map(relationships.map(found => [found.relationship['unique-id'], found]));
  /** A journey's step as a reader of the change list would write it. */
  const stepSaid = step => {
    const {relationship, pairs = []} = byId.get(step['relationship-unique-id']) ?? {};
    const back = step.direction === 'destination-to-source';
    const several = pairs.some(pair => copies.get(JSON.stringify(pair)) > 1);
    const ends = pairs.map(([a, b]) => back ? `${b} -> ${a}` : `${a} -> ${b}`).join(', ') || String(step['relationship-unique-id']);
    return `${ends}${several && relationship.protocol ? ` (${relationship.protocol})` : ''} "${step.description ?? ''}"`;
  };

  const paired = new Map();
  for (const {relationship, type, kind, holder, pairs} of relationships) {
    const {'unique-id': id, 'relationship-type': ignored, controls: given, metadata, description, name, ...rest} = relationship;
    // Only a connection has a key to say it in; elsewhere it is compared like any other word of the record.
    const {says} = drawn && pairs.length ? rest : {};
    if (drawn && pairs.length) delete rest.says;
    const wording = Object.entries({description, name}).filter(([, value]) => value !== undefined);
    const extra = keyed(written(relationship, 'tenet-crossing'));
    const own = {kind, ...rest, ...extra.length ? {metadata: extra} : {}, ...idsMatter ? {id} : {}};
    for (const [from, to] of pairs) {
      const key = ['connection', from, to];
      const named = all.get(JSON.stringify(key))?.element ?? id;
      const held = all.get(JSON.stringify(key))?.value ?? [];
      put(key, [...new Set([...held, ...rest.protocol ? [rest.protocol] : []])].sort(), named);
      // What the two ends say besides which parts they are, their interfaces for one.
      const {connects, interacts, ...others} = type;
      const ends = connects ? {...connects, source: {...connects.source, node: undefined}, destination: {...connects.destination, node: undefined}}
        : {...interacts, actor: undefined, nodes: undefined};
      collect([...key, 'records'], {...own, ends, ...others}, named);
      if (!idsMatter) collect([...key, 'id'], id, id);
      // With several copies, which of them holds a control counts.
      controls('connection', JSON.stringify([from, to]), named, given,
        copies.get(JSON.stringify([from, to])) > 1 ? requirement => ({protocol: rest.protocol ?? null, requirement}) : undefined);
      for (const [field, value] of wording) collect([...key, field], value, named);
      // With several copies, which of them says what counts.
      if (drawn && copies.get(JSON.stringify([from, to])) > 1) {
        const pair = JSON.stringify([...key, 'says']);
        paired.set(pair, {path: [...key, 'says'], element: named,
          entries: [...paired.get(pair)?.entries ?? [], canon({says: says ?? null, own, controls: given ?? null})]});
      } else if (says !== undefined) {
        collect([...key, 'says'], says, named);
        quiet([...key, 'says']);
      }
      for (const hop of hopsOf(relationship).filter(h => h.from.id === from && h.to.id === to))
        if (hop.borders.length) add(['walls', from, to], hop.firewalls, named);
    }
    if (pairs.length) continue;
    const where = holder ? holder.container : id;
    const {container, nodes, ...held} = holder ?? {};
    collect(['relationship', where], {...own, type: holder ? held : type}, where);
    if (!idsMatter) collect(['relationship', where, 'id'], id, where);
    controls('relationship', where, where, given);
    for (const [field, value] of wording) collect(['relationship', where, field], value, where);
    for (const member of holder ? [holder.nodes].flat() : []) add(['contains', holder.container, member], true, member);
  }

  for (const [key, {path, element, entries}] of paired)
    if (entries.some(entry => entry.says !== null)) all.set(key, {path, element, value: entries.sort(byText), paired: true});

  const {nodes, relationships: listed, controls: given, flows, metadata, ...design} = arch;
  controls('design', '', null, given);
  for (const [key, value] of Object.entries(design)) {
    // Which pictures are drawn is nothing to approve, and the usual one need not be written.
    if (key === 'flow-style' && JSON.stringify([value].flat()) === '["context"]') continue;
    add(['design', key], value, null);
    if (key === 'flow-style') quiet(['design', key]);
  }
  if (drawn) quiet(['design', 'context']);
  const about = keyed(written(arch, 'tenet-zones'));
  if (about.length) put(['design', 'metadata'], about, null);
  if (flows !== undefined && !Array.isArray(flows)) put(['design', 'flows'], keyed(flows), null);
  for (const flow of Array.isArray(flows) ? flows : []) {
    const {'unique-id': id, name, description, controls: own, ...steps} = flow ?? {};
    controls('flow', id, id, own);
    const transitions = Array.isArray(steps.transitions) ? steps.transitions.map(step => isObject(step) && stepOn.has(step['relationship-unique-id'])
      ? {...step, 'relationship-unique-id': stepOn.get(step['relationship-unique-id'])} : step) : steps.transitions;
    collect(['flow', id], {...steps, transitions}, id);
    if (Array.isArray(steps.transitions) && steps.transitions.every(isObject))
      all.get(JSON.stringify(['flow', id])).steps = [...steps.transitions].sort((a, b) => a['sequence-number'] - b['sequence-number']).map(stepSaid);
    for (const [key, value] of [['name', name], ['description', description]]) if (value !== undefined) collect(['flow', id, key], value, id);
  }

  for (const waiver of data.waivers ?? [])
    collect(['waiver', waiver?.control ?? null, waiver?.element ?? 'the design'],
      {...waiver, covers: called.get(waiver?.element) ?? waiver?.element ?? null}, waiver?.element ?? null);
  for (const entry of data.accepted ?? []) collect(['accepted', entry?.file ?? null, entry?.control ?? null, entry?.quote ?? null], entry, null);
  for (const key of ['source', 'version']) if (data.standards?.[key] !== undefined) add(['standards', key], data.standards[key], null);
  for (const [name, rules] of sets) {
    add(['set', name], true, null);
    for (const rule of rules) add(['rule', name, JSON.stringify(keyed(rule))], true, null);
  }
  if (pattern !== undefined) put(['pattern'], keyed(pattern), null);
  return all;
}
