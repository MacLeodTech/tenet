const NAME = '(?:password|passwd|passphrase|pwd|_pass\\b|token|secret|api[_-]?key|private[_-]?key|access[_-]?key|account[_-]?key|authorization)';
/** A value: a whole quoted string (perhaps prefixed or escaped), a scheme and its credential, or one word. */
const VALUE = '(?:\\\\"(?:[^\\\\]|\\\\(?!"))*(?:\\\\")?|[a-z]{0,2}"(?:\\\\.|[^"\\\\])*"?|\'(?:\\\\.|[^\'\\\\])*\'?|`[^`]*`?|(?:Bearer|Basic|Token|ApiKey)\\s+\\S+|\\S+)';
const SECRET = new RegExp([
  '-----BEGIN[A-Z ]*PRIVATE KEY-----.*', 'AKIA[0-9A-Z]{16}',
  // Well-known token shapes. Not inside a word, or "task-processing-…" would be one.
  '(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\\w{20,}|glpat-[\\w-]{20,}|sk-[A-Za-z0-9_-]{20,}|'
    + 'sk_live_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[\\w-]{35}|eyJ[\\w-]+\\.eyJ[\\w-]+\\.[\\w-]*)',
  'Bearer\\s+[\\w.~+/=-]{12,}',
  // name = value, name := value, 'name' => value, name: str = value, name == value
  `${NAME}[\\w-]*(?:\\\\?["'\`])?(?:\\s*:\\s*[A-Za-z_][\\w\\[\\]., |]*?(?==))?\\s*(?::=|=>|==|[:=])\\s*${VALUE}`,
  `${NAME}\\w*["'\`]\\s*,\\s*${VALUE}`,                       // get("NAME", value), set("Name", value)
  `--${NAME}\\s+${VALUE}`,                                        // --password value
  // ENV NAME value, in capitals only: "the env password is ..." is prose.
  `(?-i:\\bENV\\s+\\w*(?:PASSWORD|PASSWD|PASS|TOKEN|SECRET|API_?KEY)\\w*)\\s+${VALUE}`,
  `<${NAME}[^<>]*>(?:<!\\[CDATA\\[.*?\\]\\]>|[^<]+)(?=</)`, `set_?${NAME}\\w*\\(\\s*${VALUE}`,
  '(?<=://[^\\s/:@]*:)[^\\s/]+(?=@)', // the password in a URL
].join('|'), 'gi');
/** Longer text is cut first: the patterns take quadratic time on some long lines. */
const LONGEST = 2000;

const named = new RegExp(NAME, 'i');
/** Settings that mention a secret without holding one. */
const NOT_A_SECRET = /(backend|issuer|name|file|path|url|uri|provider|type|host|ttl|expiry|endpoint|ref|length|policy|store|mode)$/i;
const isSecretName = name => named.test(name) && !NOT_A_SECRET.test(name);
/** A key whose value is elsewhere: "name: DB_PASSWORD" or "key": "api-key". */
const PAIR_NAME = /^(?:-\s*)?\{?\s*["']?(?:name|key)["']?\s*[:=]\s*["']?([\w.-]+)["']?\s*,?\s*\}?$/i;
const PAIR_VALUE = /^(?:-\s*)?\{?\s*["']?value["']?\s*[:=]\s*(.+)$/i;
const ONE_LINE_PAIR = /["']?(?:name|key)["']?\s*[:=]\s*["']?([\w.-]+)["']?\s*,\s*["']?value["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^,}\s]+)/i;
/** A name with nothing after it, or an opening bracket or block marker: what follows, indented, is the value. */
const OPENS = /^(?:-\s*)?\{?\s*["']?([\w.-]+)["']?\s*[:=]\s*(?:[|>][-+0-9]*|\[|\{)?$/;
/** Words that stand where a value could but are not one. */
const PLAIN = /^(true|false|null|none|string|required|optional)$|^[$<{[]|^["']?[\w.-]+["']?\s*:(\s|$)/i;
const STARTS_ITEM = /^[-{]/;

/**
 * Secrets in a file whose name is on another line, so that the line with the value gives nothing away
 * by itself. They are then hidden wherever they are printed.
 */
export function secretValues(text) {
  const lines = text.split(/\r?\n/).map(line => line.slice(0, LONGEST));
  const indent = line => line.length - line.trimStart().length;
  // Long runs of spaces are shortened first, or the patterns backtrack for minutes on a padded line.
  const bare = lines.map(line => line.trim().replace(/\s{9,}/g, '  '));
  const values = [];
  const add = raw => {
    const item = raw.trim().replace(/^-\s+/, '').replace(/\s*[}\]]*,?$/, '');
    if (PLAIN.test(item)) return;
    const quoted = /^(["'`])(.*?)\1/.exec(item);
    const value = quoted ? quoted[2] : item.replace(/\s#.*$/, '').trim();
    if (value.length >= 6 && !PLAIN.test(value)) values.push(value);
  };
  bare.forEach((line, i) => {
    const single = ONE_LINE_PAIR.exec(line);
    if (single && isSecretName(single[1])) add(single[2]);
    const pair = PAIR_NAME.exec(line);
    if (pair && isSecretName(pair[1])) {
      // The value follows the name. It comes before it only where the name does not open the entry.
      const after = !STARTS_ITEM.test(bare[i + 1] ?? '') && PAIR_VALUE.exec(bare[i + 1] ?? '');
      const value = after || !STARTS_ITEM.test(line) && PAIR_VALUE.exec(bare[i - 1] ?? '');
      if (value) add(value[1]);
    }
    const opens = OPENS.exec(line);
    if (opens && isSecretName(opens[1])) {
      for (let next = i + 1; next < lines.length; next++) {
        if (!bare[next]) continue;
        if (indent(lines[next]) <= indent(lines[i])) break;
        add(bare[next]);
      }
    }
  });
  return values;
}

/** Makes text safe to print: no control characters and nothing that looks like a secret. */
export function cleaner(hidden = []) {
  const longest = [...new Set(hidden)].sort((a, b) => b.length - a.length); // a value can hold a shorter one
  return text => longest.reduce((all, value) => all.replaceAll(value, '[redacted]'), text)
    .slice(0, LONGEST).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(SECRET, '[redacted]');
}
