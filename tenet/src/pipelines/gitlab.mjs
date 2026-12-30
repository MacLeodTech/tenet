// GitLab CI: .gitlab-ci.yml with its local includes, `extends` and defaults applied.
import {posix} from 'node:path';
import {entries, isObject, list, MAX_JOBS, notes, open, text, words} from './yaml.mjs';

const RESERVED = new Set(['default', 'include', 'stages', 'variables', 'workflow', 'image', 'services', 'cache',
  'before_script', 'after_script', 'types', 'spec', 'true', 'false', 'nil']);
const MAX_INCLUDES = 500;
const SCANS = /^(Security\/|Jobs\/(SAST|SAST-IaC|Secret-Detection|Dependency-Scanning|Container-Scanning)$)/;

const valueOf = job => key => job.get(key)?.value;

/** Every top-level key with its properties, each remembering the file and place that wrote it. */
function gather(context, file, doc, chain, conditional) {
  const {data} = doc;
  if (!isObject(data)) return;
  list([data.include ?? []].flat()).forEach((include, i) => {
    const at = Array.isArray(data.include) ? ['include', i] : ['include'];
    addInclude(context, file, doc.lineOf(...at), include, chain, conditional);
  });
  for (const [key, value] of entries(data)) {
    if (key === 'include') continue;
    const entry = context.top.get(key) ?? {props: new Map(), value: undefined};
    entry.file = file;
    entry.line = doc.lineOf(key);
    entry.value = value;
    if (conditional) entry.conditional = true;
    for (const [prop, v] of entries(value)) entry.props.set(prop, {value: v, file, doc, path: [key, prop]});
    context.top.set(key, entry);
  }
}

function addInclude(context, file, line, include, chain, conditional) {
  const skip = (ref, why) => context.unread.add(file, line, ref, why);
  const spec = typeof include === 'string' ? (/^https?:/i.test(include) ? {remote: include} : {local: include}) : include;
  if (!isObject(spec)) return;
  const when = conditional || spec.rules !== undefined;
  if (spec.template !== undefined) return addTemplate(context, file, line, String(spec.template), when);
  if (spec.remote !== undefined) return skip(spec.remote, 'at a URL');
  if (spec.project !== undefined) return skip(spec.project, 'in another repository');
  if (spec.component !== undefined) return skip(spec.component, 'a component from another repository');
  for (const local of words(spec.local)) {
    if (local.includes('*')) skip(local, 'a pattern, which is not expanded');
    else if (++context.includes > MAX_INCLUDES) skip(local, 'too many includes');
    else {
      const path = posix.normalize(local.replace(/^\/+/, ''));
      const found = open(context.repo, path, [...chain, file]);
      if (found.why) skip(local, found.why);
      else gather(context, path, found, [...chain, file], when);
    }
  }
}

