/** What each journey of a design says, step by step, and what stands on the way. Nothing is drawn here. */
import {findingsOf, crossingRows, names} from './crossings.mjs';
import {controlIds} from './diagram.mjs';
import {markdown} from './text.mjs';
import {hopsOf, zonesOf} from './zones.mjs';

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const pairsOf = r => {
  const {connects, interacts} = r['relationship-type'] ?? {};
  if (connects) return [[connects.source?.node, connects.destination?.node]];
  return interacts ? [interacts.nodes ?? []].flat().map(node => [interacts.actor, node]) : [];
};

/** What a part is called on the page and in the list, two that would read the same told apart. */
export function labelsOf(arch) {
  if (zonesOf(arch)) return names(arch).label;
  const count = new Map();
  for (const n of arch.nodes) count.set(String(n.name), (count.get(String(n.name)) ?? 0) + 1);
  const labels = new Map(arch.nodes.map(n => [n['unique-id'], count.get(String(n.name)) > 1 ? `${n.name} [${n['unique-id']}]` : String(n.name)]));
  return id => labels.get(id);
}

/** The connections no step uses. The same app's connection in another environment is explained with it. */
function unexplained(arch, used, blocks) {
  const nodes = new Map(arch.nodes.map(n => [n['unique-id'], n]));
  // What a connection inside one environment is in any of them, and which it is in; null for every other.
  const alike = (r, [from, to]) => {
    const [first, second] = [from, to].map(id => nodes.get(id)?.environment);
    if (first === undefined || first !== second) return null;
    const part = id => {
      const block = blocks.get(id), dot = id.indexOf('.');
      return block && dot > 0 ? [block, id.slice(dot + 1)] : id;
    };
    return {key: JSON.stringify([part(from), part(to), String(r.protocol ?? '')]), environment: first};
  };
  const relationships = arch.relationships ?? [];
  const told = new Map();
  for (const r of relationships.filter(r => used.has(r['unique-id']))) for (const found of pairsOf(r).map(pair => alike(r, pair)))
    if (found) told.set(found.key, (told.get(found.key) ?? new Set()).add(found.environment));
  const explained = found => found !== null && [...told.get(found.key) ?? []].some(environment => environment !== found.environment);
  return relationships.filter(r => !used.has(r['unique-id'])).flatMap(r => pairsOf(r)
    .filter(pair => !explained(alike(r, pair)))
    .map(([from, to]) => ({from, to, protocol: typeof r.protocol === 'string' ? r.protocol : ''})));
}

export function flowModel(arch, findings, {ran = true, repoChecks = false, blocks = new Map()} = {}) {
  const label = labelsOf(arch);
  const relationships = new Map((arch.relationships ?? []).map(r => [r['unique-id'], r]));
  const crossings = zonesOf(arch) ? crossingRows(arch, findings, ran) : [];
  const used = new Set();
  const said = f => [f.control, f.message].filter(Boolean).join(' ');
  // Not shown to hold: what could not be checked, and a failure somebody has waived for a time.
  const open = f => f.unverified || String(f.message).includes('(waived by ');

  /** The result of one hop of a connection, and why it is not met. */
  const judge = (r, from, to) => {
    const hop = hopsOf(r).find(h => h.from.id === from && h.to.id === to);
    const here = hop ? findingsOf(r, hop, findings) : findings.filter(f => f.element === r['unique-id']);
    const crossing = crossings.find(c => c.id === r['unique-id'] && c.ends[0] === from && c.ends[1] === to);
    const errors = here.filter(f => f.severity === 'error');
    if (errors.length) return ['failed', errors.map(said)];
    const unsure = here.filter(open);
    if (unsure.length) return ['to validate', unsure.map(said)];
    const own = controlIds(r);
    if (!crossing && !own.length) return [null, []];
    if (!ran) return ['to validate', ['the checks did not run']];
    if (crossing && crossing.result !== 'met') return ['to validate', crossing.reasons];
    if (own.length && !repoChecks) return ['to validate', ['the repository was not checked']];
    return ['met', []];
  };

  const journeys = (Array.isArray(arch.flows) ? arch.flows : []).filter(isObject).map(flow => {
    const id = String(flow['unique-id']);
    const transitions = (Array.isArray(flow.transitions) ? flow.transitions : []).filter(isObject)
      .map((t, i) => ({t, i, at: Number.isFinite(t['sequence-number']) ? t['sequence-number'] : i + 1}))
      .sort((a, b) => a.at - b.at || a.i - b.i);
    const steps = transitions.flatMap(({t, at}) => {
      const r = relationships.get(t['relationship-unique-id']);
      const pairs = r ? pairsOf(r) : [];
      const says = String(t.description ?? '');
      if (!pairs.length) return [{n: at, id: null, status: null, from: null, to: null, says, protocol: '', firewalls: [], result: 'to validate',
        why: ['the design has no such connection']}];
      used.add(r['unique-id']);
      const back = t.direction === 'destination-to-source';
      return pairs.map(([a, b]) => {
        const hop = hopsOf(r).find(h => h.from.id === a && h.to.id === b);
        const [result, why] = judge(r, a, b);
        return {n: at, id: r['unique-id'], status: r.status ?? null, from: back ? b : a, to: back ? a : b, says, protocol: typeof r.protocol === 'string' ? r.protocol : '',
          firewalls: (hop?.firewalls ?? []).map(label), result, why};
      });
    });
    return {id, name: String(flow.name ?? id), steps,
      failed: findings.filter(f => f.severity === 'error' && f.element === id).map(said),
      unsure: findings.filter(f => f.severity !== 'error' && f.element === id && open(f)).map(said)};
  });

  return {title: arch.title ?? 'Design', label, journeys, unexplained: unexplained(arch, used, blocks), ran, repoChecks,
    errors: findings.filter(f => f.severity === 'error'), unverified: findings.filter(f => f.unverified).length};
}

const cell = value => markdown(String(value).replace(/\s+/g, ' '));

export function flowsMarkdown({title, label, journeys, unexplained: loose, ran, repoChecks}) {
  const part = id => id === null ? '?' : label(id) ?? id;
  const tables = journeys.flatMap(journey => [`## ${cell(journey.name)}`, '',
    ...[...journey.failed.map(why => `**Failed:** ${cell(why)}`), ...journey.unsure.map(why => `**To validate:** ${cell(why)}`)].flatMap(line => [line, '']),
    ...journey.steps.length ? ['| Step | From | To | What happens | Protocol | Firewall | Result | Why |', '|---|---|---|---|---|---|---|---|',
      ...journey.steps.map(s => `| ${[s.n, part(s.from), part(s.to), s.says, s.protocol || 'none stated', s.firewalls.join(', ') || 'none',
        s.result ?? 'not checked', s.why.join('; ')].map(cell).join(' | ')} |`)] : ['It has no steps.'], '']);
  return [`# ${cell(title)}: journeys`, '',
    ...ran ? [] : ['**The checks did not run.**', ''],
    ...repoChecks ? [] : ['The repository was not checked.', ''],
    ...tables,
    '## Connections no journey explains', '',
    ...loose.length ? loose.map(c => `- ${cell(part(c.from))} → ${cell(part(c.to))} (${cell(c.protocol || 'no protocol stated')})`) : ['None.'], ''].join('\n');
}
