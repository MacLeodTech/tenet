/**
 * Environments, network zones and the firewalls on their borders. Each part's place and each connection's borders
 * are written into the CALM metadata here, so the checks and the pictures read them and nothing works them out twice.
 */
const PLACES = 'tenet-zones', CROSSING = 'tenet-crossing';
/** Outside every environment: people, third parties. */
export const OUTSIDE = ['internet', 'external'];
const KEYS = {environment: ['name', 'production', 'shared'], zone: ['name', 'cloud', 'dmz']};

const FLAGS = ['production', 'shared', 'dmz'];

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A value tenet keeps in an element's metadata, which CALM allows as one map or a list of them. */
function metaOf(element, key) {
  return [element?.metadata ?? []].flat().find(m => isObject(m) && m[key] !== undefined)?.[key] ?? null;
}

function setMeta(element, key, value) {
  element.metadata = isObject(element.metadata) ? {...element.metadata, [key]: value}
    : [...[element.metadata ?? []].flat(), {[key]: value}];
}

export const zonesOf = arch => metaOf(arch, PLACES);
export const hopsOf = relationship => metaOf(relationship, CROSSING) ?? [];

/** Refuse a design that writes what only tenet may: the checks would believe it. */
export function refuseOwnKeys(arch, fail) {
  for (const element of [arch, ...arch.nodes, ...arch.relationships]) for (const key of [PLACES, CROSSING])
    if (metaOf(element, key) !== null) fail(`"${key}" in metadata is written by tenet; take it out`);
}

/** The environments or zones as a list, in the order written. */
function declared(map, what, fail) {
  const key = `${what}s`;
  if (!isObject(map) || !Object.keys(map).length) fail(`"${key}" must be a map of name to settings`, key);
  return Object.entries(map).map(([id, written]) => {
    const settings = written ?? {};
    if (!isObject(settings)) fail(`the settings of ${what} '${id}' must be a map`, key, id);
    const unknown = Object.keys(settings).find(k => !KEYS[what].includes(k));
    // A mistyped "production" must not quietly leave an environment unprotected.
    if (unknown) fail(`${what} '${id}' has no key called '${unknown}'`, key, id);
    if (OUTSIDE.includes(id)) fail(`'${id}' is built in and cannot be declared`, key, id);
    for (const flag of FLAGS) if (settings[flag] !== undefined && typeof settings[flag] !== 'boolean')
      fail(`"${flag}" of ${what} '${id}' is true or false`, key, id);
    return {id, ...settings};
  });
}

function modelOf({environments, zones}, fail) {
  const envs = declared(environments, 'environment', fail).map(e =>
    ({id: e.id, name: String(e.name ?? e.id), production: e.production === true, shared: e.shared === true}));
  const layers = declared(zones, 'zone', fail).map(z =>
    ({id: z.id, name: String(z.name ?? z.id), cloud: z.cloud === undefined ? null : String(z.cloud), dmz: z.dmz === true || z.id === 'dmz'}));
  const outside = OUTSIDE.map(id => ({id, name: id, cloud: null, dmz: false}));
  const seen = new Map();
  for (const [what, ids] of [['an environment', envs.map(e => e.id)], ['a zone', [...layers, ...outside].map(z => z.id)],
    ['a cloud', [...new Set(layers.map(z => z.cloud).filter(c => c !== null))]]])
    for (const id of ids) {
      if (seen.has(id)) fail(`'${id}' is both ${seen.get(id)} and ${what}; give them different names`, 'zones');
      seen.set(id, what);
    }
  return {environments: envs, zones: layers, places: {}, firewalls: []};
}

/** Where each part is, and which parts are firewalls. Every other part must say, so none escapes a rule. */
function placeParts(arch, model, names, fail) {
  const environments = new Map(model.environments.map(e => [e.id, e]));
  const zones = new Map(model.zones.map(z => [z.id, z]));
  for (const node of arch.nodes) {
    const id = node['unique-id'];
    const {zone, environment, guards} = node;
    const known = () => {
      if (environment !== undefined && !environments.has(environment)) fail(`there is no environment called '${environment}'`, 'nodes', id);
    };
    if (guards !== undefined) {
      if (zone !== undefined) fail(`'${id}' guards a border, so it takes no zone`, 'nodes', id);
      if (!Array.isArray(guards) || guards.length !== 2 || guards[0] === guards[1])
        fail(`"guards" of '${id}' names two zones, two clouds or two environments`, 'nodes', id);
      const unknown = guards.find(g => !names.has(g));
      if (unknown !== undefined) fail(`'${id}' guards '${unknown}', which is no zone, cloud or environment`, 'nodes', id);
      // A zone and an environment are never the two sides of one border.
      if (names.get(guards[0]) !== names.get(guards[1]))
        fail(`"guards" of '${id}' names two zones, two clouds or two environments`, 'nodes', id);
      known();
      model.firewalls.push({id, guards, environment: environment ?? null});
    } else if (node.contains !== undefined || arch.relationships.some(r => r['relationship-type']?.['composed-of']?.container === id)) {
      if (zone !== undefined || environment !== undefined)
        fail(`'${id}' holds other parts, so say where each of those is instead`, 'nodes', id);
    } else {
      if (zone === undefined) fail(`'${id}' has no zone`, 'nodes', id);
      const outside = OUTSIDE.includes(zone);
      if (!outside && !zones.has(zone)) fail(`there is no zone called '${zone}'`, 'nodes', id);
      if (!outside && environment === undefined) fail(`'${id}' has no environment`, 'nodes', id);
      if (outside && environment !== undefined) fail(`'${id}' is in '${zone}', outside every environment`, 'nodes', id);
      known();
      const env = environments.get(environment), layer = zones.get(zone);
      model.places[id] = {zone, environment: environment ?? null, cloud: layer?.cloud ?? null,
        production: env?.production ?? false, shared: env?.shared ?? false, dmz: layer?.dmz ?? false};
    }
  }
}

