// Finds the pipeline files of a repository and reads them into one model. See docs/15-yaml-and-preview.md.
import {readGithub} from './github.mjs';
import {listYaml, notes} from './yaml.mjs';

export {open} from './yaml.mjs';

const WORKFLOWS = [['.github/workflows', 'github'], ['.forgejo/workflows', 'forgejo'], ['.gitea/workflows', 'forgejo']];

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
  return {pipelines, unread: unread.all()};
}
