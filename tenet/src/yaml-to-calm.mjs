import {isDeepStrictEqual} from 'node:util';
import {checkStyle, convertFlows} from './flows.mjs';
import {checkContext, groupBoxes, misspellings} from './context.mjs';
import {isSeq, LineCounter, parseDocument} from 'yaml';
import {expand} from './blocks.mjs';
import {DesignError} from './design-error.mjs';
import {KINDS} from './kinds.mjs';
import {applyZones, refuseOwnKeys} from './zones.mjs';
import {RULE_EXTRA, RULE_WIDTH} from './library.mjs';

const SCHEMA = 'https://calm.finos.org/release/1.2/meta/calm.json';
/** Keys of the short form; everything else at the top level is CALM and passes through. */
const OWN_KEYS = ['approved', 'nodes', 'connects', 'relationships', 'standards', 'blocks', 'waivers', 'accepted', 'pattern',
  'environments', 'zones'];
const CALM_KEYS = ['$schema', '$id', 'title', 'description', 'name', 'unique-id', 'metadata', 'flows', 'controls', 'adrs', 'timelines', 'context', 'flow-style'];

export {DesignError};

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The node ids a full-form CALM relationship names. */
function endpoints(type) {
  const {connects, interacts} = type;
  const holder = type['composed-of'] ?? type['deployed-in'];
  return [connects?.source?.node, connects?.destination?.node, interacts?.actor, ...[interacts?.nodes].flat(),
    holder?.container, ...[holder?.nodes].flat()].filter(id => id !== undefined);
}

const NOT_ON_A_PART = `${RULE_WIDTH} is not put on a part: it limits every firewall rule, and security sets it in the standards`;
const EXTRA_NOT_ON_A_PART = `${RULE_EXTRA} is not put on a part: "tenet rules --against" judges the real firewall rules by it`;

/** Why a CALM controls block cannot be read, or null. What the settings mean is left to CALM. */
function badControls(controls) {
  if (!isObject(controls)) return '"controls" must be a map';
  for (const [name, domain] of Object.entries(controls)) {
    if (!isObject(domain) || !Array.isArray(domain.requirements))
      return `controls '${name}' needs a list called "requirements"`;
    for (const requirement of domain.requirements) {
      if (!isObject(requirement) || (requirement.config !== undefined && !isObject(requirement.config)))
        return `each requirement of controls '${name}' is a map, and so is its "config"`;
      const checks = requirement.config?.enforcement;
      if (checks !== undefined && !(Array.isArray(checks) && checks.every(c => isObject(c) && typeof c.check === 'string')))
        return `the enforcement of controls '${name}' is a list of maps, each naming its "check"`;
    }
  }
  return null;
}

/** What a project did to the library's checks of one control. Added checks only tighten it. */
function changedChecks(own = [], used = []) {
  return own.filter(check => !used.some(other => isDeepStrictEqual(other, check))).map(check => {
    const other = used.find(u => u?.check === check.check);
    if (!other) return `${check.check} check removed`;
    const fields = [...new Set([...Object.keys(check), ...Object.keys(other)])]
      .filter(key => !isDeepStrictEqual(check[key], other[key]));
    return `${check.check} check changed: ${fields.join(', ')}`;
  });
}

/**
 * A control from the library is only checked if it points at the library's own requirement.
 * A project may adapt its checks to its own layout, which is reported so a reviewer sees it.
 */
function reviewControls(arch, library, lineOf, where) {
  const findings = [];
  const holders = [arch, ...arch.nodes, ...arch.relationships, ...(Array.isArray(arch.flows) ? arch.flows : [])];
  for (const holder of holders) {
    if (holder?.controls === undefined) continue;
    const bad = badControls(holder.controls);
    if (bad) throw new DesignError(bad, lineOf(holder));
    for (const domain of Object.values(holder.controls)) {
      for (const requirement of domain.requirements) {
        const id = requirement?.config?.['control-id'];
        if (id === RULE_WIDTH) throw new DesignError(NOT_ON_A_PART, lineOf(holder));
        if (id === RULE_EXTRA) throw new DesignError(EXTRA_NOT_ON_A_PART, lineOf(holder));
        const own = library.controls.get(id);
        if (!own) continue;
        if (requirement['requirement-url'] !== own.requirementUrl)
          throw new DesignError(`${id} on '${holder['unique-id'] ?? 'the design'}' must use the library's requirement-url, ${own.requirementUrl}`,
            where(holder === arch ? null : holder['unique-id'], id));
        const element = holder === arch ? null : holder['unique-id'] ?? null;
        for (const change of changedChecks(own.config.enforcement, [requirement.config.enforcement ?? []].flat()))
          findings.push({severity: 'warning', source: 'standards', element, control: id,
            message: `not checked as the library defines it: ${change}`, file: null, line: null});
      }
    }
  }
  return findings;
}

