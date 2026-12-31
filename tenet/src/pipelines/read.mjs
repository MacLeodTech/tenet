// Finds the pipeline files of a repository and reads them into one model. See docs/15-yaml-and-preview.md.
import {expander} from './expand.mjs';
import {readAzure} from './azure.mjs';
import {readGithub} from './github.mjs';
import {readGitlab} from './gitlab.mjs';
import {listYaml, notes} from './yaml.mjs';

export {open} from './yaml.mjs';

const WORKFLOWS = [['.github/workflows', 'github'], ['.forgejo/workflows', 'forgejo'], ['.gitea/workflows', 'forgejo']];

/** A script far longer than any written by hand is not judged. */
const LONGEST = 64 * 1024;
function limit(pipeline, unread) {
  for (const job of pipeline.jobs)
    for (const step of job.steps) {
      if (step.run !== null && step.run.length > LONGEST) {
        step.run = null;
        job.unread = true;
        unread.add(step.file, step.line, job.id, 'a script too long to read');
        pipeline.unread.push({file: step.file, line: step.line, ref: job.id.slice(0, 200), why: 'a script too long to read'});
      }
      for (const key of ['uses', 'task']) if (step[key]?.length > 300) step[key] = step[key].slice(0, 300);
    }
}

/** Every pipeline, and everything that could not be read. Never throws for what the repository holds. */
export function readPipelines(repo) {
  const pipelines = [];
  const unread = notes();
  const take = found => {
    pipelines.push(...found.pipelines);
    for (const n of found.unread) unread.add(n.file, n.line, n.ref, n.why);
  };
  for (const [folder, system] of WORKFLOWS) {
    const {files, why} = listYaml(repo, folder);
    if (why) unread.add(folder, 1, folder, why);
    if (files.length) take(readGithub(repo, files, system));
  }
  const azure = [...listYaml(repo, '.').files.map(f => f.slice(2)).filter(f => /^azure-pipelines/i.test(f)),
    ...listYaml(repo, '.azure-pipelines').files];
  const {why} = listYaml(repo, '.azure-pipelines');
  if (why) unread.add('.azure-pipelines', 1, '.azure-pipelines', why);
  if (azure.length) take(readAzure(repo, azure));
  if (listYaml(repo, '.').files.includes('./.gitlab-ci.yml')) take(readGitlab(repo, ['.gitlab-ci.yml']));
  for (const pipeline of pipelines) limit(pipeline, unread);
  // Out of sight of whatever lists or compares steps: it is how one is judged, not something it says.
  const expand = expander(repo);
  for (const step of pipelines.flatMap(p => p.jobs).flatMap(j => j.steps)) Object.defineProperty(step, 'expand', {value: expand});
  return {pipelines, unread: unread.all()};
}
