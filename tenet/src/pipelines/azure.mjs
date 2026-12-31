// Azure DevOps: stages, jobs and steps, with the templates of the same repository in their places.
import {posix} from 'node:path';
import {azureWhen} from './conditions.mjs';
import {entries, falsy, folderOf, isObject, list, MAX_JOBS, notes, open, text, truthy} from './yaml.mjs';

const MAX_TEMPLATES = 500;
const STRATEGIES = ['runOnce', 'rolling', 'canary'];
const PHASES = ['preDeploy', 'deploy', 'routeTraffic', 'postRouteTraffic'];

const expression = v => typeof v === 'string' && v.includes('${{');
const lenient = v => v !== undefined && !falsy(v);
/** `${{ if }}`, `${{ else }}` and `${{ each }}`: what is under them may not be there. */
const inserted = key => key.startsWith('${{');
const environmentOf = v => text(v) ?? (isObject(v) ? text(v.name) : null);
const MAX_ITEMS = 20000;

function when(node, conditional) {
  const found = azureWhen(node.condition);
  return {...found, condition: conditional || found.condition || Object.keys(node).some(inserted)};
}

/** A stage or job with what is under its `${{ if }}` keys in place, and where each such part was written. */
function opened(node) {
  const merged = {...node}, under = {};
  for (const key of Object.keys(node).filter(inserted))
    for (const [name, value] of entries(node[key]))
      if (merged[name] === undefined) [merged[name], under[name]] = [value, [key]];
  return {node: merged, pathOf: name => [...under[name] ?? [], name]};
}

/** The items of one list, templates and `${{ if }}` blocks opened. What cannot be read is {missing: true}. */
function items(context, kind, value, at, conditional = false) {
  const {file, doc, path, chain} = at;
  const missing = (line, ref, why) => {
    context.unread.add(file, line, ref, why);
    return [{missing: true, file, line, conditional}];
  };
  if (expression(value)) return missing(doc.lineOf(...path), value, 'filled in from a parameter');
  context.items += list(value).length;
  if (context.items > MAX_ITEMS) return missing(1, kind, 'too much to read');
  return list(value).flatMap((node, i) => {
    const here = [...path, i];
    if (expression(node)) return missing(doc.lineOf(...here), node, 'filled in from a parameter');
    if (!isObject(node)) return [];
    const keys = Object.keys(node);
    if (keys.length && keys.every(inserted))
      return keys.flatMap(key => items(context, kind, [node[key]].flat(),
        {...at, path: Array.isArray(node[key]) ? [...here, key] : here}, true));
    if (node.template !== undefined) {
      const line = doc.lineOf(...here);
      const found = template(context, file, node.template, chain);
      if (found.why) return missing(line, node.template, found.why);
      if (found.doc.data?.[kind] === undefined) return missing(line, node.template, `has no ${kind}`);
      return items(context, kind, found.doc.data[kind],
        {file: found.file, doc: found.doc, path: [kind], chain: [...chain, file]}, conditional);
    }
    return [{node, file, doc, chain, path: here, line: doc.lineOf(...here), conditional}];
  });
}

/** A template's path is beside the file that names it, or from the root when it starts with "/". */
function template(context, from, ref, chain) {
  if (typeof ref !== 'string') return {why: 'not a path'};
  if (expression(ref)) return {why: 'named by a parameter'};
  const [name, repository] = ref.split('@');
  if (repository !== undefined && repository !== 'self') return {why: 'in another repository'};
  if (++context.templates > MAX_TEMPLATES) return {why: 'too many templates'};
  const file = posix.normalize(name.startsWith('/') ? name.slice(1) : posix.join(posix.dirname(from), name));
  const doc = open(context.repo, file, [...chain, from]);
  if (doc.why) return doc;
  context.used.add(file);
  return {file, doc};
}

