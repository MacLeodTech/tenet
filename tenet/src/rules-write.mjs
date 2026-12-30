/** The rule list as Markdown for people, and as CSV for a network team's spreadsheet or ticket. */
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {basename} from 'node:path';
import {against} from './changes.mjs';
import {outputsFor} from './pipeline.mjs';
import {missing} from './rule-list.mjs';
import {markdown, printable} from './text.mjs';
import {isLink, writeOwn} from './write.mjs';

const HEADER = 'rule,firewall,from,from address,to,to address,protocol,port,status';
const cell = value => markdown(String(value).replace(/\s+/g, ' '));

/** The rules a team can ask for: approved, with nothing missing, and no wider than allowed. */
export const requestable = list => list.rows.filter(r => (r.status === 'approved' || r.status === 'changed') && !missing(r) && !r.blocked);

const said = (value, needed) => value === null ? needed : value === 'any' ? 'any (internet)' : [value].flat().join(', ');

/** The columns of one rule, in the order of HEADER. A changed value shows what it is now too. */
function columns(rule, history = false) {
  const value = (key, needed) => {
    const was = said(rule[key], needed);
    const is = history && rule.now ? said(rule.now[key], needed) : was;
    return was === is ? was : `${was} (now ${is})`;
  };
  return [rule.key, rule.labels.firewall, rule.labels.from, value('source', 'address needed'), rule.labels.to,
    value('destination', 'address needed'), rule.protocol || 'none stated', value('port', 'port needed'), rule.status];
}

function table(rows) {
  if (!rows.length) return ['None.'];
  return ['| Rule | From | From address | To | To address | Protocol | Port | Status | Problems |', '|---|---|---|---|---|---|---|---|---|',
    ...rows.map(rule => {
      const [key, , ...rest] = columns(rule, true);
      return `| ${[key, ...rest, rule.problems.join('; ')].map(cell).join(' | ')} |`;
    })];
}

export function rulesMarkdown(list) {
  const known = list.rows.filter(r => r.status !== 'not approved');
  const walls = [...new Map(known.map(r => [r.firewall, r.labels.firewall]))];
  const about = list.draft
    ? ['**Draft: not approved.** The design names no approval, so nothing here is ready to request.']
    : [`From the approved design: ${cell(against(list.approval))}.`,
      ...list.approval.warning ? ['', `**${cell(list.approval.warning)}.**`] : []];
  return [`# ${cell(list.title)}: firewall rules`, '', ...about, '',
    'This is what the design needs. No firewall was read, so none of it is known to be in place.', '',
    ...walls.length ? walls.flatMap(([id, name]) => [`### ${cell(name)}`, '', ...table(known.filter(r => r.firewall === id)), ''])
      : ['No rule is needed by the approved design.', ''],
    ...list.draft ? [] : ['## Waiting for approval', '', ...table(list.rows.filter(r => r.status === 'not approved')), ''],
    `Designed connections that cross a border with no firewall: ${list.bare}. No rule is made for them; the crossing list names them.`, ''].join('\n');
}

/** A cell a spreadsheet would run as a formula starts with a quote mark, which makes it text. */
const field = value => {
  const text = printable(value);
  return `"${(/^\s*[=+\-@]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};
export const rulesCsv = list => [HEADER, ...requestable(list).map(rule => columns(rule).map(field).join(',')), ''].join('\n');

const markerFor = file => `<!--tenet-firewall ${basename(outputsFor(file).svg, '.svg').replace(/[<>]/g, '')}-->`;
const startsWith = (path, start) => isLink(path) || !existsSync(path) || readFileSync(path, 'utf8').startsWith(start);
/** Ours when it has our header, also after a spreadsheet saved it with a byte order mark or Windows line endings. */
const ourCsvAt = path => isLink(path) || !existsSync(path)
  || readFileSync(path, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] === HEADER;

export function writeRules(file, list) {
  const {firewallMd: md, firewallCsv: csv} = outputsFor(file);
  const ourCsv = ourCsvAt(csv);
  for (const [path, ours] of [[md, startsWith(md, markerFor(file))], [csv, ourCsv || list.draft]])
    if (!ours) throw new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
  writeOwn(md, `${markerFor(file)}\n${rulesMarkdown(list)}`);
  if (!list.draft) writeOwn(csv, rulesCsv(list));
  // A list of rules to request from an earlier approval must not sit beside a draft.
  else if (ourCsv) rmSync(csv, {force: true});   // a link itself goes, never what it points to
  return list.draft ? [md] : [md, csv];
}

/** A list from an earlier run must not be read, or sent, as this one's. */
export function staleRules(file, message) {
  const {firewallMd: md, firewallCsv: csv} = outputsFor(file);
  // A link is replaced or removed, never followed.
  if ((isLink(md) || existsSync(md)) && startsWith(md, markerFor(file)))
    writeOwn(md, `${markerFor(file)}\n# Out of date\n\nThe rules could not be listed: ${cell(message)}\n`);
  if (ourCsvAt(csv)) rmSync(csv, {force: true});
}
