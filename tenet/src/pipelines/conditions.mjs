// Whether something with a condition still waits for what comes before it. Only the shapes known to wait say so.
// `always`: it runs even after a failure. `unsure`: the files do not show which.

const NONE = {condition: false, always: false, unsure: false};
const LONG = {condition: true, always: false, unsure: true};

/** The parts of `text` separated by `separator` where no bracket or quote is open. */
function split(text, separator) {
  const parts = [''];
  let depth = 0, quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (!depth && text.startsWith(separator, i)) {
      parts.push('');
      i += separator.length - 1;
      continue;
    }
    parts[parts.length - 1] += c;
  }
  return parts.map(p => p.trim());
}
const bare = text => text.replace(/\s+/g, '').toLowerCase();

const GITHUB_STATUS = /\b(success|always|cancelled|failure)\s*\(/i;
export function githubWhen(value) {
  if (value === undefined || value === null || value === true) return NONE;
  if (String(value).length > 2000) return LONG;
  const text = String(value).trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim();
  const either = split(text, '||').length > 1;
  const terms = split(text, '&&');
  const is = (term, ...names) => names.includes(bare(term));
  const condition = either || !terms.every(t => is(t, 'success()', 'always()', '!failure()', '!cancelled()'));
  // With no status function, "success() &&" is understood.
  if (!GITHUB_STATUS.test(text) || (!either && terms.some(t => is(t, 'success()', '!failure()'))))
    return {condition, always: false, unsure: false};
  const anyway = !either && terms.every(t => is(t, 'always()', '!cancelled()', 'failure()') ||
    (!GITHUB_STATUS.test(t) && !/\bneeds\s*[.[]/i.test(t)));
  return {condition, always: anyway, unsure: !anyway};
}

const AZURE_STATUS = /\b(succeeded|succeededOrFailed|failed|always|canceled)\s*\(/i;
export function azureWhen(value) {
  if (value === undefined || value === null) return NONE;
  if (String(value).length > 2000) return LONG;
  const text = String(value).trim();
  const and = /^and\s*\(([\s\S]*)\)$/i.exec(text);
  const terms = and ? split(and[1], ',') : [text];
  const is = (term, ...names) => names.includes(bare(term));
  const condition = !terms.every(t => is(t, 'succeeded()', 'always()', 'succeededorfailed()', 'not(failed())', 'not(canceled())'));
  if (terms.some(t => is(t, 'succeeded()', 'not(failed())'))) return {condition, always: false, unsure: false};
  // A condition of your own replaces "succeeded()", so without it the thing runs after a failure too.
  const anyway = terms.every(t => is(t, 'always()', 'succeededorfailed()', 'failed()', 'not(canceled())') ||
    (!AZURE_STATUS.test(t) && !/dependencies\b/i.test(t)));
  return {condition, always: anyway, unsure: !anyway};
}
