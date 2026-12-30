/** The firewall rules a zoned design needs: one for each firewall each connection passes. */
import {prefixOf, sourceOf} from './addresses.mjs';
import {hopsOf, zonesOf} from './zones.mjs';

const LIMITS = {'widest-ipv4-prefix': ['ipv4', 24], 'widest-ipv6-prefix': ['ipv6', 64], 'most-ports': ['ports', 1],
  'most-addresses': ['addresses', 16]};
const ABOUT = ['control-id', 'name', 'description'];

/** Security's limits: the library's SEC-FW-01, else the defaults. A key tenet does not know would leave one unset. */
export function limitsOf({limits = {}} = {}) {
  const unknown = Object.keys(limits).find(key => !Object.hasOwn(LIMITS, key) && !ABOUT.includes(key));
  if (unknown) throw new Error(`SEC-FW-01 has no limit called '${unknown}'`);
  return Object.fromEntries(Object.entries(LIMITS).map(([key, [name, usual]]) => {
    const value = limits[key] ?? usual;
    if (!Number.isInteger(value) || value < 1) throw new Error(`"${key}" of SEC-FW-01 is a whole number of 1 or more`);
    return [name, value];
  }));
}

export function ruleRows(arch, addresses) {
  const model = zonesOf(arch);
  if (!model) throw new Error('firewall rules need a design with environments and zones');
  const rows = new Map(), bare = new Set();
  const some = list => list?.length ? list : null;
  const reached = id => some(addresses.get(id)?.address);
  const sends = id => some(sourceOf(addresses.get(id)));
  // Where a value came from when it was not typed, and where typed and code differ.
  const origins = (from, to, protocol) => {
    const [a, b] = [addresses.get(from), addresses.get(to)];
    const port = b?.from?.ports?.get(protocol.toLowerCase());
    const says = [[from, a], [to, b]].flatMap(([id, e]) => (e?.says ?? []).map(text => `${id}: ${text}`));
    return {...a?.from?.sendsFrom ? {sourceFrom: a.from.sendsFrom} : {}, ...b?.from?.address ? {destinationFrom: b.from.address} : {},
      ...port ? {portFrom: port} : {}, ...says.length ? {says} : {}};
  };
  for (const relationship of arch.relationships ?? []) {
    const protocol = typeof relationship.protocol === 'string' ? relationship.protocol : '';
    for (const {from: {id: from}, to: {id: to}, borders, firewalls} of hopsOf(relationship)) {
      if (!borders.length) continue;
      if (!firewalls.length) bare.add(JSON.stringify([from, to, protocol]));
      for (const firewall of firewalls) {
        // An id may hold the separator, and two rules must not read as one.
        const key = [firewall, from, to, protocol || 'none'].map(part => part.replace(/[\\:]/g, '\\$&')).join(':');
        rows.set(key, {key, firewall, from, to, protocol,
          // The design itself says anyone on the internet may be the source.
          source: sends(from) ?? (model.places[from].zone === 'internet' ? 'any' : null),
          destination: reached(to),
          port: addresses.get(to)?.ports.get(protocol.toLowerCase()) ?? null, ...origins(from, to, protocol)});
      }
    }
  }
  return {rows: [...rows.values()], bare: bare.size};
}

/** Each way a rule is wider than security allows, as findings a waiver can cover. */
export function breaches({from, to, source, destination, port}, limits) {
  const found = [];
  const breach = (element, message) => found.push({severity: 'error', source: 'rules', element, control: 'SEC-FW-01', message, file: null, line: null});
  for (const [element, list] of [[from, source], [to, destination]]) {
    if (!Array.isArray(list)) continue;
    for (const address of list) {
      const ip = prefixOf(address);
      const widest = ip && limits[`ipv${ip.family}`];
      if (ip && ip.prefix < widest) breach(element, `${address} is wider than /${widest}`);
    }
    if (list.length > limits.addresses) breach(element, `${list.length} addresses in one entry is more than ${limits.addresses}`);
  }
  if (port) {
    const [first, last = first] = port.split('/')[0].split('-').map(Number);
    if (last - first + 1 > limits.ports) breach(to, `${port} is ${last - first + 1} ports, which is more than ${limits.ports}`);
  }
  return found;
}

const asked = ({source, destination, port}) => JSON.stringify([source, destination].map(a => Array.isArray(a) ? [...a].sort() : a).concat(port));

/** The approved rules with what became of each, then those the board has not seen. */
export function compareRules(approved, current) {
  const now = new Map(current.map(rule => [rule.key, rule]));
  const known = new Set(approved.map(rule => rule.key));
  return [...approved.map(rule => {
    const built = now.get(rule.key);
    if (!built) return {...rule, status: 'to close'};
    return asked(rule) === asked(built) ? {...rule, status: 'approved'} : {...rule, status: 'changed', now: built};
  }), ...current.filter(rule => !known.has(rule.key)).map(rule => ({...rule, status: 'not approved'}))];
}
