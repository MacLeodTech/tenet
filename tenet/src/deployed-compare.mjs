/**
 * What real firewall rules allow, compared with the listed ones. A rule is a box: the set of its sources, of its
 * destinations and of its ports. Covering is taking boxes away from boxes, so it is exact, and a long list of
 * addresses is never multiplied out. What cannot be read is never counted as covered, and never as absent.
 */
import {isIP} from 'node:net';
import {written} from './addresses.mjs';

/** One line holds every address: IPv4, then IPv6, then each host name as a point of its own. */
const V4 = 1n << 32n, V6 = V4 + (1n << 128n), END = V6 + (1n << 64n);
const names = new Map(), spelt = [];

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
  // Each a point of its own, apart from ::/0 and from the next, so a set of names stays names.
  if (!names.has(name)) names.set(name, V6 + 1n + 2n * BigInt(spelt.push(name) - 1));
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
const boxOf = rule => boxes.get(rule) ?? boxes.set(rule, sidesOf(rule).map((side, i) => {
  const set = setOf(side.spans);
  // All of IPv4 and all of IPv6 is every address there is, and so every host's.
  return i < 2 && set.length && set[0][0] === 0n && set[0][1] >= V6 ? [[0n, END]] : set;
})).get(rule);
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

const keys = new WeakMap();
const keyOf = set => keys.get(set) ?? keys.set(set, set.join(';')).get(set);

/** Boxes alike on two sides made one, so a long blocklist is a few boxes and leaves few pieces. */
function mergeBoxes(list) {
  for (let i = 0; i < 3; i++) {
    const groups = new Map();
    for (const box of list) {
      const key = box.filter((set, j) => j !== i).map(keyOf).join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(box);
    }
    list = [...groups.values()].map(group => group.length === 1 ? group[0]
      : group[0].map((set, j) => j === i ? setOf(group.flatMap(box => box[i].map(span => [...span]))) : set));
  }
  return list;
}

/** `box` without the holes: each cut to it first, and those that only shorten a side taken before those that split. */
function remainder(box, holes) {
  const near = mergeBoxes(holes.filter(hole => boxMeets(box, hole)).map(hole => hole.map((set, i) => shared(set, box[i]))));
  const whole = hole => hole.filter((set, i) => keyOf(set) === keyOf(box[i])).length;
  return subtract([box], near.sort((a, b) => whole(b) - whole(a)));
}

const anything = i => [[0n, i === 2 ? 196608n : END]];
/** A real rule with every side that is not wholly read taken as anything. */
const widened = rule => sidesOf(rule).map((side, i) => side.unknown ? anything(i) : boxOf(rule)[i]);

/**
 * A firewall's denies, and what each of its allows that is not shut off still lets through: worked out once.
 * Where the rules have an order, a deny comes before an allow at a lower number or the same one; where they
 * have none, nothing is known to come before it.
 */
function firewall(real) {
  const denies = real.filter(r => r.action === 'deny');
  const ordered = denies.filter(r => r.order !== null).sort((a, b) => a.order - b.order);
  const open = new Map(), sureOf = new Map();
  let earlier = [], widest = [], next = 0, merged = 0;
  for (const allow of real.filter(r => r.action === 'allow').sort((a, b) => a.order - b.order)) {
    const from = next;
    while (allow.order !== null && next < ordered.length && ordered[next].order <= allow.order) next++;
    if (next > from) {
      const added = ordered.slice(from, next);
      earlier.push(...added.map(boxOf).filter(filled));
      widest.push(...added.map(widened).filter(filled));
      // Merged only once they have doubled: at every deny, a long alternating list takes the square of its length.
      if (earlier.length + widest.length > 2 * merged + 32) {
        earlier = mergeBoxes(earlier);
        widest = mergeBoxes(widest);
        merged = earlier.length + widest.length;
      }
    }
    const left = filled(boxOf(allow)) ? remainder(boxOf(allow), earlier) : [];
    if (!unreadable(allow)) {
      if (left.length) open.set(allow, left);
      continue;
    }
    // Shut off only if even the widest thing it could be is denied.
    if (earlier.length && !remainder(widened(allow), earlier).length) continue;
    open.set(allow, left);
    // What it opens whatever is unread, taking each earlier deny to be as wide as it can.
    const sides = sidesOf(allow);
    const blocked = widest.map(box => box.map((set, i) => sides[i].unknown ? anything(i) : set));
    sureOf.set(allow, [...remainder(widened(allow), blocked).map(box => box.map((set, i) => sides[i].unknown ? boxOf(allow)[i] : set)),
      ...filled(boxOf(allow)) ? remainder(boxOf(allow), widest) : []]);
  }
  const vague = denies.filter(deny => unreadable(deny) || boxOf(deny).slice(0, 2).some(set => set.some(isName)));
  return {denies, vague, passes: new Map(real.filter(r => open.has(r)).map(r => [r, open.get(r)])), sureOf};
}