function stepsOf(context, job, entry) {
  const {node, conditional} = entry;
  let steps;
  if (node.deployment === undefined) {
    steps = items(context, 'steps', node.steps, {...entry, path: [...entry.path, ...entry.pathOf?.('steps') ?? ['steps']]}, conditional);
  } else {
    const name = STRATEGIES.find(s => isObject(node.strategy?.[s]));
    const strategy = name ? node.strategy[name] : {};
    const from = (phase, keys, ifFailed) => items(context, 'steps', phase?.steps,
      {...entry, path: [...entry.path, 'strategy', name, ...keys, 'steps']}, conditional || ifFailed);
    steps = [...PHASES.flatMap(p => from(strategy[p], [p], false)),
      ...from(strategy.on?.success, ['on', 'success'], false), ...from(strategy.on?.failure, ['on', 'failure'], true)];
    if (node.strategy !== undefined && !name) job.unread = true;
  }
  for (const step of steps) {
    if (step.missing) {
      job.unread = true;
      continue;
    }
    const raw = step.node;
    if (raw.enabled !== undefined && falsy(raw.enabled)) continue;
    // Enabled by something that is not a plain yes: it may not run.
    const maybe = step.conditional || (raw.enabled !== undefined && !truthy(raw.enabled));
    const inputs = isObject(raw.inputs) ? raw.inputs : {};
    const script = [raw.script, raw.bash, raw.pwsh, raw.powershell, inputs.script, inputs.inlineScript].map(text).find(s => s !== null);
    const dir = folderOf(raw.workingDirectory ?? inputs.workingDirectory);
    job.steps.push({...dir !== '' && {dir}, file: step.file, line: step.line, uses: null, task: text(raw.task), inputs, run: script ?? null,
      ...when(raw, maybe), mayFail: lenient(raw.continueOnError), manual: false,
      // Azure's scripts report the last command only.
      pipefail: false, lastOnly: true});
  }
}

function jobOf(context, entry) {
  const base = {tier: null, mayFail: false, manual: false, unread: false, steps: [], environment: null,
    condition: entry.conditional, always: false, unsure: false, dependsOn: [], file: entry.file, line: entry.line};
  if (entry.missing) return {...base, name: 'not-read', unread: true};
  const {node, pathOf} = opened(entry.node);
  entry = {...entry, node, pathOf};
  const job = {...base, name: text(node.deployment) ?? text(node.job) ?? '', ...when(node, entry.conditional),
    mayFail: lenient(node.continueOnError), dependsOn: [node.dependsOn ?? []].flat().filter(d => typeof d === 'string'),
    environment: environmentOf(node.environment), ...(node.deployment !== undefined && {deploys: true})};
  stepsOf(context, job, entry);
  return job;
}

function jobsOf(context, entries) {
  return entries.flatMap(entry => {
    if (context.jobs >= MAX_JOBS) {
      context.unread.add(entry.file, entry.line, 'jobs', `more than ${MAX_JOBS} jobs`);
      return [];
    }
    context.jobs++;
    return [jobOf(context, entry)];
  });
}

/** The stages a file makes, or null when it is not a pipeline. Jobs without stages are one unnamed stage. */
function stagesOf(context, file, doc, chain = []) {
  const {data} = doc;
  if (!isObject(data)) return null;
  const at = key => ({file, doc, chain, path: [key]});
  const only = jobs => [{name: '', file, line: 1, dependsOn: [], condition: false, always: false, unsure: false, jobs}];
  const unread = line => ({name: 'not-read', file, line, dependsOn: undefined, condition: false, always: false, unsure: false,
    jobs: jobsOf(context, [{missing: true, file, line, conditional: false}])});
  if (isObject(data.extends)) {
    const line = doc.lineOf('extends', 'template');
    const found = template(context, file, data.extends.template, chain);
    if (found.why) {
      context.unread.add(file, line, data.extends.template, found.why);
      return [unread(line)];
    }
    return stagesOf(context, found.file, found.doc, [...chain, file]) ?? [unread(line)];
  }
  if (data.stages !== undefined) return items(context, 'stages', data.stages, at('stages')).map(entry => {
    if (entry.missing) return unread(entry.line);
    const {node, pathOf} = opened(entry.node);
    const flags = when(node, entry.conditional);
    return {name: text(node.stage) ?? '', file: entry.file, line: entry.line, ...flags,
      dependsOn: node.dependsOn === undefined ? undefined : [node.dependsOn].flat().filter(d => typeof d === 'string'),
      jobs: jobsOf(context, items(context, 'jobs', node.jobs, {...entry, path: [...entry.path, ...pathOf('jobs')]}, flags.condition))};
  });
  if (data.jobs !== undefined) return only(jobsOf(context, items(context, 'jobs', data.jobs, at('jobs'))));
  if (data.steps !== undefined)
    return only(jobsOf(context, [{node: {job: 'job', steps: data.steps}, file, doc, chain, path: [], line: 1, conditional: false}]));
  return null;
}