/** YAML text as data, with a way to find the line of any value. */
function read(text) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, {lineCounter, prettyErrors: false});
  const lineAt = offset => lineCounter.linePos(offset).line;
  if (doc.errors.length) throw new DesignError(doc.errors[0].message, lineAt(doc.errors[0].pos[0]));
  let data;
  try {
    data = doc.toJS();
  } catch (error) { // an alias with no anchor, or too many aliases
    const alias = /\*[^\s,\]}]+/.exec(text);
    throw new DesignError(error.message, alias ? lineAt(alias.index) : 1);
  }
  if (data === null || data === undefined) throw new DesignError('the file is empty');
  if (!isObject(data)) throw new DesignError('the file must be a map with a "nodes" key', 1);

  /** Line of the value at a path, or of its closest parent. */
  const line = (...path) => {
    for (let n = path.length; n >= 0; n--) {
      const node = n ? doc.getIn(path.slice(0, n), true) : doc.contents;
      if (node?.range) return lineAt(node.range[0]);
    }
    return null;
  };

  /** Line of the key that names the value at a path: where a reader looks for it. */
  const keyLine = (...path) => {
    const parent = path.length > 1 ? doc.getIn(path.slice(0, -1), true) : doc.contents;
    const pair = parent?.items?.find(item => String(item.key?.value ?? item.key) === String(path.at(-1)));
    return pair?.key?.range ? lineAt(pair.key.range[0]) : line(...path);
  };

  return {doc, data, line, keyLine};
}

/**
 * Where each part and each control of a design is written, as `where(element, control)`: the line of the
 * control's entry, else of the part, else of the title.
 */
function locator({data, line, keyLine}, arch) {
  const parts = new Map(), controls = new Map();
  const key = (element, control) => JSON.stringify([element, control]);
  /** The controls written at a path, in the short list form or CALM's map form. */
  const note = (element, path, written) => {
    const at = (id, ...rest) => {
      if (id !== undefined && !controls.has(key(element, id))) controls.set(key(element, id), line(...path, ...rest));
    };
    if (Array.isArray(written))
      written.forEach((entry, i) => at(typeof entry === 'string' ? entry : Object.keys(entry ?? {})[0], i));
    else if (isObject(written))
      for (const [name, domain] of Object.entries(written))
        [domain?.requirements ?? []].flat().forEach((r, i) => at(r?.config?.['control-id'], name, 'requirements', i));
  };
  for (const [id, spec] of Object.entries(data.nodes ?? {})) {
    parts.set(id, keyLine('nodes', id));
    note(id, ['nodes', id, 'controls'], spec?.controls);
  }
  // Connections come out of convert in this order: what "contains" makes, "connects", then "relationships".
  let next = 0;
  for (const [id, spec] of Object.entries(data.nodes ?? {})) {
    if (spec?.contains) parts.set(arch.relationships[next++]['unique-id'], keyLine('nodes', id, 'contains'));
  }
  (data.connects ?? []).forEach((entry, i) => {
    const id = arch.relationships[next++]['unique-id'];
    parts.set(id, line('connects', i));
    const pair = isObject(entry) ? Object.keys(entry)[0] : null;
    if (pair) note(id, ['connects', i, pair, 'controls'], entry[pair]?.controls);
  });
  for (const [list, items] of [['relationships', data.relationships], ['flows', data.flows]]) {
    (Array.isArray(items) ? items : []).forEach((item, i) => {
      const id = item?.['unique-id'];
      if (id === undefined) return;
      parts.set(id, line(list, i));
      note(id, [list, i, 'controls'], item.controls);
    });
  }
  if (isObject(data.flows)) for (const [id, journey] of Object.entries(data.flows)) {
    parts.set(id, keyLine('flows', id));
    note(id, ['flows', id, 'controls'], journey?.controls);
  }
  note(null, ['controls'], data.controls);
  const top = Object.hasOwn(data, 'title') ? keyLine('title') : line() ?? 1;
  return (element, control) => controls.get(key(element ?? null, control)) ?? parts.get(element) ?? top;
}

