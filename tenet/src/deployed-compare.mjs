/**
 * What real firewall rules allow, compared with the listed ones. A rule is a box of source, destination and
 * port spans; covering is taking boxes away from boxes, so it is exact. What cannot be read is never
 * counted as covered, and never as absent.
 */
import {isIP} from 'node:net';

/** One line holds every address: IPv4, then IPv6, then each host name as a point of its own. */
const V4 = 1n << 32n, V6 = V4 + (1n << 128n), END = V6 + (1n << 64n);
const names = new Map();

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

/** The span of `any`, an address, a CIDR range or (when `host`) a host name; null when it is none of them. */
export function spanOf(text, {host = true} = {}) {
  if (text === 'any') return [0n, END];
  const [address, length, ...more] = text.split('/');
  const family = isIP(address);
  if (family && !more.length && !address.includes('%') && (length === undefined || /^\d{1,3}$/.test(length))) {
    const bits = family === 4 ? 32 : 128;
    const prefix = length === undefined ? bits : Number(length);
    if (prefix > bits) return null;
    const spare = BigInt(bits - prefix);
    const start = (family === 4 ? 0n : V4) + ((numberOf(address, family) >> spare) << spare);
    return [start, start + (1n << spare)];
  }
  if (!host) return null;
  const name = text.toLowerCase().replace(/\.$/, '');
  if (!names.has(name)) names.set(name, V6 + BigInt(names.size));
  return [names.get(name), names.get(name) + 1n];
}

const meets = (a, b) => a[0] < b[1] && b[0] < a[1];
const overlap = (list, others) => list.some(a => others.some(b => meets(a, b)));
const isName = span => span[0] >= V6 && span[1] <= END && span[1] - span[0] === 1n;
const isAddress = span => span[0] < V6 && !(span[0] === 0n && span[1] === END);
const boxMeets = (a, b) => a.every((span, i) => meets(span, b[i]));

/** `box` without `hole`, as boxes that do not overlap. */
function without(box, hole) {
  if (!boxMeets(box, hole)) return [box];
  const out = [], rest = [...box];
  for (let i = 0; i < box.length; i++) {
    const [low, high] = rest[i], [from, to] = hole[i];
    if (low < from) out.push(rest.map((span, j) => j === i ? [low, from] : span));
    if (to < high) out.push(rest.map((span, j) => j === i ? [to, high] : span));
    rest[i] = [low > from ? low : from, high < to ? high : to];
  }
  return out;
}

const subtract = (boxes, holes) => holes.reduce((left, hole) => left.length ? left.flatMap(box => without(box, hole)) : left, boxes);
const product = (sources, destinations, ports) => sources.flatMap(s => destinations.flatMap(d => ports.map(p => [s, d, p])));
const boxesOf = rule => product(rule.source.spans, rule.destination.spans, rule.ports.spans);

/**
 * Whether a real rule may apply to what is wanted without its saying so: one side of it is not read,
 * or is a host name where an address is wanted, or the other way round.
 */
function mayApply(rule, wanted) {
  const sides = [rule.source, rule.destination, rule.ports].map((side, i) => {
    const mine = wanted.map(box => box[i]);
    if (overlap(side.spans, mine)) return 'yes';
    if (side.unknown) return 'maybe';
    return i < 2 && (side.spans.some(isName) && mine.some(isAddress) || side.spans.some(isAddress) && mine.some(isName)) ? 'maybe' : 'no';
  });
  return !sides.includes('no') && sides.includes('maybe');
}

const portSpan = port => {
  const [range, transport] = port.split('/');
  const [from, to = from] = range.split('-').map(Number);
  const base = transport === 'udp' ? 65536n : 0n;
  return [base + BigInt(from), base + BigInt(to) + 1n];
};

/** The combinations a listed rule asks for, each with its box; none when it still needs a value. */
function asked(rule) {
  if (rule.source === null || rule.destination === null || rule.port === null) return [];
  // "any (internet)" is in place once all of IPv4 may come in; nothing says the design needs IPv6 as well.
  const sources = rule.source === 'any' ? [['any (internet)', [0n, V4]]] : rule.source.map(s => [s, spanOf(s)]);
  return sources.flatMap(([source, from]) => rule.destination.map(destination =>
    ({text: `${source} -> ${destination} ${rule.port}`, box: [from, spanOf(destination), portSpan(rule.port)]})));
}