/** Names, made different where they repeat. */
function named(seen, name) {
  let unique = name;
  for (let n = 2; seen.has(unique); n++) unique = `${name}-${n}`;
  seen.add(unique);
  return unique;
}

/** Stages and their jobs as one list of jobs, each knowing what it waits for. */
function flatten(stages) {
  const stageNames = new Set();
  const jobIds = new Set();
  const stageAt = new Map();
  stages.forEach((stage, i) => { if (stage.name && !stageAt.has(stage.name)) stageAt.set(stage.name, i); });
  stages.forEach((stage, i) => {
    stage.id = stage.name === '' && stages.length === 1 ? '' : named(stageNames, stage.name || `stage-${i + 1}`);
    const inStage = new Map();
    stage.jobs.forEach((job, j) => {
      const name = job.name || `job-${j + 1}`;
      job.id = named(jobIds, stage.id ? `${stage.id}.${name}` : name);
      job.stageName = name;
      inStage.set(name, job.id);
    });
    stage.inStage = inStage;
    stage.unknown = false;
    stage.after = stage.dependsOn === undefined ? (i ? [i - 1] : []) : stage.dependsOn.flatMap(d => {
      const found = stageAt.get(d);
      if (found === undefined) stage.unknown = true;
      return found === undefined ? [] : [found];
    });
  });
  /** The jobs that finish a stage; an empty stage passes on what it waited for. */
  const tail = (i, seen = new Set()) => {
    if (seen.has(i)) return [];
    seen.add(i);
    return stages[i].jobs.length ? stages[i].jobs.map(j => j.id) : stages[i].after.flatMap(a => tail(a, seen));
  };
  return stages.flatMap((stage, i) => stage.jobs.map(({dependsOn, stageName, ...job}) => {
    const own = dependsOn.map(d => stage.inStage.get(d));
    const mine = own.filter(Boolean);
    const stageNeeds = stage.after.filter(a => a !== i).flatMap(a => tail(a));
    // A stage waits, or not, by its own condition, and a job in it by the job's.
    const gated = [...(stage.always || stage.unsure ? [] : stageNeeds), ...(job.always || job.unsure ? [] : mine)];
    return {...job, name: stageName, needs: [...new Set([...mine, ...stageNeeds])], gated,
      unread: job.unread || stage.unknown || own.includes(undefined), condition: job.condition || stage.condition,
      always: job.always || stage.always, unsure: job.unsure || stage.unsure};
  }));
}

/** The pipelines of the given files. A file that another one uses is part of that one. */
export function readAzure(repo, files) {
  const unread = notes();
  const build = file => {
    const own = notes();
    const context = {repo, unread: own, used: new Set(), templates: 0, jobs: 0, items: 0};
    const doc = open(repo, file);
    if (doc.why) {
      unread.add(file, 1, file, doc.why);
      return null;
    }
    try {
      let stages = stagesOf(context, file, doc);
      if (stages?.length > MAX_JOBS) {
        own.add(file, 1, 'stages', `more than ${MAX_JOBS} stages`);
        stages = stages.slice(0, MAX_JOBS);
      }
      return stages && {used: context.used,
        pipeline: {file, system: 'azure', name: posix.basename(file), jobs: flatten(stages), unread: own.all()}};
    } catch {
      unread.add(file, 1, file, 'could not be read');
      return null;
    }
  };
  const built = files.map(file => ({file, ...build(file)})).filter(b => b.pipeline);
  // Azure starts from azure-pipelines.yml, whatever else names it.
  const roots = built.filter(b => /^azure-pipelines\.ya?ml$/i.test(b.file));
  const taken = new Set(roots.flatMap(b => [...b.used]));
  const rest = built.filter(b => !roots.includes(b) && !taken.has(b.file));
  const referenced = new Set(rest.flatMap(b => [...b.used].filter(f => f !== b.file)));
  const listed = rest.filter(b => !referenced.has(b.file));
  const covered = new Set(listed.flatMap(b => [...b.used]));
  const ring = rest.filter(b => referenced.has(b.file) && !covered.has(b.file));
  const pipelines = [...roots, ...listed, ...ring].map(b => b.pipeline).sort((a, b) => a.file.localeCompare(b.file));
  return {pipelines, unread: [...unread.all(), ...pipelines.flatMap(p => p.unread)]};
}
