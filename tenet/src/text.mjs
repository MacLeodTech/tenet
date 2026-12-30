/** Text from a design or a repository on its way out: it must stay text wherever it is written. */

/** A joiner between two letters outside ASCII is how some scripts and emoji are spelled. */
const joins = (c, i, s) => (c === '\u200C' || c === '\u200D') && /^[^\x00-\x7f]{2}$/.test(`${s[i - 1] ?? ''}${s[i + 1] ?? ''}`);
const named = c => `[U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`;

/**
 * One line that cannot move the cursor. A character that cannot be seen, such as one that reorders what follows,
 * is named, so a reader is not shown something other than what was written.
 */
export const printable = v => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
  .replace(/\p{Cf}/gu, (c, i, s) => joins(c, i, s) ? c : named(c));

/** A line for a terminal, which may be a build server's log: there "::" at the start and "##[" are commands. */
export const terminal = v => printable(v).replace(/^(\s*)::/, '$1: :').replaceAll('##[', '## [');

/** A message of several lines for a terminal. */
export const lines = v => String(v ?? '').split(/\r\n|\r|\n/).map(terminal).join('\n');

/**
 * Text for Markdown: no link, image, HTML, entity or styling of its own. An underscore inside a word is not
 * emphasis, and file names are full of them.
 */
export const markdown = v => printable(v).replace(/[\\`*_[\]<>|~&]/g, '\\$&').replace(/(?<=\w)\\_(?=\w)/g, '_');