/** The boxes a listed rule may use: `any` there is all of everything, so a real "any" is not wider. */
const allowed = rule => asked(rule).map(({box}) => rule.source === 'any' ? [[0n, END], box[1], box[2]] : box);

/** What one listed rule reads against the real rules of its firewall. */
function judge(rule, real) {
  const wanted = asked(rule);
  if (!real.length) return {result: 'not checked', by: [], open: []};
  if (!wanted.length) return {result: 'cannot tell', by: [], open: []};
  const boxes = wanted.map(w => w.box);
  const touching = list => list.filter(r => boxesOf(r).some(a => boxes.some(b => boxMeets(a, b))));
  const allows = touching(real.filter(r => r.action === 'allow'));
  const holes = allows.flatMap(boxesOf);
  const open = wanted.filter(w => subtract([w.box], holes).length).map(w => w.text);
  const left = subtract(boxes, holes);
  const denies = real.filter(r => r.action === 'deny' && (touching([r]).length || mayApply(r, boxes)));
  const unsure = [...denies, ...left.length ? real.filter(r => r.action === 'allow' && mayApply(r, left)) : []];
  const some = allows.length > 0;
  const result = unsure.length ? 'cannot tell'
    : rule.status === 'to close' ? some ? 'still open' : 'closed'
      : rule.status === 'not approved' ? some ? 'open before approval' : 'not open'
        : !left.length ? 'in place' : some ? 'partly' : 'missing';
  return {result, by: [...new Set([...allows, ...unsure])], open: some && left.length ? open : []};
}

/** Whether an allow rule is about this design, another's, or cannot be told. */
function concerns(rule, own) {
  const everything = side => side.spans.some(s => s[0] === 0n && s[1] === END);
  // `any` overlaps every address, so by itself it says nothing about whose rule this is.
  const mine = side => !everything(side) && overlap(side.spans, own);
  if (everything(rule.source) && everything(rule.destination) || mine(rule.source) || mine(rule.destination)) return 'ours';
  const unread = side => side.unknown || side.spans.some(isName) && own.some(isAddress);
  return unread(rule.source) || unread(rule.destination) ? 'maybe' : 'theirs';
}

export function checkRules({rows, rules, own}) {
  const on = new Map();
  for (const rule of rules) on.set(rule.firewall, [...on.get(rule.firewall) ?? [], rule]);
  const listed = rows.map(rule => ({...rule, ...judge(rule, on.get(rule.firewall) ?? [])}));

  const ownSpans = own.map(address => spanOf(address)).filter(Boolean);
  const beyond = [];
  let others = 0;
  for (const rule of rules.filter(r => r.action === 'allow')) {
    const whose = concerns(rule, ownSpans);
    if (whose === 'theirs') { others++; continue; }
    const here = rows.filter(r => r.firewall === rule.firewall);
    const needed = here.filter(r => r.status !== 'to close' && r.status !== 'not approved').flatMap(allowed);
    // What a rule to close or one not yet approved opens is said on its own line, not twice.
    const reported = here.flatMap(allowed);
    const unread = whose === 'maybe' || rule.source.unknown || rule.destination.unknown || rule.ports.unknown;
    if (!unread && !subtract(boxesOf(rule), reported).length) continue;
    const named = !unread && (mayApply(rule, reported) || [rule.source, rule.destination].some(s => s.spans.some(isName) && !overlap(s.spans, reported.flatMap(b => b.slice(0, 2)))));
    const covers = boxesOf(rule).some(a => needed.some(b => boxMeets(a, b)));
    beyond.push({rule, result: unread || named ? 'cannot tell' : covers ? 'wider than asked' : 'not on the list'});
  }
  return {rows: listed, beyond, others, unchecked: [...new Set(rows.map(r => r.firewall))].filter(id => !on.has(id))};
}
