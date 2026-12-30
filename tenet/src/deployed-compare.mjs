/**
 * What real firewall rules allow, compared with the listed ones. A rule is a box: the set of its sources, of its
 * destinations and of its ports. Covering is taking boxes away from boxes, so it is exact, and a long list of
 * addresses is never multiplied out. What cannot be read is never counted as covered, and never as absent.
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
  if (!names.has(name)) names.set(name, V6 + 2n * BigInt(names.size));
  return [names.get(name), names.get(name) + 1n];
}

/** A set is spans in order that neither touch nor overlap. */
const setOf = spans => [...spans].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).reduce((out, [low, high]) => {
  const last = out.at(-1);
  if (last && low <= last[1]) last[1] = high > last[1] ? high : last[1];
  else out.push([low, high]);
  return out;
}, []);
/** What two sets share. */
function shared(a, b) {
  const out = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const low = a[i][0] > b[j][0] ? a[i][0] : b[j][0], high = a[i][1] < b[j][1] ? a[i][1] : b[j][1];
    if (low < high) out.push([low, high]);
    if (a[i][1] < b[j][1]) i++; else j++;
  }
  return out;
}
/** A set without another. */
function less(a, b) {
  const out = [];
  let j = 0;
  for (let [low, high] of a) {
    while (j < b.length && b[j][1] <= low) j++;
    for (let k = j; k < b.length && b[k][0] < high; k++) {
      if (b[k][0] > low) out.push([low, b[k][0]]);
      low = b[k][1];
    }
    if (low < high) out.push([low, high]);
  }
  return out;
}
function meet(a, b) {
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i][0] < b[j][1] && b[j][0] < a[i][1]) return true;
    if (a[i][1] < b[j][1]) i++; else j++;
  }
  return false;
}
const isName = span => span[0] >= V6 && span[1] <= END && span[1] - span[0] === 1n;
const isAddress = span => span[0] < V6 && !(span[0] === 0n && span[1] === END);
const sidesOf = rule => [rule.source, rule.destination, rule.ports];
const boxes = new WeakMap();
/** What can be read of a real rule, as a box. */
const boxOf = rule => boxes.get(rule) ?? boxes.set(rule, sidesOf(rule).map(side => setOf(side.spans))).get(rule);
const filled = box => box.every(set => set.length);
const boxMeets = (a, b) => a.every((set, i) => meet(set, b[i]));
const reaches = (box, list) => list.some(other => boxMeets(box, other));
const unreadable = rule => sidesOf(rule).some(side => side.unknown);

/** `box` without `hole`, as boxes that do not overlap. */
function without(box, hole) {
  if (!boxMeets(box, hole)) return [box];
  const out = [], rest = [...box];
  for (let i = 0; i < box.length; i++) {
    const outsideIt = less(rest[i], hole[i]);
    if (outsideIt.length) out.push(rest.map((set, j) => j === i ? outsideIt : set));
    rest[i] = shared(rest[i], hole[i]);
  }
  return out;
}

const subtract = (list, holes) => holes.reduce((left, hole) => left.length ? left.flatMap(box => without(box, hole)) : left, list);

/**
 * Where a firewall's rules have an order, the denies that come before an allow, or at its number; where they
 * have none, nothing is known to come before it.
 */
const before = (denies, allow) => allow.order === null ? [] : denies.filter(deny => deny.order <= allow.order);
/** What an allow still lets through of what can be read of it. */
const passed = (allow, denies) => subtract([boxOf(allow)].filter(filled), before(denies, allow).map(boxOf).filter(filled));
/** Whether the denies before an allow shut off even the widest thing it could be. */
function shut(allow, denies) {
  const earlier = before(denies, allow).map(boxOf).filter(filled);
  return earlier.length > 0 && !subtract([sidesOf(allow).map((side, i) => side.unknown ? [[0n, i === 2 ? 196608n : END]] : boxOf(allow)[i])], earlier).length;
}

/** A firewall's denies, and what each of its allows that is not shut off still lets through: worked out once. */
function firewall(real) {
  const denies = real.filter(r => r.action === 'deny');
  return {denies, passes: new Map(real.filter(r => r.action === 'allow' && !shut(r, denies)).map(r => [r, passed(r, denies)]))};
}

/** Whether one of two names is the first label of the other: they may be the same host. */
function alias(a, b) {
  if (!isName(a) || !isName(b)) return false;
  const [one, two] = [a, b].map(span => [...names.keys()][Number((span[0] - V6) / 2n)]);
  return !two.includes('.') && one.startsWith(`${two}.`) || !one.includes('.') && two.startsWith(`${one}.`);
}