/**
 * The standards a design names, or null. Read before conversion, because they decide the control library.
 */
export function readStandards(text) {
  const {data, line} = read(text);
  const misspelled = Object.keys(data).find(key => key !== 'standards' && /^standards?$/i.test(key));
  if (misspelled) throw new DesignError(`write "standards", not "${misspelled}"`, line(misspelled));
  if (!Object.hasOwn(data, 'standards')) return null;
  const {standards} = data;
  const fail = message => { throw new DesignError(message, line('standards')); };
  if (!isObject(standards)) fail('"standards" must be a map with source, version and sets');
  const unknown = Object.keys(standards).find(key => !['source', 'version', 'sets'].includes(key));
  if (unknown) fail(`"standards" has no key called '${unknown}'`);
  const {source, version, sets} = standards;
  if (typeof source !== 'string' || !source) fail('"standards" needs a source');
  if (version !== undefined && typeof version !== 'string') fail('put the standards version in quotes');
  if (!Array.isArray(sets) || !sets.length || !sets.every(name => typeof name === 'string'))
    fail('"standards" needs a list of sets to apply');
  return {source, version, sets};
}

/** Where a design's blocks are, or null. */
export function readBlocks(text) {
  const {data, line} = read(text);
  if (!Object.hasOwn(data, 'blocks')) return null;
  const fail = message => { throw new DesignError(message, line('blocks')); };
  if (!isObject(data.blocks)) fail('"blocks" must be a map with a source, and a version for one from Git');
  const unknown = Object.keys(data.blocks).find(key => !['source', 'version'].includes(key));
  if (unknown) fail(`"blocks" has no key called '${unknown}'`);
  const {source, version} = data.blocks;
  if (typeof source !== 'string' || !source) fail('"blocks" needs a source');
  if (version !== undefined && typeof version !== 'string') fail('put the blocks version in quotes');
  return {source, version};
}

/** Which approved design this one is compared with, or null. */
export function readApproved(text) {
  const {data, line} = read(text);
  if (!Object.hasOwn(data, 'approved')) return null;
  const fail = message => { throw new DesignError(message, line('approved')); };
  if (!isObject(data.approved)) fail('"approved" must be a map with a source, a version and the design');
  const unknown = Object.keys(data.approved).find(key => !['source', 'version', 'design'].includes(key));
  if (unknown) fail(`"approved" has no key called '${unknown}'`);
  const {source, version, design} = data.approved;
  if (typeof source !== 'string' || !source) fail('"approved" needs a source');
  if (typeof design !== 'string' || !design) fail('"approved" needs the path of the design in it');
  if (version !== undefined && typeof version !== 'string') fail('put the approved version in quotes');
  return {source, version, design};
}

