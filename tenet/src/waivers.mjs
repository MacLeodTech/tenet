const FIELDS = ['control', 'element', 'scope', 'reason', 'approved-by', 'expires', 'only', 'rule'];
/** The one control whose findings are about a single firewall rule, which its waiver names. */
export const RULE_EXTRA = 'SEC-FW-02';

export const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) &&
  new Date(v).toISOString().startsWith(v);
const finding = (severity, element, control, message) =>
  ({severity, source: 'standards', element, control, message, file: null, line: null});

/** Why a waiver cannot be used, or null. */
export function problem(waiver) {
  if (waiver === null || typeof waiver !== 'object' || Array.isArray(waiver)) return 'a waiver is a map';
  const extra = Object.keys(waiver).find(key => !FIELDS.includes(key));
  if (extra) return `a waiver has no key called '${extra}'`;
  // A forgotten "element" must not quietly become a waiver of something else, so the design is named too.
  const design = Object.hasOwn(waiver, 'scope');
  if (design && Object.hasOwn(waiver, 'element')) return 'a waiver has "element" or "scope", not both';
  if (design && waiver.scope !== 'design') return '"scope" can only be design; name one part with "element"';
  const needed = ['control', design ? 'scope' : 'element', 'reason', 'approved-by', 'expires'];
  const missing = needed.find(key => typeof waiver[key] !== 'string' || !waiver[key].trim());
  if (missing) return `a waiver needs "${missing}"`;
  // Without the rule's name one waiver would cover every extra rule of a firewall.
  if (waiver.control === RULE_EXTRA && (typeof waiver.rule !== 'string' || !waiver.rule.trim())) return 'a waiver needs "rule"';
  if (waiver.control !== RULE_EXTRA && Object.hasOwn(waiver, 'rule')) return `"rule" is only for ${RULE_EXTRA}`;
  if (Object.hasOwn(waiver, 'only') && waiver.only !== 'not-verified') return '"only" can only be not-verified';
  return isDate(waiver.expires) ? null : `"expires" must be a date written YYYY-MM-DD, not '${waiver.expires}'`;
}

/** The part a waiver covers; null is the design as a whole, as in a finding. */
const covered = waiver => waiver.scope === 'design' ? null : waiver.element;

/**
 * A waiver turns the errors of one control on one part, or on the design as a whole, into warnings,
 * up to and including its expiry date. It covers what that control could not verify too;
 * with "only: not-verified" it covers nothing else.
 * Every waiver shows in the result, used or not.
 */
export function applyWaivers(findings, waivers, today) {
  const rejected = [];
  const usable = [];
  for (const waiver of waivers) {
    const why = problem(waiver);
    if (why) rejected.push(finding('error', waiver?.element ?? null, waiver?.control ?? null, `waiver ignored: ${why}`));
    else usable.push(waiver);
  }
  const used = new Set();
  const result = findings.map(f => {
    const matching = usable.filter(w => (f.unverified || (f.severity === 'error' && w.only !== 'not-verified')) && covered(w) === f.element && w.control === f.control && (f.rule === undefined || w.rule === f.rule));
    if (!matching.length) return f;
    matching.forEach(w => used.add(w));
    const current = matching.find(w => w.expires >= today);
    if (!current) return {...f, message: `${f.message} (waiver expired on ${matching[0].expires})`};
    const {unverified, ...rest} = f;
    return {...rest, severity: 'warning',
      message: `${f.message} (waived by ${current['approved-by']} until ${current.expires}: ${current.reason})`};
  });
  const unused = usable.filter(w => !used.has(w)).map(w => finding(w.expires >= today ? 'info' : 'warning', covered(w), w.control,
    `waiver by ${w['approved-by']} until ${w.expires} ${w.expires >= today ? 'covers no error' : 'has expired'}`));
  return [...result, ...rejected, ...unused];
}
