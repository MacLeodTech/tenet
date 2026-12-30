/**
 * What real firewall rules allow, compared with the listed ones. A rule is a box of source, destination and
 * port spans; covering is taking boxes away from boxes, so it is exact. What cannot be read is never
 * counted as covered, and never as absent.
 */
import {isIP} from 'node:net';
import {written} from './addresses.mjs';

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
  // Exports often write a range as its first and last address.
  const ends = text.split('-');
  if (ends.length === 2 && ends.every(end => isIP(end) && !end.includes('%'))) {
    const [first, last] = ends.map(end => spanOf(end));
    return isIP(ends[0]) === isIP(ends[1]) && first[0] < last[1] ? [first[0], last[1]] : null;
  }
  const [address, length, ...more] = text.split('/');
  const family = isIP(address);
  if (family && !more.length && !address.includes('%') && (length === undefined || /^\d{1,3}$/.test(length))) {
    const bits = family === 4 ? 32 : 128;
    const prefix = length === undefined ? bits : Number(length);
    if (prefix > bits) return null;
    const spare = BigInt(bits - prefix);
    let start = (numberOf(address, family) >> spare) << spare;
    // ::ffff:a.b.c.d is the IPv4 address a.b.c.d.
    const mapped = family === 6 && prefix >= 96 && start >> 32n === 0xffffn;
    if (mapped) start -= 0xffffn << 32n;
    else if (family === 6) start += V4;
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
const sidesOf = rule => [rule.source, rule.destination, rule.ports];
/** Whether what a rule says on every side reaches into one of the boxes: the same as any box of it doing so. */
const reaches = (rule, boxes) => boxes.some(box => sidesOf(rule).every((side, i) => side.spans.some(span => meets(span, box[i]))));
/** Spans that touch or overlap made one, so a long list of neighbouring hosts is not a long product. */
const merged = spans => [...spans].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).reduce((out, [low, high]) => {
  const last = out.at(-1);
  if (last && low <= last[1]) last[1] = high > last[1] ? high : last[1];
  else out.push([low, high]);
  return out;
}, []);
/** The boxes of a rule, without the addresses and ports that reach none of the wanted ones. */
const cut = (rule, wanted) => {
  const [sources, destinations, ports] = sidesOf(rule).map((side, i) => merged(side.spans.filter(span => wanted.some(box => meets(span, box[i])))));
  return product(sources, destinations, ports);
};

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
const boxesOf = rule => product(...[rule.source, rule.destination, rule.ports].map(side => merged(side.spans)));

/** Whether one of two names is the first label of the other: they may be the same host. */
function alias(a, b) {
  if (!isName(a) || !isName(b)) return false;
  const [one, two] = [a, b].map(span => [...names.keys()][Number(span[0] - V6)]);
  return !two.includes('.') && one.startsWith(`${two}.`) || !one.includes('.') && two.startsWith(`${one}.`);
}

/**
 * Whether a real rule may apply to what is wanted without its saying so: one side of it is not read,
 * or is a host name where an address is wanted, or the other way round.
 */
function mayApply(rule, wanted) {
  return wanted.some(box => {
    const sides = [rule.source, rule.destination, rule.ports].map((side, i) => {
      if (side.spans.some(span => meets(span, box[i]))) return 'yes';
      if (side.unknown) return 'maybe';
      if (i < 2 && side.spans.some(span => alias(span, box[i]))) return 'maybe';
      return i < 2 && (side.spans.some(isName) && isAddress(box[i]) || side.spans.some(isAddress) && isName(box[i])) ? 'maybe' : 'no';
    });
    return !sides.includes('no') && sides.includes('maybe');
  });
}

const portSpan = port => {
  const [range, transport] = port.split('/');
  const [from, to = from] = range.split('-').map(Number);
  const base = transport === 'udp' ? 65536n : 0n;
  return [base + BigInt(from), base + BigInt(to) + 1n];
};

/**
 * The combinations a listed rule asks for, each with its box; none when it still needs a value.
 * For "any (internet)", `whole` asks for every source there is: what a rule to close, or an unapproved one, may
 * be open to. Otherwise it is in place once all of the destination's own family may come in.
 */
function asked(rule, whole = false) {
  if (rule.source === null || rule.destination === null || rule.port === null) return [];
  const from = destination => whole ? [0n, END] : destination[0] >= V4 && destination[1] <= V6 ? [V4, V6] : [0n, V4];
  const sources = rule.source === 'any' ? [['any (internet)', null]] : rule.source.map(s => [s, spanOf(s)]);
  return sources.flatMap(([source, span]) => rule.destination.map(destination => {
    const to = spanOf(destination);
    return {parts: [source, destination, rule.port], box: [span ?? from(to), to, portSpan(rule.port)]};
  }));
}

