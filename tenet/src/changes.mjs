/**
 * What changed from the approved design, and who must see it. Anything the sorting below does not name needs
 * the board, so something new in a design file cannot slip past.
 */
import {facts} from './facts.mjs';

export const GROUPS = ['security', 'board', 'noted'];
const WORDING = ['name', 'description', 'title', 'icon', 'adrs'];
const ADDRESSES = ['terraform-address', 'compose-service', 'kubernetes-workload'];
const RELAXING = ['external', 'allowed-sources'];

const lost = (was, now) => (was ?? []).filter(x => !(now ?? []).includes(x));

function groupOf(path, was, now) {
  const [kind] = path;
  const field = kind === 'connection' ? path[3] : ['node', 'design', 'environment', 'zone', 'flow'].includes(kind) ? path.at(-1) : undefined;
  if (kind === 'control') return was === undefined ? 'noted' : 'security';
  if (kind === 'runtime') {
    if (now === undefined) return 'security';
    return ADDRESSES.includes(path[2]) ? 'noted' : RELAXING.includes(path[2]) ? 'security' : 'board';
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

const said = value => value === undefined ? 'none' : typeof value === 'string' ? value
  : Array.isArray(value) && value.every(v => typeof v !== 'object') ? value.join(', ') || 'none' : JSON.stringify(value);

function messageOf(path, was, now) {
  const [kind, a, b] = path;
  const moved = `${said(was)} -> ${said(now)}`;
  if (kind === 'control') return `${a}: ${b} ${was === undefined ? 'added' : now === undefined ? 'removed' : 'changed'}`;
  if (kind === 'walls') {
    if (now === undefined) return `${a} -> ${b} no longer crosses a border (was ${said(was)})`;
    if (was === undefined) return `${a} -> ${b} now crosses a border, passing ${now.length ? said(now) : 'no firewall'}`;
    return `${a} -> ${b} now passes ${now.length ? said(now) : 'no firewall'} (was ${said(was)})`;
  }
  if (kind === 'connection') return `${a} -> ${b} ${path[3] ?? 'protocol'}: ${moved}`;
  if (kind === 'firewall') return `'${a}' firewall: ${moved}`;
  if (kind === 'contains') return `'${b}' inside '${a}' ${was === undefined ? 'is new' : 'is approved but gone'}`;
  if (kind === 'design') return `the design's ${a}: ${moved}`;
  if (kind === 'runtime') return `'${a}' ${b}: ${moved}`;
  return `'${a}' ${b ?? (kind === 'node' ? 'type' : kind === 'flow' ? 'steps' : kind)}: ${moved}`;
}

/** Whole things that are new or gone, each said once: what belongs to them is not listed field by field. */
function wholes(before, after) {
  const parts = new Set(), pairs = new Set(), list = [];
  for (const [mine, theirs, word, was] of [[after, before, 'new', false], [before, after, 'approved but gone', true]])
    for (const [key, {path, value, element}] of mine) {
      const [kind, a, b] = path;
      if (theirs.has(key)) continue;
      if (['node', 'environment', 'zone'].includes(kind) && path.length === 2) {
        if (kind === 'node') parts.add(a);
        const wall = kind === 'node' && mine.has(JSON.stringify(['firewall', a]));
        list.push({group: wall && was ? 'security' : 'board', element,
          message: `${wall ? 'firewall' : kind === 'node' ? 'part' : kind} '${a}' is ${word}`,
          was: was ? said(value) : 'none', now: was ? 'none' : said(value)});
      } else if (kind === 'connection' && path.length === 3) {
        pairs.add(JSON.stringify([a, b]));
        list.push({group: 'board', element, message: `connection ${a} -> ${b} (${said(value) === 'none' ? 'no protocol' : said(value)}) is ${word}`,
          was: was ? `${a} -> ${b}` : 'none', now: was ? 'none' : `${a} -> ${b}`});
      }
    }
  const covered = ([kind, a, b]) =>
    ['node', 'runtime', 'firewall'].includes(kind) && parts.has(a)
    || (kind === 'control' && (parts.has(a) || [...pairs].some(p => JSON.parse(p).join(' -> ') === a)))
    || (['connection', 'walls'].includes(kind) && pairs.has(JSON.stringify([a, b])))
    || (kind === 'contains' && (parts.has(a) || parts.has(b)))
    || (['environment', 'zone'].includes(kind) && [before, after].some(map => !map.has(JSON.stringify([kind, a]))));
  return {list, covered};
}

export function changes(approved, asBuilt) {
  const [before, after] = [facts(approved), facts(asBuilt)];
  const {list, covered} = wholes(before, after);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [old, now] = [before.get(key), after.get(key)];
    const {path, element} = now ?? old;
    if (covered(path) || JSON.stringify(old?.value) === JSON.stringify(now?.value)) continue;
    list.push({group: groupOf(path, old?.value, now?.value), element, message: messageOf(path, old?.value, now?.value),
      was: said(old?.value), now: said(now?.value)});
  }
  return list.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || String(a.element ?? '').localeCompare(String(b.element ?? '')));
}
