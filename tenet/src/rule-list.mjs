/** The firewall rules to request: those of the approved design, and what has changed since. */
import {readAddresses} from './addresses.mjs';
import {approvedAddresses, readBoth} from './approved.mjs';
import {names} from './crossings.mjs';
import {RULE_WIDTH} from './library.mjs';
import {today} from './pipeline.mjs';
import {breaches, compareRules, limitsOf, ruleRows} from './rules.mjs';
import {applyWaivers} from './waivers.mjs';

/** The values a rule still needs. */
export const missing = ({source, destination, port}) => [source, destination, port].filter(value => value === null).length;

export async function ruleList(file, {library = [], locked = false, updateStandards, updateApproval} = {}) {
  const {approval, approved, asBuilt} = await readBoth(file, {library, locked, updateStandards, updateApproval});
  const current = ruleRows(asBuilt.arch, readAddresses(file, asBuilt.arch));
  const base = approval && ruleRows(approved.arch, approvedAddresses(approval, approved.arch));
  const rows = base ? compareRules(base.rows, current.rows) : current.rows.map(rule => ({...rule, status: 'draft'}));

  // Limits and waivers are the board's: a team's own change to either waits for approval like any other.
  const side = approval ? approved : asBuilt;
  const limits = limitsOf(side.library);
  const key = f => JSON.stringify([f.element, f.message]);
  const found = new Map();
  // A rule being removed asks for nothing, however wide it is.
  const perRow = rows.map(rule => [rule, rule.now].map(values => values && rule.status !== 'to close' ? breaches(values, limits) : []));
  for (const f of perRow.flat(2)) found.set(key(f), f);
  const judged = applyWaivers([...found.values()], side.waivers.filter(w => w?.control === RULE_WIDTH), today());
  const after = new Map([...found.keys()].map((k, i) => [k, judged[i]]));

  const [was, is] = [names(side.arch), names(asBuilt.arch)];
  const listed = rows.map((rule, i) => {
    const {label} = rule.status === 'not approved' ? is : was;
    const [own, now] = perRow[i].map(list => list.map(f => after.get(key(f))));
    return {...rule, blocked: own.some(f => f.severity === 'error'), problems: [...new Set([...[...own, ...now].map(f => f.message), ...rule.says ?? [], ...rule.now?.says ?? []])],
      labels: {firewall: label(rule.firewall), from: label(rule.from), to: label(rule.to)}};
  });
  const approvedWaivers = new Set((approved?.waivers ?? []).map(w => JSON.stringify(w)));
  const unused = approval ? asBuilt.waivers.filter(w => w?.control === RULE_WIDTH && !approvedWaivers.has(JSON.stringify(w))).map(w =>
    ({severity: 'info', source: 'rules', element: w.element ?? null, control: RULE_WIDTH,
      message: `waiver of ${RULE_WIDTH} on '${w.element}' is not in the approved design, so it is not used`, file: null, line: null})) : [];
  const warnings = approval?.warning ? [{severity: 'warning', source: 'rules', element: null, control: null, message: approval.warning, file: null, line: null}] : [];
  return {title: String(side.arch.title ?? 'Design'), draft: !approval, approval, rows: listed, bare: current.bare,
    findings: [...judged, ...unused, ...warnings], needed: listed.filter(r => r.status !== 'to close').reduce((n, r) => n + missing(r), 0)};
}
