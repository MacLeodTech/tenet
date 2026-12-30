/**
 * What changed from the approved design, and who must see it. Anything the sorting below does not name needs
 * the board, so something new in a design file cannot slip past.
 */
import {existsSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {facts} from './facts.mjs';
import {outputsFor} from './pipeline.mjs';
import {isLink, writeOwn} from './write.mjs';

export const GROUPS = ['security', 'board', 'noted'];
const WORDING = ['name', 'description', 'title', 'icon', 'adrs'];
const ADDRESSES = ['terraform-address', 'compose-service', 'kubernetes-workload'];
const RELAXING = ['external', 'allowed-sources'];

const lost = (was, now) => (was ?? []).filter(x => !(now ?? []).includes(x));

/** A waiver or an accepted finding covers more when it is new, lasts longer or loses "only". */
function exemption(was, now) {
  if (was === undefined) return 'security';
  if (now === undefined) return 'noted';
  const last = list => list.map(e => String(e?.expires)).sort().at(-1);
  const narrow = list => list.every(e => e?.only);
  if (last(now) > last(was) || (narrow(was) && !narrow(now)) || now.length > was.length) return 'security';
  const undated = list => JSON.stringify(list.map(({expires, ...rest}) => rest));
  return undated(was) === undated(now) ? 'noted' : 'board';
}

function groupOf(path, was, now) {
  const [kind] = path;
  if (kind === 'waiver' || kind === 'accepted') return exemption(was, now);
  if (['standards', 'set', 'rule', 'pattern'].includes(kind)) return was === undefined ? 'noted' : 'security';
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

const happened = (was, now) => was === undefined ? 'added' : now === undefined ? 'removed' : 'changed';

const said = value => value === undefined ? 'none' : typeof value === 'string' ? value
  : Array.isArray(value) && value.every(v => typeof v !== 'object') ? value.join(', ') || 'none' : JSON.stringify(value);

function messageOf(path, was, now) {
  const [kind, a, b] = path;
  const moved = `${said(was)} -> ${said(now)}`;
  if (kind === 'control') return `${a}: ${b} ${happened(was, now)}`;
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
  if (kind === 'connection') return `${a} -> ${b} ${path[3] ?? 'protocol'}: ${moved}`;
  if (kind === 'firewall') return `'${a}' firewall: ${moved}`;
  if (kind === 'contains') return `'${b}' inside '${a}' ${was === undefined ? 'is new' : 'is approved but gone'}`;
  if (kind === 'design') return `the design's ${a}: ${moved}`;
  if (kind === 'runtime') return `'${a}' ${b}: ${moved}`;
  return `'${a}' ${b ?? (kind === 'node' ? 'type' : kind === 'flow' ? 'steps' : kind)}: ${moved}`;
}

/** What it was or is, short enough to stand in a table. */
function shown(path, value, other) {
  const [kind] = path;
  if (value === undefined) return 'none';
  if (kind === 'control') {
    if (other === undefined) return 'required';
    const settings = list => Object.assign({}, ...list.map(r => r.config));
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
const controlOf = ([kind, a, b]) => kind === 'control' || kind === 'accepted' ? b : kind === 'waiver' ? a : null;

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
          control: null, was: was ? short(said(value === true ? 'present' : value)) : 'none', now: was ? 'none' : short(said(value === true ? 'present' : value))});
      } else if (kind === 'connection' && path.length === 3) {
        pairs.add(JSON.stringify([a, b]));
        list.push({group: 'board', element, message: `connection ${a} -> ${b} (${said(value) === 'none' ? 'no protocol' : said(value)}) is ${word}`,
          control: null, was: was ? `${a} -> ${b}` : 'none', now: was ? 'none' : `${a} -> ${b}`});
      }
    }
  const covered = ([kind, a, b]) =>
    ['node', 'runtime', 'firewall'].includes(kind) && parts.has(a)
    || (kind === 'control' && (parts.has(a) || [...pairs].some(p => JSON.parse(p).join(' -> ') === a)))
    || (['connection', 'walls'].includes(kind) && pairs.has(JSON.stringify([a, b])))
    || (kind === 'contains' && (parts.has(a) || parts.has(b)))
    || (kind === 'rule' && [before, after].some(map => !map.has(JSON.stringify(['set', a]))))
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
      control: controlOf(path), was: shown(path, old?.value, now?.value), now: shown(path, now?.value, old?.value)});
  }
  return list.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || String(a.element ?? '').localeCompare(String(b.element ?? '')));
}

const HEADINGS = {security: 'Security controls removed or weakened', board: 'Other changes that need the board', noted: 'Noted only'};
const cell = value => String(value).replace(/\s+/g, ' ').replace(/</g, '&lt;').replace(/\|/g, '\\|');

export function changesMarkdown(list, {title, source, version, commit, warning}) {
  const against = commit ? `${source}, tag ${version} (commit ${commit})` : source;
  const groups = GROUPS.flatMap(group => {
    const rows = list.filter(c => c.group === group).map(c => `| ${[c.message, c.was, c.now].map(cell).join(' | ')} |`);
    return [`## ${HEADINGS[group]}`, '', ...rows.length ? ['| Change | Was | Now |', '|---|---|---|', ...rows] : ['None.'], ''];
  });
  return [`# ${cell(title)}: changes from the approved design`, '', `Compared with ${cell(against)}.`,
    ...warning ? ['', `**${cell(warning)}.**`] : [], '', ...groups].join('\n');
}

const markerFor = file => `<!--tenet-changes ${basename(outputsFor(file).svg, '.svg').replaceAll('-->', '')}-->`;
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
