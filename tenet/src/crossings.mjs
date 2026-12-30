/** Every connection that crosses a border, its result, and what security has to validate, as Markdown. */
import {existsSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {controlIds} from './diagram.mjs';
import {outputsFor} from './pipeline.mjs';
import {isLink, writeOwn} from './write.mjs';
import {hopsOf, zonesOf} from './zones.mjs';

const ORDER = ['failed', 'to validate', 'waived', 'met'];
const ZONE_RULE = /^SEC-ZONE-/;
const cell = value => String(value).replace(/\s+/g, ' ').replace(/</g, '&lt;').replace(/\|/g, '\\|');

function names(arch) {
  const model = zonesOf(arch);
  const nodes = new Map(arch.nodes.map(n => [n['unique-id'], n.name]));
  const environments = new Map(model.environments.map(e => [e.id, e.name]));
  return {model, part: end => end.environment ? `${nodes.get(end.id)} (${environments.get(end.environment)})` : String(nodes.get(end.id)),
    node: id => String(nodes.get(id))};
}

/** One row for each crossing. `ran` false means the checks did not run, so nothing is known to be met. */
export function crossingRows(arch, findings, ran = true) {
  const {part, node} = names(arch);
  const everywhere = controlIds(arch).some(id => ZONE_RULE.test(id));
  return (arch.relationships ?? []).flatMap(relationship => hopsOf(relationship).filter(hop => hop.borders.length).map(hop => {
    const id = relationship['unique-id'];
    const here = findings.filter(f => f.element === id);
    const errors = here.filter(f => f.severity === 'error');
    const unverified = here.filter(f => f.unverified);
    const waived = here.filter(f => f.message.includes('(waived by '));
    const ruled = everywhere || controlIds(relationship).some(c => ZONE_RULE.test(c));
    const [result, why] = errors.length ? ['failed', errors]
      : !ran ? ['to validate', [{message: 'the checks did not run'}]]
        : unverified.length ? ['to validate', unverified]
          : !ruled ? ['to validate', [{message: 'no zone rule checks it'}]]
            : waived.length ? ['waived', waived] : ['met', []];
    return {id, from: part(hop.from), to: part(hop.to), protocol: typeof relationship.protocol === 'string' ? relationship.protocol : '',
      firewalls: hop.firewalls.map(node), result,
      reasons: why.map(f => [f.control, f.message].filter(Boolean).join(' '))};
  })).sort((a, b) => ORDER.indexOf(a.result) - ORDER.indexOf(b.result));
}

export function crossingsMarkdown(arch, findings, ran = true) {
  const {model, node} = names(arch);
  const rows = crossingRows(arch, findings, ran);
  const table = rows.map(r => `| ${[r.from, r.to, r.protocol || 'none stated', r.firewalls.join(', ') || 'none',
    r.result, 'to validate', r.reasons.join('; ')].map(cell).join(' | ')} |`);
  const walls = model.firewalls.flatMap(({id}) => {
    const through = rows.filter(r => r.firewalls.includes(node(id)))
      .map(r => `- ${cell(r.from)} → ${cell(r.to)} (${cell(r.protocol || 'no protocol stated')})`);
    return [`### ${cell(node(id))}`, '', ...through.length ? through : ['- Nothing is designed to cross it.'], ''];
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
const markerFor = file => `<!--tenet-crossings ${stemOf(file).replaceAll('-->', '')}-->`;
const ours = (file, path) => isLink(path) || !existsSync(path) || readFileSync(path, 'utf8').startsWith(markerFor(file));

/** Write the list beside the design, or nothing for a design without zones. */
export function writeCrossings(file, arch, findings, ran = true) {
  if (!zonesOf(arch)) return null;
  const path = outputsFor(file).crossings;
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
