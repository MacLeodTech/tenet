// Rewrites preview-check.svg in place every 2s for 10 minutes, to see whether an editor preview refreshes itself.
import {writeFileSync} from 'node:fs';
const out = new URL('preview-check.svg', import.meta.url);
let n = 0;
const tick = () => {
  n++;
  writeFileSync(out, `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="140" style="background:#fff">
<rect x="20" y="20" width="320" height="100" rx="8" fill="${n % 2 ? '#E67E22' : '#9B59B6'}"/>
<text x="180" y="80" text-anchor="middle" font-family="sans-serif" font-size="32" fill="#fff">update ${n}</text></svg>`);
  if (n >= 300) process.exit(0);
};
tick(); setInterval(tick, 2000);
