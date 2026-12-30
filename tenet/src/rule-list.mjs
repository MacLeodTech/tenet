/** The firewall rules to request: those of the approved design, and what has changed since. */
import {prefixOf, readAddresses} from './addresses.mjs';
import {approvedAddresses, readBoth} from './approved.mjs';
import {checkRules} from './deployed-compare.mjs';
import {ruleName} from './deployed-report.mjs';
import {readDeployed} from './deployed.mjs';
import {names} from './crossings.mjs';
import {RULE_EXTRA, RULE_WIDTH} from './library.mjs';
import {today} from './pipeline.mjs';
import {breaches, compareRules, limitsOf, ruleRows} from './rules.mjs';
import {applyWaivers} from './waivers.mjs';
import {zonesOf} from './zones.mjs';

/** The values a rule still needs. */
export const missing = ({source, destination, port}) => [source, destination, port].filter(value => value === null).length;

export async function ruleList(file, {library = [], locked = false, updateStandards, updateApproval, against = []} = {}) {
  const {approval, approved, asBuilt} = await readBoth(file, {library, locked, updateStandards, updateApproval});
  const mine = readAddresses(file, asBuilt.arch);
  const current = ruleRows(asBuilt.arch, mine);
  const agreed = approval && approvedAddresses(approval, approved.arch);
  const base = approval && ruleRows(approved.arch, agreed);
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
  const check = against.length ? checkAgainst(against, {side, asBuilt, listed, addresses: [agreed, mine]}) : null;
  return {title: String(side.arch.title ?? 'Design'), draft: !approval, approval, rows: listed, bare: current.bare, check,
    findings: [...judged, ...unused, ...warnings, ...check?.findings ?? []], needed: listed.filter(r => r.status !== 'to close').reduce((n, r) => n + missing(r), 0)};
}

/** The real rules of the exports beside the listed ones, with SEC-FW-02 for what is open beyond them. */
function checkAgainst(paths, {side, asBuilt, listed, addresses}) {
  const walls = new Set([side, asBuilt].flatMap(s => zonesOf(s.arch)?.firewalls.map(f => f.id) ?? []));
  const own = addresses.flatMap(map => [...map?.values() ?? []].flatMap(e => [...e.address, ...e.sendsFrom ?? []]));
  // A single word is a group or a tag unless the design itself uses it as a host name.
  const {rules, files} = readDeployed(paths, walls, own.filter(a => !prefixOf(a) && !a.includes('.')));
  const check = checkRules({rows: listed, rules, own});
  const blind = unrecognised(asBuilt.arch, addresses);
  const open = check.beyond.filter(b => b.result !== 'cannot tell').map(b => ({beyond: b, finding: {severity: 'error', source: 'rules',
    element: b.rule.firewall, control: RULE_EXTRA, rule: b.rule.name, message: `'${ruleName(b.rule)}' is ${b.result}`, file: null, line: null}}));
  // A name two different rules share would let one waiver cover a rule nobody has seen.
  const byName = new Map();
  for (const {beyond: {rule}, finding} of open) {
    if (!rule.name) continue;
    const key = JSON.stringify([rule.firewall, rule.name]);
    const group = byName.get(key) ?? {rule, different: new Set(), findings: []};
    group.different.add(JSON.stringify(rule.text));
    group.findings.push(finding);
    byName.set(key, group);
  }
  const waivers = side.waivers.filter(w => w?.control === RULE_EXTRA);
  const shared = [...byName.values()].filter(g => g.different.size > 1
    && waivers.some(w => w.element === g.rule.firewall && w.rule === g.rule.name));
  for (const finding of shared.flatMap(g => g.findings)) finding.rule = '';
  const judged = applyWaivers(open.map(o => o.finding), waivers, today());
  open.forEach(({beyond}, i) => {
    if (judged[i].severity !== 'error') beyond.waived = `${beyond.result}${judged[i].message.slice(open[i].finding.message.length)}`;
  });
  // The report shows each; the findings are for waivers that were ignored, unused or expired.
  const approved = new Set(side.waivers.map(w => JSON.stringify(w)));
  const notes = [
    ...shared.map(g => ({severity: 'warning', source: 'rules', element: g.rule.firewall, control: RULE_EXTRA, file: null, line: null,
      message: `waiver not used: ${g.different.size} different rules on '${g.rule.firewall}' are named '${g.rule.name}'`})),
    ...asBuilt.waivers.filter(w => w?.control === RULE_EXTRA && !approved.has(JSON.stringify(w))).map(w => ({severity: 'info', source: 'rules',
      element: w.element ?? null, control: RULE_EXTRA, file: null, line: null,
      message: `waiver of ${RULE_EXTRA} on '${w.element}' is not in the approved design, so it is not used`}))];
  // Plain values only: this is also printed as JSON.
  const plain = ({firewall, name, where, text}) => ({firewall, name, where, ...text});
  return {files, elsewhere: check.elsewhere.map(plain), others: check.others, anySided: check.anySided, unchecked: check.unchecked, blind,
    rows: check.rows.map(r => ({...r, by: r.by.map(ruleName)})),
    beyond: check.beyond.map(({rule, ...rest}) => ({...rest, rule: plain(rule)})),
    findings: [...judged.filter((f, i) => i >= open.length || f.severity !== 'error'), ...notes]};
}

/** The parts a real rule cannot be known by: they are somewhere, and no IP address says where. */
function unrecognised(arch, addresses) {
  const label = names(arch).label;
  const known = id => addresses.some(map => {
    const entry = map?.get(id);
    return [...entry?.address ?? [], ...entry?.sendsFrom ?? []].some(a => prefixOf(a));
  });
  return Object.entries(zonesOf(arch)?.places ?? {})
    .filter(([id, place]) => place.zone !== 'internet' && !zonesOf(arch).firewalls.some(f => f.id === id) && !known(id))
    .map(([id]) => label(id));
}
