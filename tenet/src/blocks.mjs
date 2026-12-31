/**
 * Reusable blocks: a node that says `use` stands for the parts of a block file. They are written into the design's
 * data before it is converted, so that everything after sees ordinary nodes and connections.
 */
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {join, relative, sep} from 'node:path';
import {parse} from 'yaml';
import {DesignError} from './design-error.mjs';

const NAME = /^[\w-]+(\/[\w-]+)*$/;
const BLOCK_KEYS = ['title', 'description', 'expose', 'nodes', 'connects'];
const USE_KEYS = ['use', 'name', 'description', 'controls', 'parts', 'environment'];
/** What the context view reads. A design that asks for that view may give these, where the block gave none. */
const DRAWN = ['status', 'area', 'notes'];
/** What a use may say of a part: its wording, more controls, and where it is deployed. Nothing that relaxes a check. */
const PART_KEYS = ['name', 'description', 'controls', 'runtime'];
const DEPLOYED = ['compose-service', 'terraform-address', 'kubernetes-workload'];
const ARROW = /^\s*(.+?)\s*->\s*(.+?)\s*$/;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const controlId = entry => typeof entry === 'string' ? entry : Object.keys(entry ?? {})[0];

/** The block file `name` in the blocks folder, read and checked. `fail` reports at the line that uses it. */
function load(name, blocks, controls, fail) {
  if (typeof name !== 'string' || !NAME.test(name)) fail(`${JSON.stringify(name)} is not a block name`);
  const file = join(blocks.dir, `${name}.yaml`);
  if (!existsSync(file)) fail(`there is no block called '${name}' in ${blocks.source}`);
  // A link must not point the reading somewhere else.
  if (relative(realpathSync(blocks.dir), realpathSync(file)).split(sep)[0] === '..')
    fail(`block '${name}' leads outside the blocks repository`);
  const wrong = message => fail(`block '${name}': ${message}`);
  let block;
  try {
    block = parse(readFileSync(file, 'utf8'), {prettyErrors: false});
  } catch (error) {
    wrong(error.code ? `it is not valid YAML (${error.code})` : 'it cannot be read as YAML');
  }
  if (!isObject(block) || !isObject(block.nodes)) wrong('it needs "nodes", a map of id to part');
  const unknown = Object.keys(block).find(key => !BLOCK_KEYS.includes(key));
  if (unknown) wrong(`it has no key called '${unknown}'`);
  if (block.connects !== undefined && !Array.isArray(block.connects)) wrong('"connects" must be a list');
  if (block.expose !== undefined && !(typeof block.expose === 'string' && Object.hasOwn(block.nodes, block.expose)))
    wrong(`"expose" must name one of its parts`);
  const known = list => [list ?? []].flat().forEach(entry => {
    if (Array.isArray(list) && !controls.has(controlId(entry))) wrong(`unknown control '${controlId(entry)}'`);
  });
  for (const [id, spec] of Object.entries(block.nodes)) {
    if (!isObject(spec)) wrong(`part '${id}' must be a map`);
    if (spec.use !== undefined) wrong(`part '${id}': a block inside a block is not supported`);
    if (spec['unique-id'] !== undefined) wrong(`part '${id}' takes its id from its key, not from 'unique-id'`);
    if (spec.type === undefined && spec['node-type'] === undefined) wrong(`part '${id}' has no type`);
    if ([spec.metadata ?? []].flat().some(m => isObject(m) && m.runtime !== undefined))
      wrong(`part '${id}': write its runtime under "runtime", not under "metadata"`);
    known(spec.controls);
  }
  for (const entry of block.connects ?? []) {
    if (!isObject(entry)) continue;
    if (Object.keys(entry).length !== 1) wrong('each connection has one name and its settings indented under it; check the indentation');
    const detail = Object.values(entry)[0];
    if (detail?.['unique-id'] !== undefined && typeof detail['unique-id'] !== 'string') wrong(`a connection's unique-id must be text`);
    known(detail?.controls);
  }
  return block;
}

/** A block's part with what one use adds to it. Nothing the block says can be changed. */
function added(part, extra, id, name, fail, drawn) {
  if (!isObject(extra)) fail(`the settings of '${id}' must be a map`);
  const out = {...part};
  const taken = key => fail(`'${key}' of '${id}' is set by block '${name}', and a design cannot change it`);
  const refused = key => fail(`'${key}' of '${id}' cannot be set by a design: a use may give a part ${PART_KEYS.join(', ')}, ` +
    `and under runtime ${DEPLOYED.join(', ')}`);
  for (const [key, value] of Object.entries(extra)) {
    if (drawn && DRAWN.includes(key) && Object.hasOwn(part, key)) taken(key);
    if (!PART_KEYS.includes(key) && !(drawn && DRAWN.includes(key))) {
      if (Object.hasOwn(part, key) || (key === 'type' || key === 'node-type')) taken(key);
      refused(key);
    }
    if (key === 'controls') {
      if (!Array.isArray(value) || part.controls !== undefined && !Array.isArray(part.controls))
        fail(`controls added to '${id}' of block '${name}' are written as a list, as the block's must be`);
      out.controls = [...part.controls ?? [], ...value];
    } else if (key === 'runtime') {
      if (!isObject(value) || part.runtime !== undefined && !isObject(part.runtime)) fail(`"runtime" of '${id}' must be a map`);
      for (const inner of Object.keys(value)) {
        if (Object.hasOwn(part.runtime ?? {}, inner)) taken(inner);
        if (!DEPLOYED.includes(inner)) refused(inner);
      }
      out.runtime = {...part.runtime, ...value};
    } else out[key] = value;
  }
  return out;
}

