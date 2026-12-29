// How many of the planted gaps a verified scan found: node score.mjs verified.json
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

/** `findings` are those of `tenet scan-verify`. A gap counts when a warning names its file and its part. */
export function score(findings, expected) {
  const found = new Set();
  const unexpected = [];
  for (const f of findings.filter(f => f.severity === 'warning')) {
    const gap = expected.find(g => g.file === f.file && g.elements.includes(f.element));
    if (gap) found.add(gap);
    else unexpected.push(f);
  }
  return {found: found.size, of: expected.length, missed: expected.filter(g => !found.has(g)).map(g => g.gap), unexpected};
}

export const expected = JSON.parse(readFileSync(new URL('expected.json', import.meta.url), 'utf8'));

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(score(JSON.parse(readFileSync(process.argv[2], 'utf8')).findings, expected), null, 2));
