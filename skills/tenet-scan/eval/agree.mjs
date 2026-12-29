// How far repeated scans of one repository agree. No model is used.
//   node agree.mjs <run folder> <run folder> ...    each holding verified.json and repo/scan-findings.json
import {readFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

/** Runs may anchor one problem to different lines of the same statement or block. */
const NEAR = 5;

/**
 * A gap is the same one when it is at the same place: each run words and names it its own way. Two places close
 * together, for one part and control, that no run reports both of, are taken as one.
 */
export function agreement(scans) {
  const seen = new Map();
  scans.forEach(({findings}, i) => {
    for (const {severity, file, line, element, control} of findings) {
      if (severity !== 'warning' || !file) continue;
      const place = `${file}:${line}`;
      if (!seen.has(place)) seen.set(place, {file, lines: [line], about: JSON.stringify([element, control]), runs: new Set()});
      seen.get(place).runs.add(i + 1);
    }
  });
  const gaps = [];
  for (const one of [...seen.values()].sort((a, b) => a.file.localeCompare(b.file) || a.lines[0] - b.lines[0])) {
    const same = gaps.find(g => g.file === one.file && g.about === one.about &&
      g.lines.some(line => Math.abs(line - one.lines[0]) <= NEAR) && ![...one.runs].some(run => g.runs.has(run)));
    if (same) {
      same.lines.push(...one.lines);
      one.runs.forEach(run => same.runs.add(run));
    } else gaps.push(one);
  }
  const read = scans.map(scan => new Set(scan.read));
  const any = new Set(read.flatMap(files => [...files]));
  const every = new Set([...any].filter(file => read.every(files => files.has(file))));
  const inSome = gaps.filter(g => g.runs.size < scans.length);
  return {runs: scans.length, places: gaps.length, inEveryRun: gaps.length - inSome.length,
    inSome: inSome.map(g => ({places: g.lines.map(line => `${g.file}:${line}`), runs: [...g.runs].sort()})),
    files: {read: read.map(files => files.size), inEveryRun: every.size, inAnyRun: any.size},
    inSomeWhereEveryRunRead: inSome.filter(g => every.has(g.file)).length};
}

/** One run as `agreement` takes it. Paths are read as `scan-verify` lists them. */
function load(folder) {
  const json = file => JSON.parse(readFileSync(join(folder, file), 'utf8'));
  const repo = resolve(folder, 'repo');
  return {findings: json('verified.json').findings,
    read: (json('repo/scan-findings.json').read ?? []).map(file => relative(repo, resolve(repo, file)))};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folders = process.argv.slice(2);
  if (folders.length < 2) {
    console.error('usage: node agree.mjs <run folder> <run folder> ...');
    process.exit(2);
  }
  console.log(JSON.stringify(agreement(folders.map(load)), null, 2));
}
