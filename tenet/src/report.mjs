/** Text from a design or a repository must not add lines or move the cursor. */
const printable = v => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');
const cell = v => printable(v).replace(/[\\|]/g, '\\$&');
const where = f => f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';

export function format(findings, style) {
  if (style === 'json') return JSON.stringify(findings, null, 2);
  if (!findings.length) return 'No problems found';
  if (style === 'markdown') return ['| Severity | Element | Control | Finding | Where |', '|---|---|---|---|---|',
    ...findings.map(f => `| ${[f.severity, f.element, f.control, f.message, where(f)].map(cell).join(' | ')} |`)].join('\n');
  return findings.map(f => [f.severity.toUpperCase().padEnd(7), f.element, f.control, f.message, where(f) && `(${where(f)})`]
    .filter(Boolean).map(printable).join('  ')).join('\n');
}
