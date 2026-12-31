import {existsSync, readFileSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkDesign, checkRepo} from './check.mjs';
import {isLink, writeOwn} from './write.mjs';
import {draw} from './diagram.mjs';
import {resolveStandards} from './fetch.mjs';
import {loadLibrary, RULE_EXTRA, RULE_WIDTH} from './library.mjs';
import {judge, pipelineRules} from './pipelines/judge.mjs';
import {readPipelines} from './pipelines/read.mjs';
import {evaluate, loadStandards, patternsFor} from './standards.mjs';
import {applyWaivers, problem} from './waivers.mjs';
import {acceptedProblems, applyAccepted} from './accepted.mjs';
import {convert, readBlocks, readStandards} from './yaml-to-calm.mjs';
import {zonesOf} from './zones.mjs';

const BUILT_IN = fileURLToPath(new URL('../../controls', import.meta.url));

/** x.yaml and x.tenet.yaml both give x.svg, x.compare.svg, x.diff.svg and x.architecture.json beside the input,
 *  and x.preview.svg for `lsp --preview`. */
export function outputsFor(file) {
  const stem = basename(file).replace(/(\.tenet)?\.ya?ml$/i, '');
  const beside = suffix => join(dirname(file), `${stem}${suffix}`);
  return {svg: beside('.svg'), compareSvg: beside('.compare.svg'), diffSvg: beside('.diff.svg'), previewSvg: beside('.preview.svg'), json: beside('.architecture.json'),
    crossings: beside('.crossings.md'), changes: beside('.changes.md'), changesSvg: beside('.changes.zones.svg'), zonesSvg: beside('.zones.svg'), contextSvg: beside('.context.svg'), flowSvg: beside('.flow.svg'), flowStepsSvg: beside('.flow-steps.svg'), flowZonesSvg: beside('.flow-zones.svg'), flowsMd: beside('.flows.md'),
    addresses: beside('.addresses.yaml'), found: beside('.addresses.found.yaml'), firewallMd: beside('.firewall.md'), firewallCsv: beside('.firewall.csv'), firewallCheck: beside('.firewall-check.md')};
}

function unique(findings) {
  return [...new Map(findings.map(f => [JSON.stringify([f.element, f.control, f.message, f.file, f.line]), f])).values()];
}

/** Where to find the blocks a design names, or nothing. */
export async function blocksFor(file, text, {updateStandards, locked, offline}) {
  const wanted = readBlocks(text);
  if (!wanted) return {};
  if (isAbsolute(wanted.source))
    throw new Error('a blocks folder is written as a path from the design, starting with "./" or "../"');
  // A bare repository has a HEAD of its own: it is fetched, not read as a folder.
  const found = await resolveStandards(wanted, {projectDir: dirname(resolve(file)), cacheDir: process.env.TENET_CACHE || undefined,
    update: updateStandards, locked, offline, what: 'blocks', holds: path => existsSync(path) && !existsSync(join(path, 'HEAD'))});
  if (found.commit === null && wanted.version !== undefined)
    throw new Error(`blocks in the folder ${wanted.source} are read as they are, so it takes no version`);
  return {blocks: {dir: found.dir, source: wanted.source}, warning: found.warning};
}

/** The control library to use, with the design's blocks, and, when it names standards, what they require. */
export async function libraryFor(file, text, {library = [], updateStandards, locked, offline, contained = false}) {
  const wanted = readStandards(text);
  // An extra library wins over earlier ones, so it could quietly replace a control of the standards.
  if (wanted && library.length) throw new Error('--library cannot be used with a design that names standards');
  const where = {projectDir: dirname(resolve(file)), cacheDir: process.env.TENET_CACHE || undefined,
    update: updateStandards, locked, offline};
  const warnings = [];
  let lib, standards;
  if (wanted) {
    const found = await resolveStandards(wanted, where);
    standards = loadStandards(found.dir, {contained: contained || found.commit !== null});
    lib = loadLibrary([standards.library]);
    if (found.warning) warnings.push(found.warning);
  } else lib = loadLibrary([BUILT_IN, ...library]);
  if (readBlocks(text)) {
    const found = await blocksFor(file, text, {updateStandards, locked, offline});
    lib.blocks = found.blocks;
    if (found.warning) warnings.push(found.warning);
  }
  return {lib, standards, sets: wanted?.sets, warnings};
}

