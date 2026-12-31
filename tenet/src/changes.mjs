/**
 * What changed from the approved design, and who must see it. Anything the sorting below does not name needs
 * the board, so something new in a design file cannot slip past.
 */
import {existsSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {facts} from './facts.mjs';
import {unusable} from './accepted.mjs';
import {outputsFor} from './pipeline.mjs';
import {problem} from './waivers.mjs';
import {isLink, writeOwn} from './write.mjs';
import {markdown} from './text.mjs';

export const GROUPS = ['security', 'board', 'noted'];
const WORDING = ['name', 'description', 'title', 'icon', 'adrs'];
const ADDRESSES = ['terraform-address', 'compose-service', 'kubernetes-workload'];
const RELAXING = ['external', 'allowed-sources'];

const lost = (was, now) => (was ?? []).filter(x => !(now ?? []).includes(x));

/**
 * A waiver or an accepted finding covers no more than before only if each usable entry now has an old one of its
 * own that was at least as wide: the same thing covered, no narrower "only", and no earlier date.
 */
function exemption(kind, was, now) {
  if (was === undefined) return 'security';
  if (now === undefined) return 'noted';
  const usable = ({covers, ...entry}) => !(kind === 'waiver' ? problem(entry) : unusable(entry));
  const spare = was.filter(usable);
  let reworded = false;
  // The widest first, so that a narrow one does not take the only old entry wide enough for another.
  const widest = (a, b) => Number(!!a.only) - Number(!!b.only) || String(b.expires).localeCompare(String(a.expires));
  for (const entry of now.filter(usable).sort(widest)) {
    const [old] = spare.filter(o => JSON.stringify(o.covers) === JSON.stringify(entry.covers) && (!o.only || o.only === entry.only)
      && o.expires >= entry.expires).sort((a, b) => a.expires.localeCompare(b.expires));
    if (!old) return 'security';
    spare.splice(spare.indexOf(old), 1);
    const {expires, only, ...rest} = entry;
    const {expires: before, only: limit, ...had} = old;
    reworded ||= JSON.stringify(rest) !== JSON.stringify(had);
  }
  const seen = new Set(was.map(entry => JSON.stringify(entry)));
  return reworded || now.some(entry => !usable(entry) && !seen.has(JSON.stringify(entry))) ? 'board' : 'noted';
}

/** True when everything in `was` is still in `now`, copies counted. */
function kept(was, now) {
  const rest = (now ?? []).map(x => JSON.stringify(x));
  return was.every(x => {
    const at = rest.indexOf(JSON.stringify(x));
    if (at >= 0) rest.splice(at, 1);
    return at >= 0;
  });
}

const addresses = value => [value].flat().filter(a => typeof a === 'string' && a.trim()).length;

/** A new id for something otherwise the same: nothing has to change for it, but it is pointed out. */
const isId = ([kind, , b, c]) => (kind === 'connection' && c === 'id') || (kind === 'relationship' && b === 'id');

/** How much a protocol protects what it carries: 2 proves both ends, 1 encrypts, 0 is not known to. */
const strength = protocol => ({mtls: 2, https: 1, tls: 1, sftp: 1})[String(protocol).toLowerCase()] ?? 0;

/** The protocols between two parts protect less: one that protected is gone with nothing as strong in its place, or a weaker one is there now. */
function weakened(was = [], now = []) {
  const added = now.filter(p => !was.includes(p)).map(strength);
  return lost(was, now).some(p => strength(p) > 0 && !added.some(s => s >= strength(p)))
    || (was.length > 0 && Math.min(...now.map(strength)) < Math.min(...was.map(strength)));
}

function groupOf(path, was, now) {
  const [kind] = path;
  if (isId(path) || kind === 'wording') return 'noted';
  if (kind === 'connection' && path.length === 3 && weakened(was, now)) return 'security';
  if (kind === 'waiver' || kind === 'accepted') return exemption(kind, was, now);
  if (['standards', 'set', 'rule', 'pattern'].includes(kind)) return was === undefined ? 'noted' : 'security';
  const field = kind === 'connection' ? path[3] : ['node', 'design', 'environment', 'zone', 'flow', 'relationship'].includes(kind) ? path.at(-1) : undefined;
  if (kind === 'control') return was === undefined || kept(was, now) ? 'noted' : 'security';
  if (kind === 'runtime') {
    if (now === undefined) return 'security';
    if (!ADDRESSES.includes(path[2])) return RELAXING.includes(path[2]) ? 'security' : 'board';
    // An address emptied, or one resource fewer, leaves something unchecked; so can one that is new.
    if (was === undefined) return 'board';
    if (!addresses(now) || addresses(now) < addresses(was)) return 'security';
    return addresses(now) > addresses(was) ? 'board' : 'noted';
  }
  if (kind === 'firewall') return was === undefined ? 'board' : 'security';
  if (kind === 'walls') return lost(was, now).length ? 'security' : 'board';
  if (kind === 'environment' && path.length === 3 && field === 'production') return now === undefined ? 'security' : 'noted';
  if (kind === 'environment' && path.length === 3 && field === 'shared' && now !== undefined) return 'security';
  if (kind === 'zone' && path.length === 3 && (field === 'cloud' || (field === 'dmz' && now !== undefined))) return 'security';
  // ['node', id] is the part's type and ['flow', id] its steps, whatever their ids are.
  const isField = kind === 'design' || kind === 'connection' || path.length > 2;
  return isField && WORDING.includes(field) ? 'noted' : 'board';
}

const happened = (was, now) => was === undefined ? 'added' : now === undefined ? 'removed' : 'changed';

const said = value => value === undefined ? 'none' : typeof value === 'string' ? value
  : Array.isArray(value) && value.every(v => typeof v !== 'object') ? value.join(', ') || 'none' : JSON.stringify(value);

const holderOf = (kind, id) => kind === 'connection' ? JSON.parse(id).join(' -> ')
  : kind === 'design' ? 'the design' : kind === 'flow' ? `flow '${id}'` : `'${id}'`;

function messageOf(path, was, now) {
  const [kind, a, b] = path;
  const moved = `${said(was)} -> ${said(now)}`;
  if (kind === 'wording') return `${holderOf(a, b)} description of control group ${path[3]}: ${moved}`;
  if (isId(path)) return `${kind === 'connection' ? `${a} -> ${b} connection` : `the relationship of '${a}'`} id: ${moved}`;
  if (kind === 'control') {
    return `${a === 'node' ? b : holderOf(a, b)}: ${path[3]} ${happened(was, now)}`;
  }
  const until = list => list?.map(e => e?.expires).join(', ');
  if (kind === 'waiver' || kind === 'accepted') {
    const what = kind === 'waiver' ? `waiver of ${a} on ${b}` : `accepted ${b} finding in ${a}`;
    return `${what} ${happened(was, now)}${was && now ? `: until ${until(was)} -> ${until(now)}` : ` (until ${until(was ?? now)})`}`;
  }
  if (kind === 'standards') return `standards ${a}: ${moved}`;
  if (kind === 'set') return `set '${a}' ${happened(was, now)}`;
  if (kind === 'rule') return `rule ${b} of set '${a}' ${happened(was, now)}`;
  if (kind === 'pattern') return `the pattern was ${happened(was, now)}`;
  if (kind === 'walls') {
    if (now === undefined) return `${a} -> ${b} no longer crosses a border (was ${said(was)})`;
    if (was === undefined) return `${a} -> ${b} now crosses a border, passing ${now.length ? said(now) : 'no firewall'}`;
    return `${a} -> ${b} now passes ${now.length ? said(now) : 'no firewall'} (was ${said(was)})`;
  }
  if (kind === 'connection' || (kind === 'relationship' && path.length === 2)) {
    const what = kind === 'connection' ? `${a} -> ${b}` : `the relationship of '${a}'`;
    const field = kind === 'connection' ? path[3] : 'records';
    if (field !== 'records') return `${what} ${field ?? 'protocol'}: ${moved}`;
    if (was?.length !== 1 || now?.length !== 1) return `${what}: ${now?.length ?? 0} written, ${was?.length ?? 0} approved, or they differ`;
    const keys = Object.keys({...was[0], ...now[0]}).filter(k => JSON.stringify(was[0][k]) !== JSON.stringify(now[0][k]));
    return `${what} ${keys.join(', ')}: ${keys.map(k => `${said(was[0][k])} -> ${said(now[0][k])}`).join('; ')}`;
  }
  if (kind === 'firewall') return `'${a}' firewall: ${moved}`;
  if (kind === 'contains') return `'${b}' inside '${a}' ${was === undefined ? 'is new' : 'is approved but gone'}`;
  if (kind === 'design') return `the design's ${a}: ${moved}`;
  if (kind === 'runtime') return `'${a}' ${b}: ${moved}`;
  return `'${a}' ${b ?? (kind === 'node' ? 'type' : kind === 'flow' ? 'steps' : kind)}: ${moved}`;
}

/** The steps of a journey that differ, between those it starts and ends with alike. */
function stepChanges(was = [], now = []) {
  let start = 0, end = 0;
  while (start < was.length && start < now.length && was[start] === now[start]) start++;
  while (end < was.length - start && end < now.length - start && was.at(-1 - end) === now.at(-1 - end)) end++;
  const [old, is] = [was.slice(start, was.length - end), now.slice(start, now.length - end)];
  const said = Array.from({length: Math.max(old.length, is.length)}, (_, i) => `step ${start + i + 1}`
    + (old[i] === undefined ? ` added: ${is[i]}` : is[i] === undefined ? ` removed: ${old[i]}` : `: ${old[i]} -> ${is[i]}`));
  return {said: said.join('; '), was: old.join('; ') || 'none', now: is.join('; ') || 'none'};
}

/** What it was or is, short enough to stand in a table. */
function shown(path, value, other) {
  const [kind] = path;
  if (value === undefined) return 'none';
  if (kind === 'control') {
    if (other === undefined) return 'required';
    const settings = list => Object.assign({}, ...list.map(r => (r.requirement ?? r).config));
    const [mine, theirs] = [settings(value), settings(other)];
    const keys = Object.keys({...mine, ...theirs}).filter(key => JSON.stringify(mine[key]) !== JSON.stringify(theirs[key]));
    return short(keys.map(key => `${key}: ${JSON.stringify(mine[key])}`).join('; ') || 'required');
  }
  if (kind === 'waiver' || kind === 'accepted') return `until ${value.map(e => e?.expires).join(', ')}`;
  if (['set', 'rule', 'contains'].includes(kind)) return 'present';
  return short(said(value));
}

const short = text => text.length > 160 ? `${text.slice(0, 159)}…` : text;

/** The control a change is about, if it is about one. */
const controlOf = ([kind, a, b, c]) => kind === 'control' ? c : kind === 'accepted' ? b : kind === 'waiver' ? a : null;

/** Whole things that are new or gone, each said once: what belongs to them is not listed field by field. */
function wholes(before, after) {
  const parts = new Set(), pairs = new Set(), list = [];
  for (const [mine, theirs, word, was] of [[after, before, 'new', false], [before, after, 'approved but gone', true]])
    for (const [key, {path, value, element}] of mine) {
      const [kind, a, b] = path;
      if (theirs.has(key)) continue;
      if (['node', 'environment', 'zone'].includes(kind) && path.length === 2) {
        if (kind === 'node') parts.add(a);
        const has = (...rest) => mine.get(JSON.stringify(rest))?.value === true;
        const wall = kind === 'node' && mine.has(JSON.stringify(['firewall', a]));
        const production = kind === 'environment' && has(kind, a, 'production'), dmz = kind === 'zone' && has(kind, a, 'dmz');
        const what = wall ? 'firewall' : kind === 'node' ? 'part' : production ? 'production environment' : dmz ? 'DMZ zone' : kind;
        const outside = !was && kind === 'node' && has('runtime', a, 'external') ? ' (an outside system)' : '';
        list.push({group: was && (wall || production || dmz) ? 'security' : 'board', element,
          message: `${what} '${a}' is ${word}${outside}`,
          control: null, was: was ? short(said(value === true ? 'present' : value)) : 'none', now: was ? 'none' : short(said(value === true ? 'present' : value))});
      } else if (kind === 'connection' && path.length === 3) {
        pairs.add(JSON.stringify([a, b]));
        const walls = !was && mine.get(JSON.stringify(['walls', a, b]))?.value;
        const passing = walls ? `, passing ${walls.length ? said(walls) : 'no firewall'}` : '';
        list.push({group: 'board', element, message: `connection ${a} -> ${b} (${said(value) === 'none' ? 'no protocol' : said(value)}) is ${word}${passing}`,
          control: null, was: was ? `${a} -> ${b}` : 'none', now: was ? 'none' : `${a} -> ${b}`});
      }
    }
  const covered = ([kind, a, b]) =>
    (['node', 'runtime', 'firewall'].includes(kind) && parts.has(a))
    || ((kind === 'control' || kind === 'wording') && ((a === 'node' && parts.has(b)) || (a === 'relationship' && parts.has(b)) || (a === 'connection' && pairs.has(b))))
    || (kind === 'relationship' && parts.has(a))
    || (['connection', 'walls'].includes(kind) && pairs.has(JSON.stringify([a, b])))
    || (kind === 'contains' && (parts.has(a) || parts.has(b)))
    || (kind === 'rule' && [before, after].some(map => !map.has(JSON.stringify(['set', a]))))
    || (['environment', 'zone'].includes(kind) && [before, after].some(map => !map.has(JSON.stringify([kind, a]))));
  return {list, covered};
}

/** Security first, then what needs a look, then by part. */
export const ordered = list => [...list].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || Number(!!b.warn) - Number(!!a.warn) || String(a.element ?? '').localeCompare(String(b.element ?? '')));

