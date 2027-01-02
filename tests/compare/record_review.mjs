#!/usr/bin/env node
// Records the files today's tool writes beside a design, replayed by `cargo test` (crates/tenet/tests/review.rs).
// Development only, while tenet is being rewritten in Rust. Needs `npm ci --prefix tenet`.
//   node tests/compare/record_review.mjs
import {cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {run} from '../../tenet/src/pipeline.mjs';
import {writeReview} from '../../tenet/src/grid-draw.mjs';
import {tryViews} from '../../tenet/src/views.mjs';
import {CASES} from './review_cases.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const recorded = [];
for (const c of CASES) {
  const temp = mkdtempSync(join(tmpdir(), 'tenet-review-'));
  for (const folder of ['standards', 'controls', 'templates']) cpSync(join(ROOT, folder), join(temp, folder), {recursive: true});
  // An example is drawn from its own folder, so that the paths it names still lead somewhere.
  const dir = join(temp, 'examples', c.example ?? 'case');
  if (c.example) cpSync(join(ROOT, 'examples', c.example), dir, {recursive: true, filter: from => !/\.(svg|md|json)$/.test(from)});
  else mkdirSync(dir, {recursive: true});
  for (const [name, text] of Object.entries(c.files ?? {})) {
    mkdirSync(dirname(resolve(dir, name)), {recursive: true});
    writeFileSync(resolve(dir, name), text);
  }
  const design = join(dir, 'design.tenet.yaml');
  if (c.design) writeFileSync(design, c.design);
  const result = await run(design, {offline: true});
  const checked = {arch: result.arch, findings: c.findings ?? result.findings, ran: c.ran ?? result.ran,
    repoChecks: c.repoChecks ?? false, blocks: [...result.blocks]};
  const before = new Set(readdirSync(dir));
  writeReview(design, {...checked, blocks: result.blocks});
  const views = c.views ? await tryViews(design, {...checked, passed: result.passed}) : null;
  const files = Object.fromEntries(readdirSync(dir).filter(name => !before.has(name)).sort()
    .map(name => [name, readFileSync(join(dir, name), 'utf8')]));
  recorded.push({name: c.name, ...checked, files, ...views && {views: {error: views.error ?? null}}});
  rmSync(temp, {recursive: true});
}
writeFileSync(join(ROOT, 'crates/tenet/tests/data/review.json'), `${JSON.stringify(recorded, null, 1)}\n`);
console.log(`${recorded.length} cases, ${recorded.reduce((n, c) => n + Object.keys(c.files).length, 0)} files`);