/** Whether one of two names is the first label of the other: they may be the same host. */
function alias(a, b) {
  if (!isName(a) || !isName(b)) return false;
  const [one, two] = [a, b].map(span => spelt[Number((span[0] - V6) / 2n)]);
  return !two.includes('.') && one.startsWith(`${two}.`) || !one.includes('.') && two.startsWith(`${one}.`);
}

/** Whether a host name on one side may be what the other says: an address, or the same name written short. */
const maybeSame = (mine, theirs) => mine.some(isName) && theirs.some(isAddress) || mine.some(isAddress) && theirs.some(isName)
  || mine.some(span => theirs.some(other => alias(span, other)));

const holds = set => set.reduce((n, [low, high]) => n + high - low, 0n);
/** How many addresses one host name is taken to have at most: a few of each family, never a network. */
const PER_NAME = 16n;
const addressesIn = set => shared(set, [[0n, V6]]);
/** Whether these addresses are few enough to be those of the names in a set. */
const mayBeOf = (addresses, set) => holds(addresses) <= PER_NAME * BigInt(set.filter(isName).length);
/** Whether an approved rule could need all of a piece, though only a host name in one of the two can say so. */
const mayBeNeeded = (piece, needed) => needed.some(other => !less(piece[2], other[2]).length && [0, 1].every(i => {
  const rest = less(piece[i], other[i]);
  return !rest.length || maybeSame(rest, other[i]) && mayBeOf(addressesIn(rest), other[i]);
}));

/**
 * The denies that may come before an allow and block some of what it opens, though that cannot be told:
 * up to four of their names, the fourth standing for the rest.
 */
function mayBlock(allow, opened, {denies, vague}, names = new Set()) {
  // A side that is not read at all holds nothing, and may be anything.
  const boxes = opened.map(box => box.map((set, i) => set.length ? set : anything(i)));
  // Against plain addresses, only a deny with something unread or named in it can be in doubt.
  const named = boxes.some(box => box[0].some(isName) || box[1].some(isName));
  for (const deny of named ? denies : vague) {
    if (names.size > 3) break;
    if (allow.order !== null && deny.order > allow.order) continue;
    if (mayApply(deny, boxes)) names.add(deny.name || deny.where);
  }
  return names;
}
const few = names => names.size > 3 ? [...[...names].slice(0, 3), 'another'] : [...names];

/**
 * Whether a real rule may apply to what is wanted without its saying so: one side of it is not read,
 * or is a host name where an address is wanted, or the other way round.
 */
