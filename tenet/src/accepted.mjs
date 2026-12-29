import {readFileSync, realpathSync} from 'node:fs';
import {relative, resolve, sep} from 'node:path';
import {LineCounter, parseDocument} from 'yaml';
import {isDate} from './waivers.mjs';

const ACCEPTED = ['file', 'control', 'quote', 'reason', 'approved-by', 'expires'];

/** Why an accepted entry cannot be used, or null. */
export function unusable(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return 'an accepted entry is a map';
  const extra = Object.keys(entry).find(key => !ACCEPTED.includes(key));
  if (extra) return `an accepted entry has no key called '${extra}'`;
  const missing = ACCEPTED.find(key => typeof entry[key] !== 'string' || !entry[key].trim());
  if (missing) return `an accepted entry needs "${missing}"`;
  return isDate(entry.expires) ? null : `"expires" must be a date written YYYY-MM-DD, not '${entry.expires}'`;
}

/** What `check` says about a list it does not apply itself, so a bad entry is seen before a scan. */
export const acceptedProblems = list => list.flatMap((entry, i) => {
  const why = unusable(entry);
  return why ? [{severity: 'warning', source: 'scan', element: null, control: null,
    message: `acceptance ignored (entry ${i + 1}): ${why}`, file: null, line: null}] : [];
});

// Where the checker (Python's splitlines) starts a new line. Counting any other way would compare the wrong line.
const LINE_BREAKS = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

/**
 * For each entry of the design's list, the numbers of the design's lines that hold its quote and nothing else:
 * `quote: <value>` on a line of its own, or the line of a block value.
 */
function quoteLines(text, entries) {
  const lineCounter = new LineCounter();
  const items = parseDocument(text, {lineCounter}).get('accepted')?.items ?? [];
  const lines = text.split(LINE_BREAKS);
  const ranges = items.map(item => item?.get?.('quote', true)?.range?.slice(0, 2) ?? [0, 0]);
  const quoted = items.map((item, i) => {
    const range = item?.get?.('quote', true)?.range;
    if (!range || !entries[i]) return [];
    const alone = [entries[i].quote.trim(), `quote: ${text.slice(range[0], range[1])}`];
    const found = [];
    // lineCounter counts newlines only, so the range is turned into the checker's numbering here.
    const before = text.slice(0, range[0]).split(LINE_BREAKS).length;
    const last = text.slice(0, range[1] - 1).split(LINE_BREAKS).length;
    for (let n = before; n <= last; n++)
      if (alone.includes(lines[n - 1]?.trim().replace(/^-\s+/, '').replace(/,$/, ''))) found.push(n);
    return found;
  });
  return {quoted, ranges};
}

/** The lines of a file of the repository; empty for one that is not in it. */
function linesIn(root, file) {
  try {
    const at = realpathSync(resolve(root, file));
    return at.startsWith(root + sep) ? readFileSync(at, 'utf8').split(LINE_BREAKS) : [];
  } catch {
    return [];
  }
}

/**
 * Turns into a note each check finding on a line the design accepts: the same file, control and whole line, not
 * expired. One entry accepts one line, so a second identical line is still an error. An entry's quote in the design
 * file is that same line, so it is accepted with it, but only when the entry accepted a line elsewhere.
 */
export function applyAccepted(findings, accepted, today, {repo, design, text}) {
  const entries = accepted.map(entry => unusable(entry) ? null : entry);
  if (!entries.some(Boolean)) return findings;
  const root = realpathSync(repo);
  const own = relative(root, realpathSync(design)).split(sep).join('/');
  const {quoted, ranges} = quoteLines(text, entries);
  let designLines;
  const read = new Map();
  const lineOf = f => (read.get(f.file) ?? read.set(f.file, linesIn(root, f.file)).get(f.file))[f.line - 1]?.trim();
  const eligible = f => f.source === 'enforce' && f.severity === 'error' && f.file && f.line;
  const claimed = new Map(); // "file:line:control" -> entry, as one line may be reported for several parts
  const used = new Set();
  const covers = (e, f) => e && e.file === f.file && e.control === f.control && e.quote.trim() === lineOf(f);
  const note = (f, e) => ({...f, severity: 'info',
    message: `${f.message} (accepted by ${e['approved-by']} until ${e.expires}: ${e.reason})`});

  const first = findings.map(f => {
    if (!eligible(f) || f.file === own) return f;
    const place = JSON.stringify([f.file, f.line, f.control]);
    let at = claimed.get(place) ?? entries.findIndex((e, i) => !used.has(i) && covers(e, f) && e.expires >= today);
    if (at < 0) {
      const old = entries.find(e => covers(e, f) && e.expires < today);
      return old ? {...f, message: `${f.message} (acceptance expired on ${old.expires})`} : f;
    }
    used.add(at);
    claimed.set(place, at);
    return note(f, entries[at]);
  });
  return first.map(f => {
    if (!eligible(f) || f.file !== own) return f;
    const same = [...used].filter(i => entries[i].control === f.control);
    const at = same.find(i => entries.some((e, j) => quoted[j]?.includes(f.line) && e?.control === f.control
      && e.quote.trim() === entries[i].quote.trim()));
    if (at !== undefined) return note(f, entries[at]);
    designLines ??= text.split(LINE_BREAKS);
    return same.some(i => ranges[i] && designLines[f.line - 1]?.includes(text.slice(...ranges[i])))
      ? {...f, message: `${f.message} (to accept a quote here, give \`quote:\` a line of its own)`} : f;
  });
}
