import {execFile} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {run} from './pipeline.mjs';
import {findPython} from './python.mjs';

const DRAFT = fileURLToPath(new URL('../../tools/draft.py', import.meta.url));

/** The YAML tools/draft.py makes of a plan. Throws with its message if it cannot. */
const drafted = (plan, tfDir, python) => new Promise((done, fail) => execFile(python,
  ['-X', 'utf8', '-B', DRAFT, '--tfshow', plan, ...(tfDir ? ['--tf-dir', tfDir] : [])],
  {maxBuffer: 32 * 1024 * 1024}, (error, stdout, stderr) =>
    // Exit 2 carries a message written to be shown. A crash does not: its text can quote the plan.
    error ? fail(new Error(error.code === 2 ? stderr.trim() : `tools/draft.py failed (${error.code})`)) : done(stdout)));

/**
 * Write a draft design and check that it renders. It is a person's file from then on, so an existing one is
 * never touched: the flag refuses links too.
 */
export async function draftFile(plan, out, {python = findPython(), tfDir, ...options} = {}) {
  const text = await drafted(plan, tfDir, python);
  try {
    writeFileSync(out, text, {flag: 'wx'});
  } catch (error) {
    throw error.code === 'EEXIST' ? new Error(`${out} already exists; name another with --out`) : error;
  }
  return run(out, options);
}
