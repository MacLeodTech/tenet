/**
 * The addresses and ports of a design's parts, from <name>.addresses.yaml beside it. Anything that would open
 * more than was meant is refused here, so no rule is made from it.
 */
import {existsSync, readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {basename} from 'node:path';
import {isMap, LineCounter, parseDocument} from 'yaml';
import {DesignError} from './design-error.mjs';
import {outputsFor} from './pipeline.mjs';
import {zonesOf} from './zones.mjs';

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i;
const EVERYTHING = ['any', 'all', 'internet'];
const BITS = {4: 32, 6: 128};
/** The IPv6 blocks that stand for all of IPv4: mapped, the old compatible form, and NAT64. */
const HOLDS_IPV4 = ['::ffff:0:0/96', '::/96', '64:ff9b::/96'];

function numberOf(address, family) {
  if (family === 4) return address.split('.').reduce((n, part) => n * 256n + BigInt(part), 0n);
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted) {
    const v4 = numberOf(dotted[2], 4);
    address = `${dotted[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const [head, tail] = address.split('::').map(side => side ? side.split(':') : []);
  const groups = tail === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return groups.reduce((n, group) => n * 65536n + BigInt(`0x${group}`), 0n);
}

export function written(number, family) {
  if (family === 4) return [24n, 16n, 8n, 0n].map(shift => (number >> shift) & 255n).join('.');
  const groups = Array.from({length: 8}, (_, i) => ((number >> BigInt(112 - 16 * i)) & 0xffffn).toString(16));
  return new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1);
}

/** An IP address or CIDR range as numbers; null for anything else. */
function ipOf(text) {
  const [address, length, ...more] = text.split('/');
  const family = isIP(address);
  if (!family || more.length || address.includes('%') || (length !== undefined && !/^\d{1,3}$/.test(length))) return null;
  const prefix = length === undefined ? BITS[family] : Number(length);
  return prefix > BITS[family] ? null : {family, prefix, start: numberOf(address, family)};
}

const network = ({family, start}, prefix) => start >> BigInt(BITS[family] - prefix);

export const prefixOf = address => {
  const ip = ipOf(address);
  return ip && {family: ip.family, prefix: ip.prefix};
};

/** True when everything `inner` names is also named by `outer`. A host name covers only itself. */
export function covers(outer, inner) {
  const [a, b] = [ipOf(outer), ipOf(inner)];
  if (!a || !b) return outer.toLowerCase() === inner.toLowerCase();
  return a.family === b.family && a.prefix <= b.prefix && network(a, a.prefix) === network(b, a.prefix);
}

function portOf(value) {
  const match = /^(\d{1,5})(?:-(\d{1,5}))?(?:\/(tcp|udp))?$/i.exec(String(value));
  if (!match) return null;
  const [from, to] = [Number(match[1]), Number(match[2] ?? match[1])];
  if (from < 1 || to > 65535 || from > to) return null;
  return {from, to, transport: (match[3] ?? 'tcp').toLowerCase()};
}

export function portsCover(outer, inner) {
  const [a, b] = [portOf(outer), portOf(inner)];
  return a.transport === b.transport && a.from <= b.from && a.to >= b.to;
}

/** Why an address cannot be used, or null. */
export function refused(address) {
  if (typeof address !== 'string' || !address) return 'an address is an IP address, a CIDR range or a host name';
  const ip = ipOf(address);
  if (ip) {
    if (ip.prefix === 0 || (ip.start === 0n && ip.prefix === BITS[ip.family])) return `'${address}' means everything`;
    const spare = BigInt(BITS[ip.family] - ip.prefix);
    const start = (ip.start >> spare) << spare;
    if (start !== ip.start) return `'${address}' has bits set past its /${ip.prefix}; write ${written(start, ip.family)}/${ip.prefix}`;
    // IPv4 inside IPv6 passes the width limit of IPv6 while reaching IPv4. ::1 is the one single host there that is not.
    const reaches = ip.family === 6 && address !== '::1' && HOLDS_IPV4.some(block => covers(address, block) || covers(block, address));
    return reaches ? `'${address}' reaches IPv4; write the IPv4 address or range` : null;
  }
  const labels = address.split('.');
  // The last label of a host name has a letter, so a mistyped address is not taken for one.
  return labels.every(label => LABEL.test(label)) && /[a-z]/i.test(labels.at(-1)) && !/^0x[0-9a-f]*$/i.test(labels.at(-1)) && !EVERYTHING.includes(address.toLowerCase())
    ? null : `'${address}' is not an IP address, a CIDR range or a host name`;
}

/**
 * Part id to what one address file says of it. `generated` is the file tenet wrote from code: it names where each
 * value came from, and may still hold a part the design no longer has.
 */
function readFile(file, arch, generated) {
  const found = new Map();
  if (!existsSync(file)) return found;
  const lines = new LineCounter();
  const doc = parseDocument(readFileSync(file, 'utf8'), {lineCounter: lines});
  const fail = (message, offset) => {
    throw Object.assign(new DesignError(message, offset === undefined ? null : lines.linePos(offset).line), {file});
  };
  if (doc.errors.length) fail(doc.errors[0].message.split('\n')[0], doc.errors[0].pos[0]);
  const data = doc.toJS() ?? {};
  if (!isObject(data)) fail('the address file is a map with "parts"');
  const other = Object.keys(data).find(key => key !== 'parts');
  if (other !== undefined) fail(`the address file has no key called '${other}'`);
  if (data.parts === undefined || data.parts === null) return found;
  if (!isObject(data.parts)) fail('"parts" is a map of part to what it has');

  const parts = doc.get('parts', true);
  const at = new Map((isMap(parts) ? parts.items : []).map(pair => [String(pair.key?.value ?? pair.key), pair.key?.range?.[0]]));
  const ids = new Set(arch.nodes.map(node => node['unique-id']));
  const model = zonesOf(arch);
  const walls = new Set(model?.firewalls.map(f => f.id));
  for (const [id, entry] of Object.entries(data.parts)) {
    const wrong = message => fail(`'${id}': ${message}`, at.get(id));
    if (generated && (!ids.has(id) || walls.has(id) || model && !model.places[id])) continue;
    if (!ids.has(id)) fail(`the design has no part called '${id}'`, at.get(id));
    if (walls.has(id)) fail(`'${id}' is a firewall; give addresses to the parts it separates`, at.get(id));
    if (model && !model.places[id]) wrong('holds other parts; give each of those its address');
    if (!isObject(entry)) wrong('what a part has is a map with "address", "sends-from" and "ports"');
    const unknown = Object.keys(entry).find(key => !['address', 'sends-from', 'ports', ...generated ? ['address-source', 'sends-from-source', 'port-source'] : []].includes(key));
    if (unknown !== undefined) wrong(`there is no key called '${unknown}'`);

    const addressesOf = key => {
      const list = entry[key] === undefined ? [] : [entry[key]].flat();
      if (entry[key] !== undefined && !list.length) wrong(`"${key}" is empty`);
      for (const one of list) {
        const why = refused(one);
        if (why) wrong(why);
      }
      return list;
    };
    const [address, sendsFrom] = [addressesOf('address'), addressesOf('sends-from')];
    const ports = new Map();
    if (entry.ports !== undefined && !isObject(entry.ports)) wrong('"ports" is a map of protocol to port');
    for (const [protocol, value] of Object.entries(entry.ports ?? {})) {
      const port = portOf(value);
      if (!port) wrong(`the port of ${protocol} is a number from 1 to 65535 or a range, with /udp for UDP, not '${value}'`);
      if (ports.has(protocol.toLowerCase())) wrong(`${protocol} is written twice`);
      ports.set(protocol.toLowerCase(), `${port.from}${port.to > port.from ? `-${port.to}` : ''}/${port.transport}`);
    }
    const sources = generated ? {address: entry['address-source'], sendsFrom: entry['sends-from-source'], port: entry['port-source']} : {};
    found.set(id, {address, ports, ...sendsFrom.length ? {sendsFrom} : {}, ...generated ? {sources} : {}});
  }
  return found;
}

/** One part's typed values over its found ones, with where the found ones came from and where the two differ. */
function merged(typed = {address: [], ports: new Map()}, found) {
  if (!found) return typed;
  const from = {}, says = [];
  const within = (mine, theirs) => mine.every(one => theirs.some(other => covers(other, one)));
  // Empty as well as absent: a found value must never read as typed.
  const source = key => String(found.sources[key] || 'code');

  const address = typed.address.length ? typed.address : found.address;
  if (!typed.address.length && found.address.length) from.address = source('address');
  else if (found.address.length && !within(typed.address, found.address)) says.push(`code says it is reached at ${found.address.join(', ')}`);

  // A typed address serves both ways, so it is what the found source is held against.
  const sending = typed.sendsFrom ?? (typed.address.length ? typed.address : null);
  let {sendsFrom} = typed;
  if (!sending && found.sendsFrom) {
    sendsFrom = found.sendsFrom;
    from.sendsFrom = source('sendsFrom');
  } else if (sending && found.sendsFrom && !within(sending, found.sendsFrom)) says.push(`code says it sends from ${found.sendsFrom.join(', ')}`);

  const ports = new Map(typed.ports);
  for (const [protocol, port] of found.ports) {
    if (!ports.has(protocol)) {
      ports.set(protocol, port);
      (from.ports ??= new Map()).set(protocol, source('port'));
    } else if (!portsCover(port, ports.get(protocol))) says.push(`code says ${protocol.toUpperCase()} is port ${port}`);
  }
  return {address, ports, ...sendsFrom ? {sendsFrom} : {}, ...Object.keys(from).length ? {from} : {}, ...says.length ? {says} : {}};
}

/**
 * Where a part's connections come from. A found address is where the code says it is reached, which is not
 * where it sends from, so it never stands in for one.
 */
export const sourceOf = entry => entry?.sendsFrom ?? (entry?.from?.address ? [] : entry?.address ?? []);

/** What the file a person writes says of each part. */
export function readTyped(designFile, arch) {
  const file = outputsFor(designFile).addresses;
  // A design may end .yml, so this is an easy mistake, and every value would quietly read as needed.
  const other = file.replace(/yaml$/, 'yml');
  if (!existsSync(file) && existsSync(other)) throw Object.assign(new DesignError(`name the address file ${basename(file)}`), {file: other});
  return readFile(file, arch, false);
}

/** What the typed file and the generated one say of each part. A design with neither has an empty map. */
export function readAddresses(designFile, arch) {
  const [typed, found] = [readTyped(designFile, arch), readFile(outputsFor(designFile).found, arch, true)];
  return new Map([...new Set([...typed.keys(), ...found.keys()])].map(id => [id, merged(typed.get(id), found.get(id))]));
}

/** How many bits of an address are free: a single host, or a host name, has none. */
const room = address => {
  const ip = ipOf(address);
  return ip ? BITS[ip.family] - ip.prefix : 0;
};

/** True when the new list can allow more than the old: not only narrower entries, or one taken for another its size. */
function allowsMore(was, now) {
  const added = now.filter(entry => !was.some(old => covers(old, entry))).map(room).sort((a, b) => b - a);
  // An old entry is given up only when nothing new overlaps it, and one inside another was never separate.
  const separate = was.filter((old, i) => !was.some((other, j) => j !== i && covers(other, old) && (j < i || !covers(old, other))));
  const given = separate.filter(old => !now.some(entry => covers(old, entry) || covers(entry, old))).map(room).sort((a, b) => b - a);
  return added.some((size, i) => i >= given.length || size > given[i]);
}

const ports = port => {
  const {from, to} = portOf(port);
  return to - from + 1;
};

/**
 * Changes of address and port between two address files, for the parts both designs have; a part that is new or
 * gone is said by the change list already. Wider is a security change, another port is the board's to see, and
 * anything else is noted.
 */
export function addressChanges(approved, current, parts) {
  const list = [];
  const say = (id, what, was, now, group) => list.push({group, element: id, message: `'${id}' ${what}: ${was} -> ${now}`,
    control: null, ...group === 'noted' ? {warn: true} : {}, was, now});
  const said = values => values.join(', ') || 'none';
  const differ = (a, b) => JSON.stringify([...a].sort()) !== JSON.stringify([...b].sort());
  for (const {id, internet} of parts) {
    const [was, now] = [approved.get(id), current.get(id)];
    const separate = [was, now].some(e => e?.sendsFrom || e?.from?.address);
    // With no address to send from, an internet source reads "any" again. A value that was needed is only filled.
    const compare = (what, old, built, anyWhenGone) => {
      if (differ(old, built)) say(id, what, said(old), said(built),
        old.length > 0 && (built.length ? allowsMore(old, built) : anyWhenGone) ? 'security' : 'noted');
    };
    compare('address', was?.address ?? [], now?.address ?? [], internet && !separate);
    if (separate) compare('sends-from', sourceOf(was), sourceOf(now), internet);
    for (const protocol of new Set([...was?.ports.keys() ?? [], ...now?.ports.keys() ?? []])) {
      const [a, b] = [was?.ports.get(protocol), now?.ports.get(protocol)];
      if (a !== b) say(id, `${protocol} port`, a ?? 'none', b ?? 'none', !a || !b ? 'noted' : ports(b) > ports(a) ? 'security' : 'board');
    }
  }
  return list;
}
