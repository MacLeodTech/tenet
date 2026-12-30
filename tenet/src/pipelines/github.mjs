// GitHub Actions, and Forgejo and Gitea, which write workflows the same way.
import {posix} from 'node:path';
import {entries, isObject, list, MAX_JOBS, notes, open, text, words} from './yaml.mjs';

const expression = v => typeof v === 'string' && v.includes('${{');
const yes = v => v === true || v === 'true' || expression(v);
const conditional = v => v !== undefined && v !== null && v !== true &&
  !/^\s*(\$\{\{)?\s*(always|success)\(\)\s*(\}\})?\s*$/.test(String(v));
const regardless = v => /always\(\)|failure\(\)|!\s*cancelled\(\)/.test(String(v ?? ''));
const environmentOf = v => text(v) ?? (isObject(v) ? text(v.name) : null);

/** Which shell runs a step decides whether a failing command stops it. */
function shellOf(step, job, data) {
  const shell = text(step.shell) ?? text(job.defaults?.run?.shell) ?? text(data.defaults?.run?.shell);
  if (shell === null) {
    const windows = words(job['runs-on']).some(r => /windows/i.test(r));
    return {pipefail: false, lastOnly: windows};
  }
  // A shell written as a template runs only what it says: no -e.
  return {pipefail: shell === 'bash' || shell.includes('pipefail'),
    lastOnly: !['bash', 'sh'].includes(shell) && !/\s-\w*e/.test(shell)};
}

const stepOf = (step, file, line, job, data) => ({
  file, line, uses: text(step.uses), task: null, inputs: isObject(step.with) ? step.with : {}, run: text(step.run),
  condition: conditional(step.if), always: regardless(step.if), mayFail: yes(step['continue-on-error']), manual: false,
  ...shellOf(step, job, data),
});

/** The jobs of one workflow, with those of the local workflows it calls in place of the call. */
function jobsIn(context, file, doc, chain) {
  const {repo, unread, used} = context;
  const jobs = [];
  const expanded = new Map();
  for (const [id, raw] of entries(isObject(doc.data) ? doc.data.jobs : null)) {
    if (!isObject(raw)) continue;
    const line = doc.lineOf('jobs', id);
    if (context.count >= MAX_JOBS) {
      unread.add(file, line, id, `more than ${MAX_JOBS} jobs`);
      break;
    }
    const job = {id, name: text(raw.name) ?? id, file, line, needs: words(raw.needs),
      environment: environmentOf(raw.environment), tier: null, condition: conditional(raw.if),
      always: regardless(raw.if), mayFail: yes(raw['continue-on-error']), manual: false, unread: false, steps: []};
    const skip = (atLine, ref, why) => {
      job.unread = true;
      unread.add(file, atLine, ref, why);
    };
    const uses = text(raw.uses);
    if (uses !== null) {
      const at = doc.lineOf('jobs', id, 'uses');
      if (!uses.startsWith('./')) skip(at, uses, 'in another repository');
      else {
        const path = posix.normalize(uses);
        const called = /\.ya?ml$/i.test(path) ? open(repo, path, [...chain, file]) : {why: 'not a workflow file'};
        if (called.why) skip(at, uses, called.why);
        else {
          used.add(path);
          const inner = jobsIn(context, path, called, [...chain, file]);
          if (inner.length) {
            expanded.set(id, inner.map(j => `${id}/${j.id}`));
            jobs.push(...inner.map(j => ({...j, id: `${id}/${j.id}`, needs: [...j.needs.map(n => `${id}/${n}`), ...job.needs],
              condition: j.condition || job.condition, always: j.always || job.always, mayFail: j.mayFail || job.mayFail})));
            continue;
          }
        }
      }
    } else {
      list(raw.steps).forEach((step, i) => {
        if (!isObject(step)) return;
        const at = doc.lineOf('jobs', id, 'steps', i);
        job.steps.push(stepOf(step, file, at, raw, doc.data));
        if (text(step.uses)?.startsWith('./')) skip(doc.lineOf('jobs', id, 'steps', i, 'uses'), step.uses,
          'a local action, whose steps are not read');
      });
    }
    context.count++;
    jobs.push(job);
  }
  return jobs.map(j => ({...j, needs: [...new Set(j.needs.flatMap(n => expanded.get(n) ?? [n]))]}));
}

const callOnly = data => {
  const on = isObject(data) ? data.on : null;
  const triggers = isObject(on) ? Object.keys(on) : words(on);
  return triggers.length === 1 && triggers[0] === 'workflow_call';
};

/** The pipelines of the given workflow files. A callable workflow that another runs is part of that one only. */
export function readGithub(repo, files, system) {
  const used = new Set();
  const unread = notes();
  const read = files.map(file => {
    const doc = open(repo, file);
    if (doc.why) {
      unread.add(file, 1, file, doc.why);
      return null;
    }
    return {file, doc};
  }).filter(Boolean);
  const build = ({file, doc}) => {
    const own = notes();
    const context = {repo, unread: own, used, count: 0};
    const jobs = jobsIn(context, file, doc, []);
    return {file, system, name: (isObject(doc.data) && text(doc.data.name)) || posix.basename(file), jobs, unread: own.all()};
  };
  const built = read.filter(r => !callOnly(r.doc.data)).map(build);
  const rest = read.filter(r => callOnly(r.doc.data) && !used.has(r.file)).map(build);
  const pipelines = [...built, ...rest].sort((a, b) => a.file.localeCompare(b.file));
  return {pipelines, unread: [...unread.all(), ...pipelines.flatMap(p => p.unread)]};
}