function mayApply(rule, wanted) {
  const sides = sidesOf(rule), mine = boxOf(rule);
  return wanted.some(box => {
    let doubt = false;
    // The port first: it is the cheapest way out of a long list.
    for (const i of [2, 0, 1]) {
      if (sides[i].unknown || i < 2 && maybeSame(mine[i], box[i])) doubt = true;
      else if (!meet(mine[i], box[i])) return false;
    }
    return doubt;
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

/** A set as addresses can be written: cut where IPv4 ends, and without the room host names have. */
const byFamily = set => set.flatMap(([low, high]) => [[0n, V4], [V4, V6], [V6, END]].flatMap(([from, to]) => {
  const span = [low > from ? low : from, high < to ? high : to];
  return span[0] < span[1] && (from < V6 || span[1] - span[0] === 1n) ? [span] : [];
}));

/** What is left of one wanted combination, the first few of them. A side left whole keeps the words the list uses. */
function leftOver(wanted, holes) {
  const shown = [];
  let count = 0;
  for (const {box: whole, parts} of wanted) {
    for (const box of subtract([whole], holes)) {
      const [sources, destinations, ports] = box.map((set, i) => set.length === 1 && set[0][0] === whole[i][0][0] && set[0][1] === whole[i][0][1]
        ? [parts[i]] : (i === 2 ? set : byFamily(set)).map(span => spanText(span, i)));
      count += sources.length * destinations.length * ports.length;
      for (const source of sources) for (const destination of destinations) for (const port of ports) {
        if (shown.length >= 5) break;
        shown.push(`${source} -> ${destination} ${port}`);
      }
    }
  }
  return count > shown.length ? [...shown, `and ${count - shown.length} more`] : shown;
}

/** A box as boxes that hold, on each side, host names or addresses and not both. */
const namesApart = whole => [0, 1].reduce((list, i) => list.flatMap(box => [box[i].filter(isName), box[i].filter(span => !isName(span))]
  .filter(part => part.length).map(part => box.map((set, j) => j === i ? part : set))), [whole]);

/**
 * What each allow certainly opens of what is wanted, whatever the denies in doubt stand for: each that may come
 * before it is taken as wide as it can be against the piece in hand. The allows are to be taken in their order,
 * so the denies are added once for each kind of piece and not gathered again for every allow.
 */
function beyondDoubt(doubts) {
  const always = doubts.filter(deny => deny.order === null);
  const ordered = doubts.filter(deny => deny.order !== null).sort((a, b) => a.order - b.order);
  const written = span => spelt[Number((span[0] - V6) / 2n)];
  // Only a name that one of the denies may write short, or in full, widens them for itself.
  const short = new Set(doubts.flatMap(deny => boxOf(deny).slice(0, 2).flat()).filter(isName).map(span => written(span).split('.')[0]));
  const aliased = span => isName(span) && short.has(written(span).split('.')[0]);
  const kinds = new Map();
  return (allow, pieces) => {
    let count = ordered.length;
    if (allow.order !== null) {
      let low = 0;
      while (low < count) {
        const mid = low + count >> 1;
        if (ordered[mid].order <= allow.order) low = mid + 1; else count = mid;
      }
    }
    return pieces.flatMap(namesApart).flatMap(piece => {
      // How wide a deny is taken turns only on what kind of thing the piece holds.
      const key = [0, 1].map(i => `${piece[i].some(isName)} ${piece[i].some(isAddress)} ${piece[i].filter(aliased)}`).join('|');
      let kind = kinds.get(key);
      if (!kind || kind.count > count) kinds.set(key, kind = {count: -1, list: [], merged: 0});
      if (kind.count < count) {
        for (const deny of kind.count < 0 ? [...always, ...ordered.slice(0, count)] : ordered.slice(kind.count, count)) {
          const box = sidesOf(deny).map((side, i) =>
            side.unknown || i < 2 && maybeSame(boxOf(deny)[i], piece[i]) ? anything(i) : boxOf(deny)[i]);
          if (filled(box)) kind.list.push(box);
        }
        kind.count = count;
        // Merged only once they have doubled, as in firewall().
        if (kind.list.length > 2 * kind.merged + 32) {
          kind.list = mergeBoxes(kind.list);
          kind.merged = kind.list.length;
        }
      }
      return remainder(piece, kind.list);
    });
  };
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
  const opened = allow => passes.get(allow).flatMap(hole => mine.map(box => box.map((set, i) => shared(set, hole[i])))).filter(filled);
  // What no deny in doubt can block is open whatever that deny stands for.
  const inOrder = [...allows].sort((a, b) => a.order - b.order), past = beyondDoubt(doubts);
  const sure = allow => past(allow, opened(allow));
  const certain = some && (ending ? !doubts.length || inOrder.some(allow => sure(allow).length)
    : doubts.length > 0 && !subtract(mine, inOrder.flatMap(sure)).length);
  // An unread allow can only add access, so it cannot make what is plainly open any less so.
  const result = certain ? rule.status === 'to close' ? 'still open' : rule.status === 'not approved' ? 'open before approval' : 'in place'
    : unsure.length ? 'cannot tell'
      : rule.status === 'to close' ? some ? 'still open' : 'closed'
        : rule.status === 'not approved' ? some ? 'open before approval' : 'not open'
          : !left.length ? 'in place' : some ? 'partly' : 'missing';
  // What may make an open line wrong: a deny that may block it, or an approved rule that may need it after all.
  let doubt = null;
  if (result === 'still open' || result === 'open before approval') {
    const names = new Set(), pieces = [];
    for (const allow of allows) {
      const open = opened(allow);
      pieces.push(...open);
      mayBlock(allow, open, real, names);
    }
    const name = pieces.length > 0 && mergeBoxes(pieces).every(piece => mayBeNeeded(piece, needed));
    if (names.size || name) doubt = {denies: few(names), name, ...certain && doubts.length > 0 && {part: true}};
  }
  return {result, by: [...new Set([...allows, ...unsure])], open: some && left.length ? leftOver(wanted, holes) : [], ...doubt && {doubt}};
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
 * Whether a rule is too wide whatever its unread values are and whatever each host name stands for: a port no
 * listed rule has; on one side a range, or more addresses than the listed names there could have; or a name
 * that no listed name or address there could be.
 */
const certainlyMore = (rule, list, listed) => {
  // The ranges the rule writes: a name resolves to single addresses, never to one of these.
  const ranges = sidesOf(rule).slice(0, 2).map(side => setOf(side.spans.filter(([low, high]) => high - low > 1n).map(span => [...span])));
  const theirs = [0, 1].map(i => setOf(listed.flatMap(other => other[i].map(span => [...span]))));
  return list.some(box => box[2].length && outside(box[2], listed, 2).length > 0 || [0, 1].some(i => {
    const extra = less(box[i], theirs[i]), addresses = addressesIn(extra);
    return meet(addresses, ranges[i]) || !mayBeOf(addresses, theirs[i])
      || !theirs[i].some(isAddress) && extra.some(span => isName(span) && !theirs[i].some(other => alias(span, other)));
  }));
};
/** Also when some of its plain addresses are paired as nothing listed is, whatever address each name stands for. */
const certainExcess = (rule, list, listed) => certainlyMore(rule, list, listed)
  || subtract(list.map(box => box.map((set, i) => i < 2 ? shared(set, [[0n, V6]]) : set)).filter(filled),
    listed.map(box => box.map((set, i) => i < 2 && set.some(isName) ? anything(i) : set))).length > 0;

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
    const {passes, sureOf} = walls.get(rule.firewall);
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
    const doubted = excess => {
      const denies = few(mayBlock(rule, excess, walls.get(rule.firewall)));
      return denies.length ? {doubt: {denies, name: false}} : {};
    };
    if (whose === 'ours' && unread && certainExcess(rule, sureOf.get(rule), all)) {
      beyond.push({rule, result: readMeets(rule, mine) ? 'wider than asked' : 'not on the list', ...doubted(subtract(sureOf.get(rule), all))});
      continue;
    }
    if (whose === 'ours' && !unread && !subtract(open, all).length) continue;
    const listedAddresses = setOf(all.flatMap(box => [...box[0], ...box[1]].map(span => [...span])));
    const named = mayApply(rule, all) || [0, 1].some(i => boxOf(rule)[i].some(isName) && !meet(boxOf(rule)[i], listedAddresses));
    // A name may be a listed address, so an excess that rests on one is not certain.
    const sure = whose === 'ours' && !unread && (!named || certainExcess(rule, open, all));
    const maybe = whose === 'ours' && !unread && here.get(rule.firewall).flatMap(perhaps)
      // Where the listed rule names no address, a real "any" is still not that address.
      .filter(p => !p.open.some((is, i) => is && everything([rule.source, rule.destination][i])));
    if (maybe && maybe.length && !subtract(open, [...all, ...maybe.map(p => p.box)]).length) {
      beyond.push({rule, result: 'cannot tell'});
      continue;
    }
    const covers = open.some(box => reaches(box, mine));
    const result = !sure ? 'cannot tell' : covers ? 'wider than asked' : 'not on the list';
    beyond.push({rule, result, ...sure && doubted(subtract(open, all))});
  }
  return {rows: listed, beyond, others, elsewhere, unchecked: [...new Set(rows.map(r => r.firewall))].filter(id => !on.has(id))};
}
