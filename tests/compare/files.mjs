// The files a run leaves beside a design, and what differs between two tools' sets of them. Used by check.mjs and
// review.mjs. Development only, while tenet is being rewritten in Rust.
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pictures} from './picture.mjs';

/** Every file of a folder and what it holds. */
export function snapshot(dir) {
  const files = new Map();
  const names = readdirSync(dir, {withFileTypes: true}).filter(found => found.isFile()).map(found => found.name);
  for (const name of names.sort()) files.set(name, readFileSync(join(dir, name), 'utf8'));
  return files;
}

/** Drawn by the layout engine, which puts boxes elsewhere: compared by what it shows. */
const LAID_OUT = /^(?!.*\.(zones|context|flow|flow-steps|flow-zones)[.-]).*\.svg$|\.view-[^/]*\.svg$/;
const byContent = name => LAID_OUT.test(name) && !name.endsWith('.overview.svg');

export function filesDiffer(old, ours) {
  const differ = [];
  for (const name of [...new Set([...old.keys(), ...ours.keys()])].sort()) {
    const [a, b] = [old.get(name) ?? null, ours.get(name) ?? null];
    if (a === b) continue;
    if (a === null || b === null) differ.push(`${name}: ${a === null ? 'only Rust left it' : 'Rust did not leave it'}`);
    else if (byContent(name) && a.includes('<svg') && b.includes('<svg')) differ.push(...pictures(a, b).map(d => `${name}: ${d}`));
    // A journey with no steps has no height today, and one here.
    else if (!a.includes('height="NaN"') || b.includes('NaN')) {
      const [x, y] = [a.split('\n'), b.split('\n')];
      const at = x.findIndex((line, i) => line !== y[i]);
      differ.push(`${name}: line ${at + 1}\n      now:  ${x[at]?.slice(0, 200)}\n      rust: ${y[at]?.slice(0, 200)}`);
    }
  }
  return differ;
}
