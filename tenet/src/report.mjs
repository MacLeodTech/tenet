import {markdown, terminal} from './text.mjs';

const where = f => f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';

export function format(findings, style) {
  if (style === 'json') return JSON.stringify(findings, null, 2);
  if (!findings.length) return 'No problems found';
  if (style === 'markdown') return ['| Severity | Element | Control | Finding | Where |', '|---|---|---|---|---|',
    ...findings.map(f => `| ${[f.severity, f.element, f.control, f.message, where(f)].map(markdown).join(' | ')} |`)].join('\n');
  return findings.map(f => [f.severity.toUpperCase().padEnd(7), f.element, f.control, f.message, where(f) && `(${where(f)})`]
    .filter(Boolean).map(terminal).join('  ')).join('\n');
}