/** A block's controls with the ids its path rules name turned into this use's ids. */
function scoped(controls, block, inside) {
  if (!Array.isArray(controls)) return controls;
  const own = id => typeof id === 'string' && Object.hasOwn(block.nodes, id) ? inside(id) : id;
  return controls.map(entry => {
    if (!isObject(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).map(([id, settings]) => {
      if (!Array.isArray(settings?.enforcement)) return [id, settings];
      return [id, {...settings, enforcement: settings.enforcement.map(check => !isObject(check) ? check : {...check,
        ...(check.from !== undefined && {from: own(check.from)}), ...(check.to !== undefined && {to: own(check.to)}),
        ...(Array.isArray(check['must-pass-id']) && {'must-pass-id': check['must-pass-id'].map(own)})})}];
    }));
  });
}

/**
 * The design with every use written out, as `read` gave it: `line` and `keyLine` answer for the new parts with the
 * line that brought them in, and `from` names the block of each new node and connection.
 */
export function expand(parsed, {blocks, controls}) {
  const {data, line, keyLine} = parsed;
  const from = new Map();
  const uses = Object.entries(isObject(data.nodes) ? data.nodes : {}).filter(([, spec]) => isObject(spec) && spec.use !== undefined);
  if (!uses.length) return {...parsed, from};
  if (!blocks) throw new DesignError('a node with "use" needs "blocks", which says where blocks are', line('nodes', uses[0][0], 'use'));
  if (data.connects !== undefined && data.connects !== null && !Array.isArray(data.connects))
    throw new DesignError('"connects" must be a list', line('connects'));

  const drawn = Object.hasOwn(data, 'context');
  const nodes = new Map(), exposed = new Map(), origins = new Map(), inner = [];
  for (const [id, spec] of Object.entries(data.nodes)) {
    if (!isObject(spec) || spec.use === undefined) {
      if (nodes.has(id)) throw new DesignError(`'${id}' is also a part of a block`, line('nodes', id));
      nodes.set(id, spec);
      continue;
    }
    const failAt = (...path) => message => { throw new DesignError(message, keyLine('nodes', id, ...path)); };
    const fail = failAt('use');
    const unknown = Object.keys(spec).find(key => !USE_KEYS.includes(key) && !(drawn && DRAWN.includes(key)));
    if (unknown) failAt(unknown)(`'${id}' uses a block, so it takes no '${unknown}'; put a part's settings under "parts"`);
    const block = load(spec.use, blocks, controls, fail);
    const parts = spec.parts ?? {};
    if (!isObject(parts)) failAt('parts')('"parts" must be a map of part to settings');
    for (const part of Object.keys(parts))
      if (!Object.hasOwn(block.nodes, part)) failAt('parts', part)(`block '${spec.use}' has no part '${part}'`);

    const inside = part => `${id}.${part}`;
    nodes.set(id, {type: 'system', name: spec.name ?? block.title ?? id,
      ...(spec.description ?? block.description ? {description: spec.description ?? block.description} : {}),
      ...(spec.controls ? {controls: spec.controls} : {}),
      ...Object.fromEntries(DRAWN.flatMap(key => spec[key] === undefined ? [] : [[key, spec[key]]])), contains: Object.keys(block.nodes).map(inside)});
    for (const [part, written] of Object.entries(block.nodes)) {
      const full = inside(part);
      if (Object.hasOwn(data.nodes, full) || nodes.has(full))
        fail(`'${full}' is already a node, and block '${spec.use}' has a part of that name`);
      const theirs = written.controls ? {...written, controls: scoped(written.controls, block, inside)} : {...written};
      const own = Object.hasOwn(parts, part) ? added(theirs, parts[part], part, spec.use, failAt('parts', part), drawn) : theirs;
      if (own.contains) own.contains = [own.contains].flat().map(inside);
      // Where this use runs: each of its parts is there.
      if (spec.environment !== undefined) {
        if (own.environment !== undefined) fail(`block '${spec.use}' already says where '${part}' runs`);
        own.environment = spec.environment;
      }
      nodes.set(full, own);
      from.set(full, spec.use);
      origins.set(full, Object.hasOwn(parts, part) ? ['nodes', id, 'parts', part] : ['nodes', id, 'use']);
    }
    for (const entry of block.connects ?? []) {
      const [pair, detail] = typeof entry === 'string' ? [entry, null] : Object.entries(entry ?? {})[0] ?? [];
      const match = ARROW.exec(pair ?? '');
      if (!match) fail(`block '${spec.use}': a connection is written "a -> b"`);
      const [, source, destination] = match;
      for (const end of [source, destination])
        if (!Object.hasOwn(block.nodes, end)) fail(`block '${spec.use}' connects '${end}', which it does not have`);
      const moved = `${inside(source)} -> ${inside(destination)}`;
      let settings = detail;
      if (isObject(detail)) settings = {...detail,
        ...(detail['unique-id'] && {'unique-id': inside(detail['unique-id'])}),
        ...(detail.controls && {controls: scoped(detail.controls, block, inside)})};
      inner.push({entry: settings === null ? moved : {[moved]: settings}, use: id, block: spec.use,
        id: settings?.['unique-id'] ?? `r-${inside(source)}-${inside(destination)}`});
    }
    exposed.set(id, {part: block.expose === undefined ? null : inside(block.expose), block: spec.use});
    from.set(id, spec.use);
  }

  /** Where a connection to this end lands: on the exposed part when the end is a use. */
  const land = (end, at) => {
    const use = exposed.get(end);
    if (!use) return end;
    if (!use.part) throw new DesignError(`block '${use.block}' exposes no part, so name one, as in '${end}.<part>'`, at);
    return use.part;
  };
  const rewritten = new Map();   // index in "connects" -> [the pair written there, the pair it became]
  const connects = (data.connects ?? []).map((entry, i) => {
    const pair = typeof entry === 'string' ? entry : isObject(entry) ? Object.keys(entry)[0] : null;
    const match = ARROW.exec(pair ?? '');
    // More than one key is a mistake in the indentation: left as written, for the conversion to say so.
    if (!match || typeof entry !== 'string' && Object.keys(entry).length !== 1) return entry;
    const moved = `${land(match[1], line('connects', i))} -> ${land(match[2], line('connects', i))}`;
    if (moved === `${match[1]} -> ${match[2]}`) return entry;
    rewritten.set(i, [pair, moved]);
    return typeof entry === 'string' ? moved : {[moved]: entry[pair]};
  });
  // A connection of a block keeps its id: nothing written in the design may take it, or its label and waivers would move.
  const theirs = new Map(inner.map(one => [one.id, one.block]));
  const taken = (id, at) => {
    if (theirs.has(id)) throw new DesignError(`'${id}' is a connection block '${theirs.get(id)}' already makes`, at);
  };
  connects.forEach((entry, i) => {
    const [pair, detail] = typeof entry === 'string' ? [entry] : Object.entries(entry ?? {})[0] ?? [];
    const match = ARROW.exec(pair ?? '');
    if (match) taken(detail?.['unique-id'] ?? `r-${match[1]}-${match[2]}`, line('connects', i));
  });

  /** A full relationship that connects a use, moved to its exposed part. Containment stays on the container. */
  const relationships = Array.isArray(data.relationships) && data.relationships.map((relationship, i) => {
    taken(relationship?.['unique-id'], line('relationships', i));
    const type = relationship?.['relationship-type'];
    if (!isObject(type)) return relationship;
    const at = line('relationships', i);
    const end = side => side?.node === undefined ? side : {...side, node: land(side.node, at)};
    const {connects: c, interacts} = type;
    return {...relationship, 'relationship-type': {...type,
      ...(isObject(c) && {connects: {...c, source: end(c.source), destination: end(c.destination)}}),
      ...(isObject(interacts) && {interacts: {...interacts,
        actor: land(interacts.actor, at), nodes: [interacts.nodes].flat().map(n => land(n, at))}})}};
  });
  const first = connects.length;
  for (const one of inner) {
    from.set(one.id, one.block);
    connects.push(one.entry);
  }

  /** A step of a journey that names a use, moved to its exposed part as a connection would be. */
  const flows = isObject(data.flows) && Object.fromEntries(Object.entries(data.flows).map(([id, journey]) => [id,
    !Array.isArray(journey?.steps) ? journey : {...journey, steps: journey.steps.map((step, i) => {
      const pairs = isObject(step) ? Object.entries(step) : [];
      const match = pairs.length === 1 ? ARROW.exec(pairs[0][0]) : null;
      if (!match) return step;
      const at = line('flows', id, 'steps', i);
      return {[`${land(match[1], at)} -> ${land(match[2], at)}`]: pairs[0][1]};
    })}]));

  /** A path into the expanded data, as the path in the file it came from. */
  const written = path => {
    if (path[0] === 'nodes' && origins.has(path[1])) return origins.get(path[1]);
    if (path[0] === 'nodes' && path[2] === 'contains' && exposed.has(path[1])) return ['nodes', path[1], 'use'];
    if (path[0] === 'connects' && path[1] >= first) return ['nodes', inner[path[1] - first].use, 'use'];
    const moved = path[0] === 'connects' && rewritten.get(path[1]);
    return moved && path[2] === moved[1] ? [path[0], path[1], moved[0], ...path.slice(3)] : path;
  };
  return {...parsed, from, data: {...data, nodes: Object.fromEntries(nodes), ...(connects.length ? {connects} : {}),
    ...(relationships && {relationships}), ...(flows && {flows})},
    line: (...path) => line(...written(path)), keyLine: (...path) => keyLine(...written(path))};
}
