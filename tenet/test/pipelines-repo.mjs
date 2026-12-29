// A repository holding the given pipeline files, and short forms of what reading it gave.
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

export function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-pipe-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), {recursive: true});
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
export const jobsOf = result => Object.fromEntries(result.pipelines.flatMap(p => p.jobs).map(j => [j.id, j]));
export const why = result => result.unread.map(u => [u.file, u.ref, u.why]);
