/** Every connection that crosses a border, its result, and what security has to validate, as Markdown. */
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {basename} from 'node:path';
import {controlIds} from './diagram.mjs';
import {outputsFor} from './pipeline.mjs';
import {isLink, writeOwn} from './write.mjs';
import {hopsOf, zonesOf} from './zones.mjs';
import {markdown} from './text.mjs';

const ORDER = ['failed', 'to validate', 'waived', 'met'];
/** The four border rules. A crossing is met only when all of them were asked of it. */
const RULES = ['SEC-ZONE-01', 'SEC-ZONE-02', 'SEC-ZONE-03', 'SEC-ZONE-04'];
const cell = value => markdown(String(value).replace(/\s+/g, ' '));

export function names(arch) {
  const model = zonesOf(arch);
  const environments = new Map(model.environments.map(e => [e.id, e.name]));
  const where = new Map([...arch.nodes.map(n => [n['unique-id'], model.places[n['unique-id']]?.environment]),
    ...model.firewalls.map(f => [f.id, f.environment])]);
  const label = n => where.get(n['unique-id']) ? `${n.name} (${environments.get(where.get(n['unique-id']))})` : String(n.name);
  const seen = new Map();
  for (const n of arch.nodes) seen.set(label(n), (seen.get(label(n)) ?? 0) + 1);
  // Two parts that read the same are told apart by their ids.
  const labels = new Map(arch.nodes.map(n => [n['unique-id'], seen.get(label(n)) > 1 ? `${label(n)} [${n['unique-id']}]` : label(n)]));
  return {model, label: id => labels.get(id)};
}

/**
 * The findings about one hop of a connection. An actor's connection to several parts has one id, so a finding
 * that names another of its hops is not about this one.
 */
export function findingsOf(relationship, hop, findings) {
  const path = ({from, to}) => `[${from.id} -> ${to.id}]`;
  const others = hopsOf(relationship).map(path).filter(other => other !== path(hop));
  return findings.filter(f => f.element === relationship['unique-id'] && !others.some(other => f.message.includes(other)));
}

/** One row for each crossing. `ran` false means the checks did not run, so nothing is known to be met. */
export function crossingRows(arch, findings, ran = true) {
  const {label} = names(arch);
  const everywhere = controlIds(arch);
  return (arch.relationships ?? []).flatMap(relationship => hopsOf(relationship).filter(hop => hop.borders.length).map(hop => {
    const id = relationship['unique-id'];
    const here = findingsOf(relationship, hop, findings);
    const errors = here.filter(f => f.severity === 'error');
    const unverified = here.filter(f => f.unverified);
    const waived = here.filter(f => f.message.includes('(waived by '));
    const asked = new Set([...everywhere, ...controlIds(relationship)]);
    const missing = RULES.filter(rule => !asked.has(rule));
    const [result, why] = errors.length ? ['failed', errors]
      : !ran ? ['to validate', [{message: 'the checks did not run'}]]
        : unverified.length ? ['to validate', unverified]
          : missing.length === RULES.length ? ['to validate', [{message: 'no zone rule checks it'}]]
            : missing.length ? ['to validate', [{message: `${missing.join(', ')} not asked for`}]]
              : waived.length ? ['waived', waived] : ['met', []];
    return {id, ends: [hop.from.id, hop.to.id], from: label(hop.from.id), to: label(hop.to.id), protocol: typeof relationship.protocol === 'string' ? relationship.protocol : '',
      walls: hop.firewalls, firewalls: hop.firewalls.map(label), result,
      reasons: why.map(f => [f.control, f.message].filter(Boolean).join(' '))};
  })).sort((a, b) => ORDER.indexOf(a.result) - ORDER.indexOf(b.result));
}

export function crossingsMarkdown(arch, findings, ran = true) {
  const {model, label} = names(arch);
  const rows = crossingRows(arch, findings, ran);
  const table = rows.map(r => `| ${[r.from, r.to, r.protocol || 'none stated', r.firewalls.join(', ') || 'none',
    r.result, 'to validate', r.reasons.join('; ')].map(cell).join(' | ')} |`);
  const walls = model.firewalls.flatMap(({id}) => {
    const through = rows.filter(r => r.walls.includes(id))
      .map(r => `- ${cell(r.from)} → ${cell(r.to)} (${cell(r.protocol || 'no protocol stated')})`);
    return [`### ${cell(label(id))}`, '', ...through.length ? through : ['- Nothing is designed to cross it.'], ''];
  });
  const groups = new Map();
  for (const f of findings.filter(f => f.unverified))
    groups.set(f.control ?? 'Other', [...groups.get(f.control ?? 'Other') ?? [], f]);
  const open = [...groups].sort(([a], [b]) => a.localeCompare(b)).flatMap(([control, list]) =>
    [`### ${cell(control)}`, '', ...list.map(f => `- ${f.element ? `${cell(f.element)}: ` : ''}${cell(f.message)}`), '']);
  return [`# ${cell(arch.title ?? 'Design')}: border crossings`, '',
    ...ran ? [] : ['**The checks did not run.**', ''],
    '"Design rules" is what the design satisfies. No firewall\'s real rules are read, so each is to validate.', '',
    '## Border crossings', '',
    '| From | To | Protocol | Firewall | Design rules | Real firewall | Why |', '|---|---|---|---|---|---|---|', ...table, '',
    '## Firewall rules to validate', '', ...walls.length ? walls : ['No firewall is in the design.', ''],
    '## To validate, by control', '', ...open.length ? open : ['Nothing was left unverified by the checks that ran.', '']].join('\n');
}

const stemOf = file => basename(outputsFor(file).svg, '.svg');
const markerFor = file => `<!--tenet-crossings ${stemOf(file).replace(/[<>]/g, '')}-->`;
const ours = (file, path) => isLink(path) || !existsSync(path) || readFileSync(path, 'utf8').startsWith(markerFor(file));

/** Write the list beside the design. A design without zones has none, so an earlier one of ours goes. */
export function writeCrossings(file, arch, findings, ran = true) {
  const path = outputsFor(file).crossings;
  if (!zonesOf(arch)) {
    if (existsSync(path) && !isLink(path) && ours(file, path)) rmSync(path);
    return null;
  }
  if (!ours(file, path)) throw new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
  writeOwn(path, `${markerFor(file)}\n${crossingsMarkdown(arch, findings, ran)}`);
  return path;
}

/** A list from an earlier run must not be read as this one's. */
export function staleCrossings(file, message) {
  const path = outputsFor(file).crossings;
  if (existsSync(path) && !isLink(path) && ours(file, path))
    writeOwn(path, `${markerFor(file)}\n# Out of date\n\nThe design could not be checked: ${cell(message)}\n`);
}