/** The boxes a listed rule may use: `any` there is all of everything, so a real "any" is not wider. */
const allowed = rule => asked(rule, true).map(({box}) => box);

/**
 * What a listed rule still lacking a value may turn out to use: what it does say, and anything where it says
 * nothing. A real rule inside that may be this one.
 */
const perhaps = rule => asked({...rule, source: rule.source ?? 'any', destination: rule.destination ?? ['any'], port: rule.port ?? '1/tcp'}, true)
  .map(({box}) => ({box: [box[0], box[1], rule.port === null ? [0n, 196608n] : box[2]],
    open: [rule.source === null, rule.destination === null]}));

/** A span as an address, a range or a port range again. */
function spanText([low, high], side) {
  if (side === 2) {
    const base = low >= 65536n ? 65536n : 0n;
    return `${low - base}${high - low > 1n ? `-${high - base - 1n}` : ''}/${base ? 'udp' : 'tcp'}`;
  }
  const six = low >= V4;
  const [family, bits, from, size] = [six ? 6 : 4, six ? 128n : 32n, low - (six ? V4 : 0n), high - low];
  const one = number => written(number, family);
  if (size === 1n) return one(from);
  const prefix = bits - BigInt(size.toString(2).length - 1);
  return (size & (size - 1n)) === 0n && from % size === 0n ? `${one(from)}/${prefix}` : `${one(from)}-${one(from + size - 1n)}`;
}

/** What is left of one wanted combination. A side left whole keeps the words the list uses. */
const leftText = (box, {box: whole, parts}) => {
  const [source, destination, port] = box.map((span, i) => span[0] === whole[i][0] && span[1] === whole[i][1] ? parts[i] : spanText(span, i));
  return `${source} -> ${destination} ${port}`;
};

/** What one listed rule reads against the real rules of its firewall. `needed` is what other approved rules ask. */
function judge(rule, real, needed) {
  const ending = rule.status === 'to close' || rule.status === 'not approved';
  const wanted = asked(rule, ending);
  if (!real.length) return {result: 'not checked', by: [], open: []};
  if (!wanted.length) return {result: 'cannot tell', by: [], open: []};
  let boxes = wanted.map(w => w.box);
  // Access another approved rule needs is not this one's to close, or early.
  if (ending) {
    boxes = subtract(boxes, needed);
    if (!boxes.length) return {result: 'still needed', by: [], open: []};
  }
  const touching = list => list.filter(r => reaches(r, boxes));
  const allows = touching(real.filter(r => r.action === 'allow'));
  const holes = allows.flatMap(r => cut(r, wanted.map(w => w.box)));
  const pieces = wanted.flatMap(w => subtract([w.box], holes).map(box => leftText(box, w)));
  const open = pieces.length > 5 ? [...pieces.slice(0, 5), `and ${pieces.length - 5} more`] : pieces;
  const left = subtract(boxes, holes);
  const denies = real.filter(r => r.action === 'deny' && (touching([r]).length || mayApply(r, boxes)));
  const unsure = [...denies, ...left.length ? real.filter(r => r.action === 'allow' && mayApply(r, left)) : []];
  const some = allows.length > 0;
  // An unread allow can only add access, so it cannot make what is plainly open any less so.
  const result = ending && some && !denies.length ? rule.status === 'to close' ? 'still open' : 'open before approval'
    : unsure.length ? 'cannot tell'
    : rule.status === 'to close' ? some ? 'still open' : 'closed'
      : rule.status === 'not approved' ? some ? 'open before approval' : 'not open'
        : !left.length ? 'in place' : some ? 'partly' : 'missing';
  return {result, by: [...new Set([...allows, ...unsure])], open: some && left.length ? open : []};
}

/** All addresses, or all of one family: exports write either for "any". */
const everything = side => side.spans.some(([low, high]) => low === 0n && high >= V4 || low === V4 && high >= V6);

/** Whether an allow rule is about this design, another's, or cannot be told. */
function concerns(rule, own) {
  // `any` overlaps every address, so by itself it says nothing about whose rule this is.
  const mine = side => !everything(side) && overlap(side.spans, own);
  if (everything(rule.source) && everything(rule.destination) || mine(rule.source) || mine(rule.destination)) return 'ours';
  const unread = side => side.unknown || side.spans.some(isName) && own.some(isAddress);
  return unread(rule.source) || unread(rule.destination) ? 'maybe' : 'theirs';
}

