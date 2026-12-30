/** The check of real firewall rules as Markdown. It holds real rules, so it is not for a public repository. */
import {existsSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {against} from './changes.mjs';
import {outputsFor} from './pipeline.mjs';
import {markdown} from './text.mjs';
import {isLink, writeOwn} from './write.mjs';

const cell = value => markdown(String(value).replace(/\s+/g, ' '));
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.map(cell).join(' | ')} |`)];
const said = value => value === null ? 'needed' : value === 'any' ? 'any (internet)' : [value].flat().join(', ');
/** How a team finds a rule again. */
export const ruleName = rule => rule.name || rule.where;

/** A result with what the files cannot settle about it, where there is something. */
function told(result, doubt) {
  if (!doubt) return result;
  const why = [doubt.denies.length && `${doubt.denies.join(', ')} may deny some ${doubt.part ? '' : 'or all '}of it`,
    doubt.name && 'an approved rule may need it, a host name being one of its addresses'];
  return `${result}; ${why.filter(Boolean).join('; ')}`;
}

export function checkMarkdown(list) {
  const {check} = list;
  const walls = new Map(list.rows.map(r => [r.firewall, r.labels.firewall]));
  return [`# ${cell(list.title)}: firewall check`, '',
    list.draft ? '**Compared with the draft design: it names no approval.**' : `Compared with the approved design: ${cell(against(list.approval))}.`, '',
    'Read from:', '', ...check.files.map(f => `- ${cell(f.name)}: ${f.count} rules` +
      `${f.disabled ? `, ${f.disabled} disabled and left out` : ''}${f.unread.length ? `. Columns not read: ${cell(f.unread.join(', '))}` : ''}`), '',
    'What these files hold is all this check knows. Object groups, NAT and routing are not worked out, and rule order only where the files give it.', '',
    '## Listed rules', '',
    ...check.rows.length ? table(['Rule', 'From', 'To', 'Port', 'Result', 'Real rules', 'Not fully covered'], check.rows.map(r =>
      [r.key, said(r.source), said(r.destination), said(r.port), told(r.status === 'to close' || r.status === 'not approved' ? `${r.result} (${r.status})` : r.result, r.doubt),
        r.by.join(', '), r.open.join('; ')])) : ['None.'], '',
    '## Open beyond the list', '',
    ...check.beyond.length ? table(['Firewall', 'Real rule', 'Source', 'Destination', 'Protocol', 'Port', 'Result'], check.beyond.map(b =>
      [walls.get(b.rule.firewall) ?? b.rule.firewall, ruleName(b.rule), b.rule.source, b.rule.destination, b.rule.protocol, b.rule.port,
        b.waived ?? told(b.result, b.doubt)])) : [check.blind.length || check.elsewhere.length ? 'Nothing was found among the rules that could be recognised.'
      : 'Nothing was found in the rules given.'], '',
    ...[...check.rows, ...check.beyond].some(line => line.doubt && !line.waived)
      ? ['A result that goes on to say "may" rests on something these files cannot settle. It counts all the same: check it before acting on it.', ''] : [],
    ...check.blind.length ? [`These parts have no IP address in the address files, so a rule for one of them cannot be recognised: ${cell(check.blind.join(', '))}. ` +
      'Add their IP addresses to the address file to have them checked.', ''] : [],
    ...check.elsewhere.length ? ['## Open from or to any address, for hosts the design does not name', '',
      'An `any` side takes in the design\'s own addresses. Nothing says these rules are this design\'s, so they do not fail the job.', '',
      ...table(['Firewall', 'Real rule', 'Source', 'Destination', 'Protocol', 'Port'], check.elsewhere.map(r =>
        [walls.get(r.firewall) ?? r.firewall, ruleName(r), r.source, r.destination, r.protocol, r.port])), ''] : [],
    ...check.unchecked.length ? [`No rules were given for: ${cell(check.unchecked.map(id => walls.get(id)).join(', '))}. Nothing is known of them.`, ''] : [],
    `Allow rules not recognised as this design's: ${check.others}${check.elsewhere.length ? `, ${check.elsewhere.length} of them listed above` : ''}.`, ''].join('\n');
}

const markerFor = file => `<!--tenet-firewall-check ${basename(outputsFor(file).svg, '.svg').replace(/[<>]/g, '')}-->`;
const ours = file => {
  const path = outputsFor(file).firewallCheck;
  return isLink(path) || !existsSync(path) || readFileSync(path, 'utf8').startsWith(markerFor(file));
};

export function writeCheck(file, list) {
  const path = outputsFor(file).firewallCheck;
  if (!ours(file)) throw new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
  writeOwn(path, `${markerFor(file)}\n${checkMarkdown(list)}`);
  return path;
}

/** A check from an earlier run must not be read as this one's. */
export function staleCheck(file, message) {
  const path = outputsFor(file).firewallCheck;
  if ((isLink(path) || existsSync(path)) && ours(file))
    writeOwn(path, `${markerFor(file)}\n# Out of date\n\nThe rules could not be checked: ${cell(message)}\n`);
}
