// Answers each pipeline rule for each deploy: met, not met or not verified. Never met for what the files do
// not show.
import {occurrencesOf} from './classify.mjs';

export const DEFAULT_RULES = ['tests', 'dependency-scan'].map(pipeline => ({pipeline, before: 'production', level: 'warn'}));

const STRICTNESS = ['show', 'warn', 'error'];
const PRODUCTION = /(?<![a-z0-9])(production|prod|prd|live)(?![a-z0-9])/i;
const NOT_PRODUCTION = /(?<![a-z0-9])(non|pre)[-_ ]?(production|prod|prd|live)|^review\//i;
// The environment GitHub Pages publishes from: what is there is public.
const PAGES = 'github-pages';
/** A name with its parts apart, so that `prod1` and `ProdEU` read as `prod 1` and `Prod EU`. */
const spaced = name => name.replace(/([a-z])([A-Z0-9])/g, '$1 $2');
const EXPRESSION = /\$\{\{|\$\(|\$\{?[A-Za-z_]/;

export function pipelineRules(standards, setNames) {
  return setNames.flatMap(set => (standards.sets.get(set) ?? []).filter(r => r.pipeline).map(r => ({...r, set})));
}

/** One rule for each kind: the strictest level, and everything any of them counts or calls production. */
function merged(rules) {
  const kinds = new Map();
  for (const rule of rules) {
    const found = kinds.get(rule.pipeline) ?? {kind: rule.pipeline, level: 'show', also: [], environments: [], sets: []};
    if (STRICTNESS.indexOf(rule.level) > STRICTNESS.indexOf(found.level)) found.level = rule.level;
    found.also.push(...rule.also ?? []);
    found.environments.push(rule.environments ?? null);
    if (rule.set && !found.sets.includes(rule.set)) found.sets.push(rule.set);
    kinds.set(rule.pipeline, found);
  }
  return [...kinds.values()];
}

/** Whether a deploy job is held to a rule, and the note to give when that is for want of a name. */
function held(job, rule) {
  const name = job.environment;
  if (name === null) return {note: 'no environment is named, so it is held to the production rules'};
  const matches = rule.environments.some(list => list
    ? list.some(e => e.toLowerCase() === name.toLowerCase())
    : job.tier === 'production' || name === PAGES || (PRODUCTION.test(spaced(name)) && !NOT_PRODUCTION.test(spaced(name))));
  if (matches) return {note: null};
  // An expression can name production whatever else it names.
  return EXPRESSION.test(name) && !/^review\//i.test(name) && job.tier === null
    ? {note: 'the environment is an expression, so it is held to the production rules'} : null;
}

const YES = 2, MAYBE = 1, NO = 0;
/** Whether a job waits for one it needs, so that a failure there stops it. */
const passes = (job, id) => job.gated?.includes(id) ? YES : job.always ? NO : job.unsure ? MAYBE : YES;

/** Every job the deploy waits for, and for each whether its failure stops the deploy. */
function waits(job, byId) {
  const found = new Map();
  const queue = [[job, YES]];
  while (queue.length) {
    const [next, level] = queue.pop();
    for (const id of next.needs) {
      const through = Math.min(level, passes(next, id));
      if (id !== job.id && byId.has(id) && !(found.get(id) >= through)) {
        found.set(id, through);
        queue.push([byId.get(id), through]);
      }
    }
  }
  return found;
}

const MET = 0, UNSURE = 1, UNMET = 2;

/** How well one occurrence of a step answers: the lower the better. */
function weigh({job, step, found}, {gates, ordered}) {
  const at = step.at?.[found.line] ?? {file: step.file, line: step.line};
  if (found.mayFail || job?.mayFail) return {rank: UNMET, at, why: 'it may fail without stopping the pipeline'};
  if (gates === NO) return {rank: UNMET, at, why: 'the deploy runs even when it fails'};
  if (found.condition || step.condition || job?.condition) return {rank: UNSURE, at, why: 'it runs only under a condition'};
  if (step.manual || job?.manual) return {rank: UNSURE, at, why: 'it is started by hand'};
  if (gates === MAYBE) return {rank: UNSURE, at, why: 'the files do not show whether the deploy waits for it'};
  if (!ordered) return {rank: UNSURE, at, why: 'no deploy step is recognised in this job, so the order is unknown'};
  return {rank: MET, at, why: 'runs before the deploy'};
}

/** Whether a failure earlier in the job stops the step that deploys. */
const gate = step => step.always ? NO : step.unsure ? MAYBE : YES;

/**
 * Where to judge from: the first deploy, and any later one that may run after a failure. Without a recognised
 * deploy, the job as a whole.
 */
function deploysIn(own) {
  const found = new Map();
  own.forEach((o, index) => {
    if (o.found.kind !== 'deploy') return;
    const key = found.size ? gate(o.step) : 'first';
    if (key !== YES && !found.has(key)) found.set(key, {index, step: o.step});
  });
  return found.size ? [...found.values()] : [null];
}

function answer(deploy, rule, context) {
  const {pipeline, byId, occurrences, elsewhere} = context;
  const before = waits(deploy, byId);
  const own = occurrences(deploy);
  const needed = [...before].flatMap(([id, gates]) => occurrences(byId.get(id)).filter(o => o.found.kind === rule.kind)
    .map(o => weigh(o, {gates, ordered: true})));
  const judged = deploysIn(own).map(at => {
    const same = (at ? own.slice(0, at.index) : own).filter(o => o.found.kind === rule.kind)
      .map(o => weigh({...o, job: null}, {gates: !at || at.step === o.step ? YES : gate(at.step), ordered: at !== null}));
    const best = [...same, ...needed].reduce((a, b) => a && a.rank <= b.rank ? a : b, undefined);
    return verdict(best, {deploy, rule, pipeline, byId, before, elsewhere});
  });
  const order = ['met', 'not verified', 'not met'];
  return judged.reduce((worst, next) => order.indexOf(next.answer) > order.indexOf(worst.answer) ? next : worst);
}

function verdict(best, {deploy, rule, pipeline, byId, before, elsewhere}) {
  const unsure = (why, at = null) => ({answer: 'not verified', at, why});
  if (best?.rank === MET) return {answer: 'met', at: best.at, why: best.why};
  if (best?.rank === UNSURE) return unsure(best.why, best.at);
  if (pipeline.partial || [deploy, ...[...before.keys()].map(id => byId.get(id))].some(j => j.unread))
    return unsure('steps may be in a file that was not read');
  const other = elsewhere(pipeline, rule.kind);
  if (other) return unsure(`found in ${other.file}, which this deploy does not wait for`, other.at);
  if (rule.kind === 'approval' && !best && (deploy.environment !== null || deploy.manual))
    return unsure('approval may be set on the platform, which the files do not show');
  return {answer: 'not met', at: best?.at ?? null, why: best?.why ?? 'no such step before the deploy'};
}

const said = rule => rule.sets?.length ? `, required by set '${rule.sets.join("', '")}'` : '';
const finding = (severity, element, kind, message, at, unverified) => ({severity, source: 'pipeline', element,
  control: `PIPE-${kind}`, message, file: at?.file ?? null, line: at?.line ?? null, ...(unverified && {unverified: true})});

/** `unread` is what reading reported; a pipeline file that could not be read at all may hold a deploy. */
export function judge(pipelines, rules, unread = []) {
  const wanted = merged(rules);
  const also = {};
  for (const rule of wanted) also[rule.kind] = rule.also;
  const cache = new Map();
  const occurrences = job => {
    if (!cache.has(job)) cache.set(job, job.steps.flatMap(step => occurrencesOf(step, also).map(found => ({job, step, found}))));
    return cache.get(job);
  };
  const elsewhere = (from, kind) => {
    for (const pipeline of pipelines) {
      if (pipeline === from) continue;
      for (const job of pipeline.jobs) {
        const o = occurrences(job).find(o => o.found.kind === kind && !o.found.mayFail && !job.mayFail);
        if (o) return {file: pipeline.file, at: o.step.at?.[o.found.line] ?? {file: o.step.file, line: o.step.line}};
      }
    }
    return null;
  };

  const rows = [];
  const findings = [];
  const applied = new Set();
  for (const pipeline of pipelines) {
    const byId = new Map(pipeline.jobs.map(j => [j.id, j]));
    for (const job of pipeline.jobs) {
      if (job.environment === null && !job.deploys && !occurrences(job).some(o => o.found.kind === 'deploy')) continue;
      for (const rule of wanted) {
        const production = held(job, rule);
        if (!production) continue;
        applied.add(rule.kind);
        const result = answer(job, rule, {pipeline, byId, occurrences, elsewhere});
        const why = production.note ? `${result.why}; ${production.note}` : result.why;
        rows.push({file: pipeline.file, job: job.id, environment: job.environment, kind: rule.kind, level: rule.level,
          answer: result.answer, at: result.at, why});
        if (result.answer === 'met' || rule.level === 'show') continue;
        const unsure = result.answer === 'not verified';
        findings.push(finding(!unsure && rule.level === 'error' ? 'error' : 'warning', `${pipeline.file}#${job.id}`, rule.kind,
          `${rule.kind} before production is ${result.answer}: ${why}${said(rule)}`,
          result.at ?? {file: job.file, line: job.line}, unsure && rule.level === 'error'));
      }
    }
  }

  const errors = wanted.filter(r => r.level === 'error');
  if (!pipelines.length) {
    for (const rule of errors) findings.push(finding('warning', null, rule.kind,
      `${rule.kind} before production is not verified: no pipeline was read${said(rule)}`, null, true));
    return {rows, findings};
  }
  for (const file of unread.filter(u => u.ref === u.file && /\.ya?ml$/i.test(u.file)))
    for (const rule of errors) findings.push(finding('warning', file.file, rule.kind,
      `${rule.kind} before production is not verified: this file could not be read (${file.why})${said(rule)}`,
      {file: file.file, line: file.line}, true));
  // A required step that no deploy was held to is not a pass: its deploy may be one that is not recognised.
  for (const rule of errors.filter(r => !applied.has(r.kind))) findings.push(finding('warning', null, rule.kind,
    `${rule.kind} before production is not verified: no deploy to production was found${said(rule)}`, null, true));
  const warned = wanted.filter(r => r.level === 'warn');
  if (!applied.size && !errors.length && warned.length) findings.push(finding('warning', null, 'deploy',
    `no deploy to production was found, so the pipeline rules were not applied`, null, false));
  return {rows, findings};
}
