// GitHub Actions, and Forgejo and Gitea, which write workflows the same way.
import {posix} from 'node:path';
import {githubWhen} from './conditions.mjs';
import {entries, falsy, folderOf, isObject, list, MAX_JOBS, MAX_STEPS, notes, open, text, words} from './yaml.mjs';

const expression = v => typeof v === 'string' && v.includes('${{');
// Anything but a plain no may let a failure through.
const lenient = v => v !== undefined && !falsy(v);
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

function placeOf(step, job, data) {
  const dir = folderOf(step['working-directory'] ?? job.defaults?.run?.['working-directory'] ?? data.defaults?.run?.['working-directory']);
  return dir === '' ? {} : {dir};
}

const stepOf = (step, file, line, job, data) => ({...placeOf(step, job, data),
  file, line, uses: text(step.uses), task: null, inputs: isObject(step.with) ? step.with : {}, run: text(step.run),
  ...githubWhen(step.if), mayFail: lenient(step['continue-on-error']), manual: false, ...shellOf(step, job, data),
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
      environment: environmentOf(raw.environment), tier: null, ...githubWhen(raw.if),
      mayFail: lenient(raw['continue-on-error']), manual: false, unread: false, steps: []};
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
            // What the call waits for, the whole called workflow waits for, whatever its own jobs say.
            const gate = job.always || job.unsure ? [] : job.needs;
            jobs.push(...inner.map(j => ({...j, id: `${id}/${j.id}`, needs: [...j.needs.map(n => `${id}/${n}`), ...job.needs],
              gated: [...(j.gated ?? []).map(n => `${id}/${n}`), ...gate], condition: j.condition || job.condition,
              always: j.always || job.always, unsure: j.unsure || job.unsure, mayFail: j.mayFail || job.mayFail})));
            continue;
          }
        }
      }
    } else {
      list(raw.steps).forEach((step, i) => {
        if (!isObject(step)) return;
        if (context.steps >= MAX_STEPS) return skip(line, id, `more than ${MAX_STEPS} steps`);
        context.steps++;
        const at = doc.lineOf('jobs', id, 'steps', i);
        job.steps.push(stepOf(step, file, at, raw, doc.data));
        if (text(step.uses)?.startsWith('./')) skip(doc.lineOf('jobs', id, 'steps', i, 'uses'), step.uses,
          'a local action, whose steps are not read');
      });
    }
    context.count++;
    jobs.push(job);
  }
  const all = ids => [...new Set(ids.flatMap(n => expanded.get(n) ?? [n]))];
  return jobs.map(j => ({...j, needs: all(j.needs), ...(j.gated && {gated: all(j.gated)})}));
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
    const context = {repo, unread: own, used, count: 0, steps: 0};
    try {
      const jobs = jobsIn(context, file, doc, []);
      return {file, system, name: (isObject(doc.data) && text(doc.data.name)) || posix.basename(file), jobs, unread: own.all()};
    } catch {
      unread.add(file, 1, file, 'could not be read');
      return null;
    }
  };
  const built = read.filter(r => !callOnly(r.doc.data)).map(build).filter(Boolean);
  const rest = read.filter(r => callOnly(r.doc.data) && !used.has(r.file)).map(build).filter(Boolean);
  const pipelines = [...built, ...rest].sort((a, b) => a.file.localeCompare(b.file));
  return {pipelines, unread: [...unread.all(), ...pipelines.flatMap(p => p.unread)]};
}