export function convert(text, library) {
  const written = read(text);
  const parsed = expand(written, library);
  const {doc, data, line, keyLine} = parsed;

  if (data.nodes !== undefined && !isObject(data.nodes))
    throw new DesignError('"nodes" must be a map of id to node', line('nodes'));
  const nodeMap = data.nodes ?? {};
  const ids = new Set(Object.keys(nodeMap));
  const requireNode = (id, where) => {
    if (!ids.has(id)) throw new DesignError(`no node called '${id}'`, where);
  };

  /** A list entry such as `- ID` or `- ID: value`. Extra keys mean the indentation is wrong. */
  const single = (entry, at, what) => {
    if (typeof entry === 'string') return [entry, null];
    const pairs = isObject(entry) ? Object.entries(entry) : [];
    if (pairs.length !== 1)
      throw new DesignError(`each ${what} has one name and its settings indented under it; check the indentation`, at);
    return pairs[0];
  };

  /** A list of control names, or CALM's own map form, which passes through. */
  const expandControls = (list, path) => {
    if (isObject(list)) {
      const bad = badControls(list);
      if (bad) throw new DesignError(bad, line(...path));
      return list;
    }
    if (!Array.isArray(list)) throw new DesignError('"controls" must be a list', line(...path));
    const out = {};
    list.forEach((entry, i) => {
      const [id, overrides] = single(entry, line(...path, i), 'control');
      if (overrides !== null && !isObject(overrides))
        throw new DesignError(`the settings of '${id}' must be a map`, line(...path, i));
      if (id === RULE_WIDTH) throw new DesignError(NOT_ON_A_PART, line(...path, i));
      if (id === RULE_EXTRA) throw new DesignError(EXTRA_NOT_ON_A_PART, line(...path, i));
      const control = library.controls.get(id);
      if (!control) throw new DesignError(
        `unknown control '${id}'; the library has ${[...library.controls.keys()].join(', ')}`, line(...path, i));
      out[control.domain] ??= {description: `${control.domain} controls`, requirements: []};
      out[control.domain].requirements.push({
        'requirement-url': control.requirementUrl,
        config: structuredClone({...control.config, ...overrides}),
      });
    });
    const bad = badControls(out);
    if (bad) throw new DesignError(bad, line(...path));
    return out;
  };

  const relationships = [];
  const used = new Set();
  const uniqueId = base => {
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  };

  const nodes = Object.entries(nodeMap).map(([id, spec]) => {
    if (!isObject(spec)) throw new DesignError(`node '${id}' must be a map`, line('nodes', id));
    const {type, 'node-type': nodeType = type, name = id, description = String(name), controls, contains, runtime, ...rest} = spec;
    if (!nodeType) throw new DesignError(`node '${id}' has no type`, keyLine('nodes', id));
    if (typeof nodeType !== 'string') throw new DesignError(`the type of node '${id}' must be text`, line('nodes', id));
    if (rest.icon !== undefined && !(typeof rest.icon === 'string' && Object.hasOwn(KINDS, rest.icon)))
      throw new DesignError(`"icon" of node '${id}' is not one of ${Object.keys(KINDS).join(', ')}`, line('nodes', id, 'icon'));
    if (contains && !Array.isArray(contains))
      throw new DesignError(`"contains" of node '${id}' must be a list`, line('nodes', id, 'contains'));
    const node = {'unique-id': id, 'node-type': nodeType, name: String(name), description, ...rest};
    delete node.type;
    if (runtime !== undefined) {
      if (!isObject(runtime)) throw new DesignError(`"runtime" of node '${id}' must be a map`, line('nodes', id, 'runtime'));
      // CALM keeps this in metadata, which is either a list of maps or one map.
      node.metadata = isObject(node.metadata) ? {...node.metadata, runtime} : [...[node.metadata ?? []].flat(), {runtime}];
    }
    if (controls) node.controls = expandControls(controls, ['nodes', id, 'controls']);
    if (contains) {
      contains.forEach((member, i) => requireNode(member, line('nodes', id, 'contains', i)));
      relationships.push({'unique-id': uniqueId(`c-${id}`),
        'relationship-type': {'composed-of': {container: id, nodes: contains}}});
    }
    return node;
  });

  const connects = data.connects ?? [];
  if (written.data.connects !== undefined && !isSeq(doc.get('connects', true)))
    throw new DesignError('"connects" must be a list', line('connects'));
  connects.forEach((entry, i) => {
    const at = line('connects', i);
    const [pair, detail] = single(entry, at, 'connection');
    if (detail !== null && typeof detail !== 'string' && !isObject(detail))
      throw new DesignError(`'${pair}' takes a protocol or a map`, at);
    const match = /^\s*(.+?)\s*->\s*(.+?)\s*$/.exec(pair ?? '');
    if (!match) throw new DesignError('a connection is written "a -> b"', at);
    const [, source, destination] = match;
    requireNode(source, at);
    requireNode(destination, at);
    const {controls, 'unique-id': id, ...rest} = isObject(detail) ? detail : detail ? {protocol: detail} : {};
    const relationship = {
      'unique-id': uniqueId(id ?? `r-${source}-${destination}`),
      'relationship-type': {connects: {source: {node: source}, destination: {node: destination}}},
      ...rest,
    };
    if (controls) relationship.controls = expandControls(controls, ['connects', i, pair, 'controls']);
    relationships.push(relationship);
  });
  const full = data.relationships ?? [];
  if (!Array.isArray(full)) throw new DesignError('"relationships" must be a list', line('relationships'));
  full.forEach((relationship, i) => {
    const at = line('relationships', i);
    if (!isObject(relationship?.['relationship-type']))
      throw new DesignError('a full relationship is a map with a "relationship-type"', at);
    if (!relationship['unique-id']) throw new DesignError('a full relationship needs a "unique-id"', at);
    endpoints(relationship['relationship-type']).forEach(id => requireNode(String(id), at));
    relationships.push(relationship);
  });
  if (data.pattern !== undefined && typeof data.pattern !== 'string')
    throw new DesignError('"pattern" must be a file name', line('pattern'));

  if (data.waivers !== undefined && !Array.isArray(data.waivers))
    throw new DesignError('"waivers" must be a list', line('waivers'));
  if (data.accepted !== undefined && !Array.isArray(data.accepted))
    throw new DesignError('"accepted" must be a list', line('accepted'));

  checkContext(data, (message, ...path) => { throw new DesignError(message, line(...path)); });
  // Journeys written by the names of parts become CALM's list; one written as CALM's list passes through.
  const journeys = isObject(data.flows) ? convertFlows(data.flows, {nodes: ids, relationships, controls: expandControls,
    fail: (message, ...path) => { throw new DesignError(message, path.length === 2 ? keyLine(...path) : line(...path)); }}) : null;

  const passThrough = Object.fromEntries(Object.entries(data).filter(([key]) => !OWN_KEYS.includes(key)));
  // The design as a whole takes the same short list as a part does.
  if (Array.isArray(data.controls)) passThrough.controls = expandControls(data.controls, ['controls']);
  if (Object.hasOwn(data, 'context')) passThrough.context = data.context ?? {};
  if (journeys) {
    passThrough.flows = journeys;
    // Written by name, journeys are drawn without being asked to be.
    passThrough['flow-style'] ??= 'context';
  }
  const arch = {$schema: SCHEMA, ...passThrough, nodes, relationships};
  refuseOwnKeys(arch, message => { throw new DesignError(message, line('relationships')); });
  if (data.environments !== undefined || data.zones !== undefined)
    applyZones(arch, data, (message, ...path) => {
      // Connections of "connects" come after those "contains" makes.
      if (path[0] === 'connects') path = ['connects', path[1] - relationships.filter(r => r['relationship-type']['composed-of']).length];
      throw new DesignError(message, path[0] === 'nodes' ? keyLine(...path) : line(...path));
    });

  checkStyle(arch, (message, ...path) => { throw new DesignError(message, keyLine(...path)); });

  // Node and connection controls were checked above, with their lines; these are the other places.
  const where = locator(parsed, arch);
  const lineOf = holder => {
    if (holder === arch) return line('controls');
    for (const list of ['flows', 'relationships']) {
      const i = Array.isArray(data[list]) ? data[list].indexOf(holder) : -1;
      if (i >= 0) return line(list, i, 'controls');
      if (list === 'flows' && journeys?.includes(holder)) return line('flows', holder['unique-id'], 'controls');
    }
    return where(holder['unique-id'], null);
  };
  const changed = reviewControls(arch, library, lineOf, where);

  const keyFindings = Object.keys(data).filter(key => !OWN_KEYS.includes(key) && !CALM_KEYS.includes(key))
    .map(key => ({severity: 'warning', source: 'validate', element: null, control: null,
      message: `"${key}" is not a known key, so it does nothing here; check the spelling`, file: null, line: keyLine(key)}));
  if (arch.context) groupBoxes(arch, parsed.from, (message, id) => { throw new DesignError(message, keyLine('nodes', id)); });
  const slips = arch.context ? misspellings(arch).map(({element, key, meant}) => ({severity: 'warning', source: 'validate',
    element, control: null, message: `"${key}" is not a key the context view reads; did you mean "${meant}"?`, file: null,
    line: where(element, null)})) : [];
  return {arch, meta: {blocks: parsed.from, pattern: data.pattern ?? null, waivers: data.waivers ?? [], accepted: data.accepted ?? []},
    findings: [...keyFindings, ...slips, ...changed], where};
}
