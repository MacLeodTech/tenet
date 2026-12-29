import {execFile} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {run, writeArch, writeSvg} from './pipeline.mjs';
import {findPython} from './python.mjs';
import {scanFiles} from './scan.mjs';

const DISCOVER = fileURLToPath(new URL('../../tools/discover.py', import.meta.url));

/** What tools/discover.py finds in these files of a repository. Throws with its message if it cannot. */
async function found(repo, files, tfshow, python) {
  const scratch = mkdtempSync(join(tmpdir(), 'tenet-discover-'));
  try {
    const list = join(scratch, 'files.json');
    writeFileSync(list, JSON.stringify([...files].sort()));
    return await new Promise((done, fail) => execFile(python,
      ['-X', 'utf8', '-B', DISCOVER, '--repo', repo, '--files', list, ...(tfshow ? ['--tfshow', resolve(tfshow)] : [])],
      {maxBuffer: 64 * 1024 * 1024}, (error, stdout, stderr) =>
        // Exit 2 carries a message written to be shown. A crash does not: its text can quote a file.
        error ? fail(new Error(error.code === 2 ? stderr.trim() : `tools/discover.py failed (${error.code})`)) : done(JSON.parse(stdout))));
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
}

/** Everything left unread, each with why. */
const unreadList = (shown, unread) => [
  ...shown.withheld.map(w => `${w.file} (holds secrets by its name)`),
  ...[...new Set(shown.secrets.map(s => s.file))].map(file => `${file} (gitleaks found a secret)`),
  ...shown.skipped.map(s => `${s.file} (${s.why})`),
  ...unread.map(([file, why]) => `${file} (${why})`)];

/**
 * `tenet discover`: a draft design, its diagram and discover.json beside it. The design is a person's from then
 * on, so nothing already there is written over.
 */
export async function discover({repo = '.', tfshow, out = 'draft.tenet.yaml'} = {}, {python = findPython()} = {}) {
  const evidence = join(dirname(out), 'discover.json');
  const taken = [out, evidence].find(existsSync);
  if (taken) throw new Error(`${taken} already exists; move it, or name another design with --out in another folder`);
  const {shown} = await scanFiles(repo);
  const {yaml, items, unread} = await found(repo, shown.files, tfshow, python);
  writeFileSync(out, yaml, {flag: 'wx'});
  writeFileSync(evidence, `${JSON.stringify({items}, null, 2)}\n`, {flag: 'wx'});
  const result = await run(out);
  writeArch(out, result.arch);
  writeSvg(out, result.svg);

  const count = (kind, certainty) => items.filter(i => i.kind === kind && i.certainty === certainty).length;
  console.log(`Wrote ${out}: ${count('part', 'fact')} parts and ${count('link', 'fact')} connections. ` +
    `${count('part', 'guess')} parts and ${count('link', 'guess')} connections are guesses, left as comments.`);
  console.log(`Where each came from: ${evidence}`);
  const left = unreadList(shown, unread);
  if (left.length) console.log(`Not read:\n${left.map(l => `  ${l}`).join('\n')}`);
  if (!shown.secretScanner.used) console.log(`gitleaks: ${shown.secretScanner.why}, so only file names were checked for secrets.`);
  return result.ran ? 0 : 2;
}
