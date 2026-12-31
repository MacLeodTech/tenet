/**
 * Journeys. A design writes each as steps between parts by name; this turns them into CALM "flows", which name
 * connections by their ids. A step only ever uses a connection the design already has.
 */
import {zonesOf} from './zones.mjs';

export const STYLES = ['context', 'steps', 'zones'];
const KEYS = ['name', 'description', 'controls', 'steps'];
const ARROW = /^\s*(.+?)\s*->\s*(.+?)\s*$/;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = v => typeof v === 'string' && v.trim() !== '';

/** The styles a design asks for, or none: a design that asks for nothing about journeys gets no pictures. */
export const stylesOf = arch => arch['flow-style'] === undefined ? [] : [arch['flow-style']].flat();

/** Refuse a "flow-style" nothing could be drawn for. */
export function checkStyle(arch, fail) {
  const asked = arch['flow-style'];
  if (asked === undefined) return;
  const list = [asked].flat();
  if (!list.length || !list.every(style => STYLES.includes(style)))
    fail('"flow-style" is context, steps or zones, or a list of them', 'flow-style');
  if (list.includes('zones') && !zonesOf(arch)) fail('the flow style "zones" needs environments and zones', 'flow-style');
}

/** The connection a step uses, and which way along it the step goes. */
function connectionOf(relationships, a, b, protocol, fail) {
  const joining = relationships.flatMap(r => {
    const {connects, interacts} = r['relationship-type'] ?? {};
    const pairs = connects ? [[connects.source?.node, connects.destination?.node]]
      : interacts ? [interacts.nodes].flat().map(node => [interacts.actor, node]) : [];
    return pairs.flatMap(([from, to]) => from === a && to === b ? [{r, forward: true, targets: pairs.length}]
      : from === b && to === a ? [{r, forward: false, targets: pairs.length}] : []);
  });
  const usable = protocol === undefined ? joining
    : joining.filter(c => String(c.r.protocol).toLowerCase() === protocol.toLowerCase());
  if (!usable.length)
    fail(`there is no connection between '${a}' and '${b}'${protocol === undefined ? '' : ` with protocol '${protocol}'`}`);
  const different = new Set(usable.map(c => String(c.r.protocol ?? '').toLowerCase()));
  if (protocol === undefined && different.size > 1) fail(`there are two connections between '${a}' and '${b}'; say which with "protocol"`);
  // Alike both ways: the one the way the step goes is the request.
  const along = usable.filter(c => c.forward);
  const found = along.length ? along : usable;
  if (found.length > 1) fail(`there are two connections between '${a}' and '${b}' with the same protocol, so a step cannot tell them apart; merge them`);
  if (found[0].targets > 1) fail(`'${found[0].r['unique-id']}' goes to several parts, so a step cannot say which; write it under "connects"`);
  return found[0];
}

/**
 * The short form of "flows" as CALM's list. `nodes` is the set of part ids, `controls` turns a short list of controls
 * into CALM's map, and `fail` reports at a path in the design.
 */
export function convertFlows(written, {nodes, relationships, controls, fail}) {
  const taken = new Map();
  return Object.entries(written).map(([id, journey]) => {
    const what = `journey '${id}'`;
    const at = (message, ...path) => fail(message, 'flows', id, ...path);
    if (!/^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}._-]*$/u.test(id)) at(`'${id}' cannot name a file; use letters, digits, "-", "_" and "."`);
    if (taken.has(id.toLowerCase())) at(`the journeys '${taken.get(id.toLowerCase())}' and '${id}' differ only in case, so their files would be one`);
    taken.set(id.toLowerCase(), id);
    // Findings are matched by id, so a shared one would put a part's failures on the journey.
    if (nodes.has(id) || relationships.some(r => r['unique-id'] === id))
      at(`'${id}' is already the id of a part or a connection; give the journey another`);
    if (!isObject(journey)) at(`${what} must be a map with "steps"`);
    const unknown = Object.keys(journey).find(key => !KEYS.includes(key));
    if (unknown !== undefined) at(`${what} has no key called '${unknown}'`, unknown);
    for (const key of ['name', 'description'])
      if (journey[key] !== undefined && !isText(journey[key])) at(`"${key}" of ${what} must be text`, key);
    if (!Array.isArray(journey.steps) || !journey.steps.length) at(`${what} needs steps`, 'steps');

    const transitions = journey.steps.map((step, i) => {
      const stop = message => at(message, 'steps', i);
      const pairs = isObject(step) ? Object.entries(step) : [];
      if (typeof step === 'string') stop(`a step says what happens, as in "a -> b: Sends the order"`);
      if (pairs.length !== 1) stop('each step is one "a -> b" with what happens; check the indentation');
      const [[pair, detail]] = pairs;
      const match = ARROW.exec(pair);
      if (!match) stop('a step is written "a -> b"');
      const [, a, b] = match;
      for (const end of [a, b]) if (!nodes.has(end)) stop(`no node called '${end}'`);
      const settings = isObject(detail) ? detail : {says: detail};
      const extra = Object.keys(settings).find(key => !['says', 'protocol'].includes(key));
      if (extra !== undefined) stop(`the step '${pair}' has no key called '${extra}'`);
      if (!isText(settings.says)) stop(`the step '${pair}' says what happens, as in "${pair}: Sends the order"`);
      if (settings.protocol !== undefined && !isText(settings.protocol)) stop(`"protocol" of the step '${pair}' must be text`);
      const {r, forward} = connectionOf(relationships, a, b, settings.protocol, stop);
      return {'relationship-unique-id': r['unique-id'], 'sequence-number': i + 1, description: settings.says,
        direction: forward ? 'source-to-destination' : 'destination-to-source'};
    });
    const name = journey.name ?? id;
    return {'unique-id': id, name, description: journey.description ?? name,
      ...journey.controls !== undefined && {controls: controls(journey.controls, ['flows', id, 'controls'])}, transitions};
  });
}
