/**
 * A design as a flat list of facts, so two designs can be compared without knowing every key in advance: a key
 * nobody thought of is still a fact, and its change is still seen. Order never matters.
 */
import {hopsOf, zonesOf} from './zones.mjs';

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
/** The same value written another way reads the same. */
const canon = v => Array.isArray(v) ? v.map(canon).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
const metadataOf = element => Object.assign({}, ...[element.metadata ?? []].flat().filter(isObject));

export function facts({arch, data = {}, sets = new Map(), pattern}) {
  const all = new Map();
  const add = (path, value, element) => all.set(JSON.stringify(path), {path, value: canon(value), element});
  /** Several of a thing under one key: a connection written twice, a control required twice. */
  const collect = (path, value, element) => {
    const held = all.get(JSON.stringify(path))?.value ?? [];
    add(path, [...new Map([...held, canon(value)].map(v => [JSON.stringify(v), v])).values()], element);
  };
  const controls = (holder, element, given) => {
    for (const domain of Object.values(given ?? {}))
      for (const requirement of domain.requirements ?? [])
        collect(['control', holder, requirement.config?.['control-id'] ?? requirement['requirement-url']], requirement, element);
  };

  const model = zonesOf(arch);
  const walls = new Set(model?.firewalls.map(f => f.id));
  for (const node of arch.nodes) {
    const {'unique-id': id, 'node-type': type, controls: given, metadata, guards, ...rest} = node;
    add(['node', id], type, id);
    controls(id, id, given);
    const {runtime, ...extra} = metadataOf(node);
    for (const [key, value] of Object.entries({...rest, ...extra}))
      if (!(walls.has(id) && key === 'environment')) add(['node', id, key], value, id);
    for (const [key, value] of Object.entries(runtime ?? {})) add(['runtime', id, key], value, id);
    // In a design without zones "guards" is only a key like any other.
    if (guards !== undefined && !walls.has(id)) add(['node', id, 'guards'], guards, id);
  }
  for (const f of model?.firewalls ?? []) add(['firewall', f.id], {guards: f.guards, environment: f.environment}, f.id);
  for (const [kind, list] of [['environment', model?.environments ?? []], ['zone', model?.zones ?? []]])
    for (const {id, name, ...settings} of list) {
      add([kind, id], true, id);
      add([kind, id, 'name'], name, id);
      for (const [key, value] of Object.entries(settings)) if (value !== false && value !== null) add([kind, id, key], value, id);
    }

  for (const relationship of arch.relationships ?? []) {
    const {'unique-id': id, 'relationship-type': type, controls: given, protocol, metadata, ...rest} = relationship;
    const {connects, interacts} = type;
    const holder = type['composed-of'] ?? type['deployed-in'];
    const pairs = connects ? [[connects.source.node, connects.destination.node]]
      : interacts ? [interacts.nodes].flat().map(node => [interacts.actor, node]) : [];
    const {'tenet-crossing': crossing, ...extra} = metadataOf(relationship);
    for (const [from, to] of pairs) {
      const key = ['connection', from, to];
      const named = all.get(JSON.stringify(key))?.element ?? id;
      const held = all.get(JSON.stringify(key))?.value ?? [];
      add(key, [...new Set([...held, ...protocol ? [protocol] : []])], named);
      controls(`${from} -> ${to}`, named, given);
      for (const [name, value] of Object.entries({...rest, ...extra})) collect(['connection', from, to, name], value, named);
      for (const hop of hopsOf(relationship).filter(h => h.from.id === from && h.to.id === to))
        if (hop.borders.length) add(['walls', from, to], hop.firewalls, named);
    }
    for (const member of holder ? [holder.nodes].flat() : []) add(['contains', holder.container, member], true, member);
    if (!pairs.length && !holder) add(['relationship', id], {type, protocol, ...rest, ...extra}, id);
  }

  const {nodes, relationships, controls: given, flows, metadata, $schema, $id, ...design} = arch;
  controls('the design', null, given);
  const {'tenet-zones': zones, ...about} = metadataOf(arch);
  for (const [key, value] of Object.entries({...design, ...about})) add(['design', key], value, null);
  for (const flow of Array.isArray(flows) ? flows : []) {
    const {'unique-id': id, name, description, controls: own, ...steps} = flow;
    controls(id, id, own);
    add(['flow', id], steps, id);
    for (const [key, value] of [['name', name], ['description', description]]) if (value !== undefined) add(['flow', id, key], value, id);
  }
  for (const waiver of data.waivers ?? [])
    collect(['waiver', waiver?.control ?? null, waiver?.element ?? 'the design'], waiver, waiver?.element ?? null);
  for (const entry of data.accepted ?? []) collect(['accepted', entry?.file ?? null, entry?.control ?? null, entry?.quote ?? null], entry, null);
  for (const key of ['source', 'version']) if (data.standards?.[key] !== undefined) add(['standards', key], data.standards[key], null);
  for (const [name, rules] of sets) {
    add(['set', name], true, null);
    for (const rule of rules) add(['rule', name, JSON.stringify(canon(rule))], true, null);
  }
  if (pattern !== undefined) add(['pattern'], pattern, null);
  return all;
}
