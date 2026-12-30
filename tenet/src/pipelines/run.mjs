// `tenet pipeline`: read the pipelines of a repository, judge them and write what was found.
import {existsSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {withBanner} from '../diagram.mjs';
import {libraryFor} from '../pipeline.mjs';
import {applyWaivers} from '../waivers.mjs';
import {isLink, writeOwn} from '../write.mjs';
import {convert} from '../yaml-to-calm.mjs';
import {DEFAULT_RULES, judge, pipelineRules} from './judge.mjs';
import {readPipelines} from './read.mjs';
import {picture, record} from './record.mjs';

/** Where the outputs of a design, or of a repository without one, go. */
function placeOf(design, repo) {
  if (!design) return {folder: resolve(repo), record: 'pipeline.md', prefix: 'pipeline-', owner: ''};
  const stem = basename(design).replace(/(\.tenet)?\.ya?ml$/i, '');
  return {folder: dirname(resolve(design)), record: `${stem}.pipeline.md`, prefix: `${stem}.pipeline-`, owner: stem};
}
const marker = place => `<!--tenet-pipeline ${encodeURIComponent(place.owner).replaceAll('-', '%2D')} -->`;

const ours = (path, place) => {
  try {
    return !isLink(path) && readFileSync(path, 'utf8').includes(marker(place));
  } catch {
    return false;
  }
};

/** The pictures and record that an earlier run of this design wrote. */
function owned(place) {
  return readdirSync(place.folder)
    .filter(name => name === place.record || (name.startsWith(place.prefix) && name.endsWith('.svg')))
    .map(name => join(place.folder, name)).filter(path => ours(path, place));
}

function names(pipelines, place) {
  const taken = new Set();
  return pipelines.map(({file}) => {
    const slug = file.replace(/^\./, '').replace(/\.ya?ml$/i, '').replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').slice(-100);
    let name = slug;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${slug}-${n}`;
    taken.add(name.toLowerCase());
    return join(place.folder, `${place.prefix}${name}.svg`);
  });
}

/** Say on what was written before that it is out of date. */
export function bannerPipelines(design, repo, lines) {
  const place = placeOf(design, repo);
  for (const path of owned(place)) {
    const old = readFileSync(path, 'utf8');
    if (path.endsWith('.svg')) writeOwn(path, withBanner(old.replace(marker(place), ''), lines).replace(/<\/svg>\s*$/, () => `${marker(place)}</svg>\n`));
    else writeOwn(path, `${marker(place)}\n**Out of date: the last run failed.**\n\n${old.replace(`${marker(place)}\n`, '')}`);
  }
}

/** `ran` is false when there was no pipeline to read. */
export async function runPipelines({design, repo = '.', library, locked, offline, updateStandards}) {
  let rules = [], waivers = [];
  const warnings = [];
  if (design) {
    const text = readFileSync(design, 'utf8');
    const found = await libraryFor(design, text, {library, updateStandards, locked, offline});
    waivers = convert(text, found.lib).meta.waivers;
    if (found.standards) rules = pipelineRules(found.standards, found.sets);
    warnings.push(...found.warnings);
  }
  const defaults = !rules.length;
  if (defaults) rules = DEFAULT_RULES;
  const {pipelines, unread} = readPipelines(resolve(repo));
  const judged = judge(pipelines, rules, unread);
  const pipeWaivers = waivers.filter(w => String(w?.control).startsWith('PIPE-'));
  const findings = [...warnings.map(message => ({severity: 'info', source: 'standards', element: null, control: null, message, file: null, line: null})),
    ...applyWaivers(judged.findings, pipeWaivers, new Date().toLocaleDateString('en-CA'))];

  const place = placeOf(design, repo);
  const before = owned(place);
  if (!pipelines.length) {
    before.forEach(path => rmSync(path));
    return {findings, unread, written: [], ran: false};
  }
  const also = {};
  for (const r of rules) (also[r.pipeline] ??= []).push(...r.also ?? []);
  const pictures = names(pipelines, place);
  const report = join(place.folder, place.record);
  for (const path of [report, ...pictures])
    if (existsSync(path) && !isLink(path) && !ours(path, place))
      throw new Error(`${path} exists and tenet did not write it; move it or give a design with another name`);

  before.filter(path => path !== report && !pictures.includes(path)).forEach(path => rmSync(path));
  // The record first: it is what a pipeline is judged by, and a picture can fail to draw.
  writeOwn(report, `${marker(place)}\n${record({pipelines, rows: judged.rows, findings, unread, defaults})}`);
  for (const [i, pipeline] of pipelines.entries()) {
    const svg = await picture(pipeline, {rows: judged.rows, findings, also});
    writeOwn(pictures[i], svg.replace(/<\/svg>\s*$/, () => `${marker(place)}</svg>\n`));
  }
  return {findings, unread, written: [report, ...pictures], ran: true};
}