/** One connection of several said another way, and nothing else about any of them different. */
function reworded(was, now) {
  if (!was || !now) return true;
  const rest = now.map(entry => JSON.stringify(entry));
  const gone = was.filter(entry => {
    const at = rest.indexOf(JSON.stringify(entry));
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
  const bare = ({says, ...entry}) => JSON.stringify(entry);
  return gone.length === 1 && rest.length === 1 && bare(gone[0]) === bare(JSON.parse(rest[0]));
}

export function changes(approved, asBuilt) {
  const [before, after] = [facts(approved), facts(asBuilt)];
  const {list, covered} = wholes(before, after);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [old, now] = [before.get(key), after.get(key)];
    const {path, element} = now ?? old;
    if (covered(path) || JSON.stringify(old?.value) === JSON.stringify(now?.value)) continue;
    // A copy added or taken away has its own line; its id coming or going says nothing more.
    if (isId(path) && old?.value.length !== now?.value.length) continue;
    // A group of controls that came or went with its controls is said by them.
    if (path[0] === 'wording' && !(old && now)) {
      const held = map => JSON.stringify([...map.values()].filter(f => f.path[0] === 'control' && f.path[1] === path[1] && f.path[2] === path[2])
        .map(f => f.path[3]).sort());
      if (held(before) !== held(after)) continue;
    }
    // A description nobody wrote follows the name, which is said already.
    if (path[0] === 'node' && path[2] === 'description' && old && now) {
      const name = JSON.stringify(['node', path[1], 'name']);
      if (before.get(name)?.value === old.value && after.get(name)?.value === now.value) continue;
    }
    // A new protocol is said once, not again for the connection that carries it.
    if (path[0] === 'connection' && path[3] === 'records' && old && now) {
      const pair = JSON.stringify(path.slice(0, 3));
      const bare = fact => JSON.stringify(fact.value.map(({protocol, ...rest}) => JSON.stringify(rest)).sort());
      if (JSON.stringify(before.get(pair).value) !== JSON.stringify(after.get(pair).value) && bare(old) === bare(now)) continue;
    }
    const several = old?.paired || now?.paired;
    const group = several ? reworded(old?.value, now?.value) ? 'noted' : 'board'
      : (now ?? old).quiet ? 'noted' : groupOf(path, old?.value, now?.value);
    // Of several copies only what each says is shown; the rest of them has its own lines.
    const [was, is] = [old, now].map(fact => fact?.paired ? fact.value.map(entry => entry.says ?? 'none') : fact?.value);
    // Nothing to approve, yet it can point somewhere else: an id, or an address renamed.
    const warn = isId(path) || (group === 'noted' && path[0] === 'runtime' && ADDRESSES.includes(path[2]));
    // A journey says which steps differ, where its steps can be read and it is they that differ.
    const steps = path[0] === 'flow' && path.length === 2 && (old ? old.steps : true) && (now ? now.steps : true) ? stepChanges(old?.steps, now?.steps) : null;
    list.push({group, element, message: steps?.said ? `'${path[1]}' steps: ${steps.said}` : messageOf(path, was, is),
      control: controlOf(path), ...warn ? {warn} : {}, was: steps?.said ? short(steps.was) : shown(path, was, is), now: steps?.said ? short(steps.now) : shown(path, is, was)});
  }
  return ordered(list);
}

/** The sections of the list, in the order a reader should look. */
const SECTIONS = [['Security controls removed or weakened', c => c.group === 'security'], ['Other changes that need the board', c => c.group === 'board'],
  ['Noted, but worth a look', c => c.group === 'noted' && c.warn], ['Noted only', c => c.group === 'noted' && !c.warn]];

export function summary(list) {
  const [security, board, look, noted] = SECTIONS.map(([, has]) => list.filter(has).length);
  return `For the board: ${security} security, ${board} other. Worth a look: ${look}. Noted: ${noted}.`;
}

export const against = ({source, version, commit}) => commit ? `${source}, tag ${version} (commit ${commit})` : source;
const cell = value => markdown(String(value).replace(/\s+/g, ' '));

export function changesMarkdown(list, {title, warning, ...about}) {
  const groups = SECTIONS.flatMap(([heading, has]) => {
    const rows = list.filter(has).map(c => `| ${[c.message, c.was, c.now].map(cell).join(' | ')} |`);
    return [`## ${heading}`, '', ...rows.length ? ['| Change | Was | Now |', '|---|---|---|', ...rows] : ['None.'], ''];
  });
  return [`# ${cell(title)}: changes from the approved design`, '', `Compared with ${cell(against(about))}.`, '', summary(list),
    ...warning ? ['', `**${cell(warning)}.**`] : [], '', ...groups].join('\n');
}

const markerFor = file => `<!--tenet-changes ${basename(outputsFor(file).svg, '.svg').replace(/[<>]/g, '')}-->`;
const ours = (file, path) => isLink(path) || !existsSync(path) || readFileSync(path, 'utf8').startsWith(markerFor(file));

export function writeChanges(file, list, about) {
  const path = outputsFor(file).changes;
  if (!ours(file, path)) throw new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
  writeOwn(path, `${markerFor(file)}\n${changesMarkdown(list, about)}`);
  return path;
}

/** A list from an earlier run must not be read as this one's. */
export function staleChanges(file, message) {
  const path = outputsFor(file).changes;
  if (existsSync(path) && !isLink(path) && ours(file, path))
    writeOwn(path, `${markerFor(file)}\n# Out of date\n\nThe designs could not be compared: ${cell(message)}\n`);
}