/** The parts of the boxes' `i`th side that a list of spans does not reach. */
const outside = (spans, boxes, i) => subtract(spans.map(span => [span]), boxes.map(box => [box[i]]));

/**
 * Whether a rule is too wide whatever its unread values are: a port no listed rule has, or an address no
 * listed rule has on that side. A host name may be the same host as a listed address, so it proves nothing.
 */
function certainlyMore(rule, listed) {
  if (rule.ports.spans.length && outside(rule.ports.spans, listed, 2).length) return true;
  return [rule.source, rule.destination].some((side, i) => {
    const named = listed.some(box => isName(box[i]));
    // A listed name may stand for one address, never for a range of them.
    return outside(side.spans, listed, i).some(([span]) => !isName(span) && (!named || span[1] - span[0] > 1n));
  });
}

/** Whether what can be read of a rule meets one of the boxes. */
const readMeets = (rule, boxes) => boxes.some(box =>
  [rule.source, rule.destination, rule.ports].every((side, i) => !side.spans.length || side.spans.some(span => meets(span, box[i]))));

export function checkRules({rows, rules, own}) {
  const on = new Map();
  for (const rule of rules) {
    if (!on.has(rule.firewall)) on.set(rule.firewall, []);
    on.get(rule.firewall).push(rule);
  }
  const approved = r => r.status !== 'to close' && r.status !== 'not approved';
  const needed = new Map(), reported = new Map(), here = new Map();
  for (const id of new Set(rules.map(r => r.firewall))) {
    const mine = rows.filter(r => r.firewall === id);
    // Those still lacking a value: a real rule may be one of them.
    here.set(id, mine.filter(r => r.source === null || r.destination === null || r.port === null));
    needed.set(id, mine.filter(approved).flatMap(allowed));
    // What a rule to close or one not yet approved opens is said on its own line, not twice.
    reported.set(id, mine.flatMap(allowed));
  }
  const listed = rows.map(rule => ({...rule, ...judge(rule, on.get(rule.firewall) ?? [], needed.get(rule.firewall) ?? [])}));

  const ownSpans = own.map(address => spanOf(address)).filter(Boolean);
  const beyond = [];
  let others = 0;
  const elsewhere = [];
  for (const rule of rules.filter(r => r.action === 'allow')) {
    const whose = concerns(rule, ownSpans);
    if (whose === 'theirs') {
      others++;
      // `any` takes in the design's own addresses, so these are shown, though nothing says they are its own.
      if (everything(rule.source) || everything(rule.destination)) elsewhere.push(rule);
      continue;
    }
    const all = reported.get(rule.firewall), mine = needed.get(rule.firewall);
    const unread = rule.source.unknown || rule.destination.unknown || rule.ports.unknown;
    if (whose === 'ours' && unread && certainlyMore(rule, all)) {
      beyond.push({rule, result: readMeets(rule, mine) ? 'wider than asked' : 'not on the list'});
      continue;
    }
    // The product of a rule's sides is built only when each side lies within what is listed, so it stays small.
    const within = !unread && sidesOf(rule).every((side, i) => !outside(side.spans, all, i).length);
    if (whose === 'ours' && within && !subtract(boxesOf(rule), all).length) continue;
    const named = mayApply(rule, all) || [rule.source, rule.destination].some(s => s.spans.some(isName) && !overlap(s.spans, all.flatMap(b => b.slice(0, 2))));
    // A name may be a listed address, so an excess that rests on one is not certain.
    const sure = whose === 'ours' && !unread && (!named || certainlyMore(rule, all));
    const maybe = whose === 'ours' && !unread && here.get(rule.firewall).flatMap(perhaps)
      // Where the listed rule names no address, a real "any" is still not that address.
      .filter(p => !p.open.some((open, i) => open && everything([rule.source, rule.destination][i])));
    if (maybe && maybe.length && !subtract(boxesOf(rule), [...all, ...maybe.map(p => p.box)]).length) {
      beyond.push({rule, result: 'cannot tell'});
      continue;
    }
    const covers = reaches(rule, mine);
    beyond.push({rule, result: !sure ? 'cannot tell' : covers ? 'wider than asked' : 'not on the list'});
  }
  return {rows: listed, beyond, others, elsewhere, unchecked: [...new Set(rows.map(r => r.firewall))].filter(id => !on.has(id))};
}