const samePair = (a, b) => a.includes(b[0]) && a.includes(b[1]);

/** The borders between two parts, and the firewalls that stand on one that counts. */
function hop(model, source, destination) {
  const from = {id: source, ...model.places[source]}, to = {id: destination, ...model.places[destination]};
  const differ = key => from[key] !== null && to[key] !== null && from[key] !== to[key];
  const inside = ['zone', 'cloud'].filter(differ).map(key => [from[key], to[key]]);
  const between = differ('environment') ? [[from.environment, to.environment]] : [];
  // A firewall inside one environment does not sit between two.
  const counting = between.length ? between : inside;
  const firewalls = model.firewalls.filter(f => counting.some(pair => samePair(f.guards, pair))
    && (!f.environment || [from.environment, to.environment].includes(f.environment))).map(f => f.id);
  return {from, to, borders: [...inside, ...between], firewalls};
}

/** Read `environments` and `zones` of a design into the architecture's metadata. `fail` reports at a path's line. */
export function applyZones(arch, written, fail) {
  if (written.environments === undefined || written.zones === undefined)
    fail('a zoned design needs both "environments" and "zones"', written.zones === undefined ? 'environments' : 'zones');
  const model = modelOf(written, fail);
  const names = new Map([...OUTSIDE.map(id => [id, 'zone']), ...model.zones.map(z => [z.id, 'zone']),
    ...model.environments.map(e => [e.id, 'environment']), ...model.zones.filter(z => z.cloud !== null).map(z => [z.cloud, 'cloud'])]);
  placeParts(arch, model, names, fail);
  const walls = new Set(model.firewalls.map(f => f.id));
  arch.relationships.forEach((relationship, i) => {
    const {connects, interacts} = relationship['relationship-type'];
    const pairs = connects ? [[connects.source.node, connects.destination.node]]
      : interacts ? [interacts.nodes].flat().map(node => [interacts.actor, node]) : [];
    if (!pairs.length) return;
    for (const end of pairs.flat()) {
      if (walls.has(end)) fail(`'${end}' sits on a border; connect the parts it separates`, 'connects', i);
      if (!model.places[end]) fail(`'${end}' holds other parts; connect one of them`, 'connects', i);
    }
    setMeta(relationship, CROSSING, pairs.map(([a, b]) => hop(model, a, b)));
  });
  setMeta(arch, PLACES, model);
}

/** The design as one environment sees it: without the parts, firewalls and connections of the others. */
export function onlyEnvironment(arch, id) {
  const model = zonesOf(arch);
  if (!model) throw new Error('--environment needs a design with environments and zones');
  if (!model.environments.some(e => e.id === id))
    throw new Error(`there is no environment called '${id}'; the design has ${model.environments.map(e => e.id).join(', ')}`);
  const gone = new Set(arch.nodes.filter(n => n.environment !== undefined && n.environment !== id).map(n => n['unique-id']));
  const relationships = arch.relationships.flatMap(r => {
    const type = r['relationship-type'];
    const [kind] = Object.keys(type);
    const held = type['composed-of'] ?? type['deployed-in'];
    if (held) {
      const nodes = held.nodes.filter(n => !gone.has(n));
      return nodes.length && !gone.has(held.container) ? [{...r, 'relationship-type': {[kind]: {...held, nodes}}}] : [];
    }
    const ends = type.connects ? [type.connects.source.node, type.connects.destination.node]
      : type.interacts ? [type.interacts.actor, type.interacts.nodes].flat() : [];
    return ends.some(end => gone.has(end)) ? [] : [r];
  });
  // A group of the other environment's parts only has nothing left to stand for.
  const holders = list => new Set(list.map(r => (r['relationship-type']['composed-of'] ?? r['relationship-type']['deployed-in'])?.container));
  const emptied = [...holders(arch.relationships)].filter(c => c !== undefined && !holders(relationships).has(c));
  emptied.forEach(c => gone.add(c));
  return {...arch, nodes: arch.nodes.filter(n => !gone.has(n['unique-id'])), relationships};
}