/** Today's date where the check runs, as YYYY-MM-DD. */
export const today = () => new Date().toLocaleDateString('en-CA');

/**
 * Convert, check and draw one design. Writes nothing but tenet.lock. Throws DesignError for a bad file.
 * `onDraft` receives the unchecked diagram before the slower checks start.
 */
export async function run(file, {repoChecks = false, repo = '.', compose, tfshow, kubernetes, library = [], updateStandards = false, locked = false, offline = false, onDraft, extra, passed, subtitle} = {}) {
  const text = readFileSync(file, 'utf8');
  const {lib, standards, sets, warnings} = await libraryFor(file, text, {library, updateStandards, locked, offline});
  const {arch, meta, findings, where} = convert(text, lib);
  for (const message of warnings)
    findings.push({severity: 'info', source: 'standards', element: null, control: null, message, file: null, line: null});
  if (standards) findings.push(...evaluate(arch, standards, sets));
  arch.$id ??= `https://example.invalid/${basename(outputsFor(file).json)}`;
  await onDraft?.({arch, svg: await draw(arch, findings, {checked: false, subtitle})});

  const patterns = [...(meta.pattern ? [resolve(dirname(file), meta.pattern)] : []),
    ...(standards ? patternsFor(standards, sets) : [])];
  const checks = await Promise.all((patterns.length ? patterns : [undefined])
    .map(patternPath => checkDesign(arch, {urlMap: lib.urlMap, patternPath, offline})));
  if (extra) checks.push(await extra(arch));
  if (repoChecks) checks.push(await checkRepo(arch, {repo: resolve(repo), compose, tfshow: tfshow && resolve(tfshow),
    kubernetes: kubernetes && resolve(repo, kubernetes)}));

  // Nothing connects to a firewall: it stands on a border, so CALM's warning about that says nothing.
  const walls = new Set(zonesOf(arch)?.firewalls.map(f => f.id));
  let found = unique([...findings, ...checks.flatMap(c => c.findings)])
    .filter(f => !(walls.has(f.element) && f.source === 'validate' && /is not referenced by any relationships/.test(f.message)));
  if (repoChecks) found = applyAccepted(found, meta.accepted, today(), {repo: resolve(repo), design: resolve(file), text});
  // What the standards require before production, read from the repository's own pipeline files.
  const rules = repoChecks && standards ? pipelineRules(standards, sets) : [];
  if (rules.length) {
    const {pipelines, unread} = readPipelines(resolve(repo));
    found.push(...judge(pipelines, rules, unread).findings);
  }
  // Without those rules a waiver for one has nothing to cover, and is left for the run that has them.
  // A waiver of the rule width is judged by "tenet rules", which is what reads the widths.
  // A waiver of a real rule is used by "tenet rules --against"; here only a broken one is worth saying.
  const waivers = meta.waivers.filter(w => w?.control !== RULE_WIDTH && !(w?.control === RULE_EXTRA && !problem(w))
    && (rules.length || !String(w?.control).startsWith('PIPE-')));
  // Said last, so that waivers and acceptances match what the checks themselves reported.
  const named = f => meta.blocks.has(f.element) ? {...f, message: `${f.message} (from block ${meta.blocks.get(f.element)})`} : f;
  const all = [...applyWaivers(found, waivers, today()).map(named),
    ...acceptedProblems(meta.accepted)];
  const ran = checks.every(c => c.ran);
  return {arch, svg: await draw(arch, all, {checked: ran, passed, subtitle}), findings: all, ran, where, passed, blocks: meta.blocks, repoChecks};
}

/** Written in place, not by rename, so an open editor preview sees the change. */
export function writeSvg(file, svg, output = 'svg') {
  writeOwn(outputsFor(file)[output], svg);
}

/** The last diagram written, for a banner to sit on. */
export function lastSvg(file, output = 'svg') {
  const svg = outputsFor(file)[output];
  return !isLink(svg) && existsSync(svg) ? readFileSync(svg, 'utf8') : null;
}

export function writeArch(file, arch) {
  writeOwn(outputsFor(file).json, `${JSON.stringify(arch, null, 2)}\n`);
}