/** GitLab's own templates are not fetched. The scanning ones are known by name, and set allow_failure. */
function addTemplate(context, file, line, path, conditional) {
  const name = path.replace(/\.gitlab-ci\.yml$/i, '');
  const scan = SCANS.test(name);
  if (!scan) context.unread.add(file, line, path, 'a GitLab template, whose steps are not read');
  if (!/^(Security|Jobs)\//.test(name)) return;
  const prop = value => ({value, file, doc: {lineOf: () => line}, path: []});
  const entry = context.top.get(name) ?? {props: new Map()};
  Object.assign(entry, {file, line, value: {}, template: {name, unread: !scan}, ...(conditional && {conditional})});
  if (scan && !entry.props.has('allow_failure')) entry.props.set('allow_failure', prop(true));
  context.top.set(name, entry);
}

/** A job's properties with what it extends; its own win. */
function extended(context, name, seen = new Set()) {
  const entry = context.top.get(name);
  if (!entry || seen.has(name)) return {props: new Map(), broken: true};
  seen.add(name);
  let broken = false;
  const props = new Map();
  for (const base of words(entry.props.get('extends')?.value)) {
    const found = extended(context, base, new Set(seen));
    broken ||= found.broken;
    for (const [k, v] of found.props) props.set(k, v);
  }
  for (const [k, v] of entry.props) props.set(k, v);
  return {props, broken};
}

/** The lines of a script, and whether any of it is written somewhere else. */
function script(prop, mayFail, job) {
  if (!prop) return [];
  const {value, file, doc, path} = prop;
  const lines = Array.isArray(value) ? value.map((v, i) => [v, [...path, i]]) : [[value, path]];
  return lines.flatMap(([line, at]) => [line].flat(5).map(run => [run, at])).flatMap(([run, at]) => {
    if (run === '!reference') job.unread = true;
    if (typeof run !== 'string' || run === '!reference') return [];
    return [{file, line: doc.lineOf(...at), uses: null, task: null, inputs: {}, run, condition: false, always: false, mayFail,
      manual: false, pipefail: true, lastOnly: false}];
  });
}

function jobOf(context, name, entry) {
  const {props, broken} = extended(context, name);
  const inherit = props.get('inherit')?.value?.default !== false;
  const defaulted = key => props.get(key) ??
    (inherit ? context.top.get('default')?.props.get(key) ?? topProp(context, key) : undefined);
  const get = valueOf(props);
  const rules = list(get('rules'));
  const whens = [get('when'), ...rules.map(r => r?.when)];
  const environment = get('environment');
  const elsewhere = isObject(environment) && ['stop', 'prepare', 'access'].includes(environment.action);
  const allow = defaulted('allow_failure')?.value;
  const job = {id: name, name, file: entry.file, line: entry.line, needs: [],
    environment: elsewhere ? null : text(environment) ?? text(environment?.name),
    tier: elsewhere ? null : text(environment?.deployment_tier),
    condition: Boolean(entry.conditional || rules.length || get('only') !== undefined || get('except') !== undefined ||
      get('when') === 'on_failure'),
    always: ['always', 'on_failure'].includes(get('when')), mayFail: allow === true || isObject(allow),
    manual: whens.includes('manual'), unread: broken || get('trigger') !== undefined || get('run') !== undefined, steps: []};
  if (entry.template) {
    job.unread = entry.template.unread;
    job.steps.push({file: entry.file, line: entry.line, uses: `gitlab:${name}`, task: null, inputs: {}, run: null,
      condition: false, always: false, mayFail: false, manual: false, pipefail: true, lastOnly: false});
  }
  job.steps.push(...script(defaulted('before_script'), false, job), ...script(props.get('script'), false, job),
    ...script(defaulted('after_script'), true, job));
  return {job, props};
}

/** `before_script` and `after_script` written at the top are the old form of the defaults. */
function topProp(context, key) {
  const entry = context.top.get(key);
  if (!entry || !['before_script', 'after_script'].includes(key)) return undefined;
  return {value: entry.value, file: entry.file, doc: {lineOf: () => entry.line}, path: [key]};
}

const isJob = (context, name, entry) => {
  if (RESERVED.has(name) || name.startsWith('.') || !isObject(entry.value)) return false;
  if (entry.template) return true;
  const {props} = extended(context, name);
  // A map with nothing to run only changes a job that a template brings.
  return ['script', 'trigger', 'run', 'extends'].some(k => props.has(k));
};

export function readGitlab(repo, files) {
  const unread = notes();
  const pipelines = [];
  for (const file of files) {
    const doc = open(repo, file);
    if (doc.why) {
      unread.add(file, 1, file, doc.why);
      continue;
    }
    const context = {repo, unread: notes(), top: new Map(), includes: 0};
    gather(context, file, doc, [], false);
    const found = [...context.top].filter(([name, entry]) => isJob(context, name, entry));
    for (const [name, entry] of found.slice(MAX_JOBS)) context.unread.add(entry.file, entry.line, name, `more than ${MAX_JOBS} jobs`);
    const built = found.slice(0, MAX_JOBS).map(([name, entry]) => jobOf(context, name, entry));

    const declared = words(context.top.get('stages')?.value);
    const stages = ['.pre', ...(declared.length ? declared : ['build', 'test', 'deploy']).filter(s => !['.pre', '.post'].includes(s)), '.post'];
    const stageOf = new Map(built.map(({job, props}) => [job.id, stages.indexOf(text(props.get('stage')?.value) ?? 'test')]));
    const names = new Set(stageOf.keys());
    const jobs = built.map(({job, props}) => {
      const needs = props.get('needs')?.value;
      if (stageOf.get(job.id) < 0) job.unread = true;
      if (Array.isArray(needs)) {
        for (const need of needs) {
          const name = text(need) ?? text(need?.job);
          if (name !== null && names.has(name) && need?.project === undefined && need?.pipeline === undefined) job.needs.push(name);
          else if (need?.optional !== true) job.unread = true;
        }
      } else job.needs = built.map(b => b.job.id).filter(id => stageOf.get(id) >= 0 && stageOf.get(id) < stageOf.get(job.id));
      return job;
    });
    pipelines.push({file, system: 'gitlab', name: posix.basename(file), jobs, unread: context.unread.all()});
  }
  return {pipelines, unread: [...unread.all(), ...pipelines.flatMap(p => p.unread)]};
}