/**
 * Whether a real rule may apply to what is wanted without its saying so: one side of it is not read,
 * or is a host name where an address is wanted, or the other way round.
 */
function mayApply(rule, wanted) {
  return wanted.some(box => {
    const sides = sidesOf(rule).map((side, i) => {
      const mine = boxOf(rule)[i];
      if (meet(mine, box[i])) return 'yes';
      if (side.unknown) return 'maybe';
      if (i < 2 && mine.some(span => box[i].some(other => alias(span, other)))) return 'maybe';
      return i < 2 && (mine.some(isName) && box[i].some(isAddress) || mine.some(isAddress) && box[i].some(isName)) ? 'maybe' : 'no';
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
    return {parts: [source, destination, rule.port], box: [[span ?? from(to)], [to], [portSpan(rule.port)]]};
  }));
}

/** The boxes a listed rule may use: `any` there is all of everything, so a real "any" is not wider. */
const allowed = rule => asked(rule, true).map(({box}) => box);

/**
 * What a listed rule still lacking a value may turn out to use: what it does say, and anything where it says
 * nothing. A real rule inside that may be this one.
 */
const perhaps = rule => asked({...rule, source: rule.source ?? 'any', destination: rule.destination ?? ['any'], port: rule.port ?? '1/tcp'}, true)
  .map(({box}) => ({box: [box[0], box[1], rule.port === null ? [[0n, 196608n]] : box[2]],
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

/** What is left of one wanted combination, the first few of them. A side left whole keeps the words the list uses. */
function leftOver(wanted, holes) {
  const shown = [];
  let count = 0;
  for (const {box: whole, parts} of wanted) {
    for (const box of subtract([whole], holes)) {
      const [sources, destinations, ports] = box.map((set, i) => set.length === 1 && set[0][0] === whole[i][0][0] && set[0][1] === whole[i][0][1]
        ? [parts[i]] : set.map(span => spanText(span, i)));
      count += sources.length * destinations.length * ports.length;
      for (const source of sources) for (const destination of destinations) for (const port of ports) {
        if (shown.length >= 5) break;
        shown.push(`${source} -> ${destination} ${port}`);
      }
    }
  }
  return count > shown.length ? [...shown, `and ${count - shown.length} more`] : shown;
}

/** What one listed rule reads against the real rules of its firewall. `needed` is what other approved rules ask. */
function judge(rule, real, needed) {
  const ending = rule.status === 'to close' || rule.status === 'not approved';
  const wanted = asked(rule, ending);
  if (!real) return {result: 'not checked', by: [], open: []};
  if (!wanted.length) return {result: 'cannot tell', by: [], open: []};
  let mine = wanted.map(w => w.box);
  // Access another approved rule needs is not this one's to close, or early.
  if (ending) {
    mine = subtract(mine, needed);
    if (!mine.length) return {result: 'still needed', by: [], open: []};
  }
  const {denies, passes} = real;
  const allows = [], holes = [];
  for (const [allow, boxes] of passes) {
    let meets = false;
    for (const box of boxes) if (reaches(box, mine)) { meets = true; holes.push(box); }
    if (meets) allows.push(allow);
  }
  const left = subtract(mine, holes);
  const unread = left.length ? [...passes.keys()].filter(r => mayApply(r, left)) : [];
  // A deny that is read is already taken from what it comes before; without an order, any that touches is in doubt.
  const doubts = denies.filter(deny => deny.order === null
    ? reaches(boxOf(deny), mine) || mayApply(deny, mine)
    : (unreadable(deny) && reaches(boxOf(deny), mine) || mayApply(deny, mine)) && [...allows, ...unread].some(r => r.order >= deny.order));
  const unsure = [...doubts, ...unread];
  const some = allows.length > 0;
  // An unread allow can only add access, so it cannot make what is plainly open any less so.
  const result = ending && some && !doubts.length ? rule.status === 'to close' ? 'still open' : 'open before approval'
    : unsure.length ? 'cannot tell'
      : rule.status === 'to close' ? some ? 'still open' : 'closed'
        : rule.status === 'not approved' ? some ? 'open before approval' : 'not open'
          : !left.length ? 'in place' : some ? 'partly' : 'missing';
  return {result, by: [...new Set([...allows, ...unsure])], open: some && left.length ? leftOver(wanted, holes) : []};
}

/** All addresses, or all of one family: exports write either for "any". */
const everything = side => side.spans.some(([low, high]) => low === 0n && high >= V4 || low === V4 && high >= V6);

/** Whether an allow rule is about this design, another's, or cannot be told. */
function concerns(rule, own) {
  // `any` overlaps every address, so by itself it says nothing about whose rule this is.
  const mine = side => !everything(side) && meet(setOf(side.spans), own);
  if (everything(rule.source) && everything(rule.destination) || mine(rule.source) || mine(rule.destination)) return 'ours';
  const unread = side => side.unknown || side.spans.some(isName) && own.some(isAddress);
  return unread(rule.source) || unread(rule.destination) ? 'maybe' : 'theirs';
}

/** The parts of a set that no box reaches on its `i`th side. */
const outside = (set, list, i) => less(set, setOf(list.flatMap(box => box[i].map(span => [...span]))));

/**
 * Whether a rule is too wide whatever its unread values are: a port no listed rule has, or an address no
 * listed rule has on that side. A host name may be the same host as a listed address, so it proves nothing.
 */
function certainlyMore(rule, listed) {
  const box = boxOf(rule);
  if (box[2].length && outside(box[2], listed, 2).length) return true;
  return [0, 1].some(i => {
    const named = listed.some(other => other[i].some(isName));
    // A listed name may stand for one address, never for a range of them.
    return outside(box[i], listed, i).some(span => !isName(span) && (!named || span[1] - span[0] > 1n));
  });
}

/** Whether what can be read of a rule meets one of the boxes. */
const readMeets = (rule, list) => list.some(box => boxOf(rule).every((set, i) => !set.length || meet(set, box[i])));

export function checkRules({rows, rules, own}) {
  const on = new Map();
  for (const rule of rules) {
    if (!on.has(rule.firewall)) on.set(rule.firewall, []);
    on.get(rule.firewall).push(rule);
  }
  const walls = new Map([...on].map(([id, real]) => [id, firewall(real)]));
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
  const listed = rows.map(rule => ({...rule, ...judge(rule, walls.get(rule.firewall), needed.get(rule.firewall) ?? [])}));

  const ownSpans = setOf(own.map(address => spanOf(address)).filter(Boolean));
  const beyond = [];
  let others = 0;
  const elsewhere = [];
  for (const rule of rules.filter(r => r.action === 'allow')) {
    const {denies, passes} = walls.get(rule.firewall);
    // Shut off by what comes before it, so it opens nothing.
    if (!passes.has(rule)) continue;
    const whose = concerns(rule, ownSpans);
    if (whose === 'theirs') {
      others++;
      // `any` takes in the design's own addresses, so these are shown, though nothing says they are its own.
      if (everything(rule.source) || everything(rule.destination)) elsewhere.push(rule);
      continue;
    }
    const all = reported.get(rule.firewall), mine = needed.get(rule.firewall);
    const unread = unreadable(rule);
    const open = passes.get(rule);
    // What an unread rule shows too much of may be what an earlier deny takes away.
    const untouched = !before(denies, rule).some(deny => readMeets(rule, [boxOf(deny)]));
    if (whose === 'ours' && unread && untouched && certainlyMore(rule, all)) {
      beyond.push({rule, result: readMeets(rule, mine) ? 'wider than asked' : 'not on the list'});
      continue;
    }
    if (whose === 'ours' && !unread && !subtract(open, all).length) continue;
    const listedAddresses = setOf(all.flatMap(box => [...box[0], ...box[1]].map(span => [...span])));
    const named = mayApply(rule, all) || [0, 1].some(i => boxOf(rule)[i].some(isName) && !meet(boxOf(rule)[i], listedAddresses));
    // A name may be a listed address, so an excess that rests on one is not certain.
    const sure = whose === 'ours' && !unread && (!named || certainlyMore(rule, all));
    const maybe = whose === 'ours' && !unread && here.get(rule.firewall).flatMap(perhaps)
      // Where the listed rule names no address, a real "any" is still not that address.
      .filter(p => !p.open.some((is, i) => is && everything([rule.source, rule.destination][i])));
    if (maybe && maybe.length && !subtract(open, [...all, ...maybe.map(p => p.box)]).length) {
      beyond.push({rule, result: 'cannot tell'});
      continue;
    }
    const covers = open.some(box => reaches(box, mine));
    beyond.push({rule, result: !sure ? 'cannot tell' : covers ? 'wider than asked' : 'not on the list'});
  }
  return {rows: listed, beyond, others, elsewhere, unchecked: [...new Set(rows.map(r => r.firewall))].filter(id => !on.has(id))};
}
