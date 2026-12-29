import {execFile} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, extname, join, relative, resolve, sep} from 'node:path';

const run = (command, args, options) => new Promise((done, fail) =>
  execFile(command, args, {...options, timeout: 120_000, maxBuffer: 16 * 1024 * 1024},
    (error, stdout, stderr) => error ? fail(Object.assign(error, {stderr})) : done(stdout)));

/** Extensions some gitleaks rules are limited to; the others get a name its own skip list cannot match. */
const RULED = ['.yaml', '.yml', '.tf', '.hcl'];
const copyName = (file, i) => {
  const extension = extname(file).toLowerCase();
  if (basename(file).toLowerCase() === 'nuget.config') return `${i}/nuget.config`;
  return `${i}${RULED.includes(extension) ? extension : '.txt'}`;
};

/** A signal skips "finally", so the copies, which may hold secrets, are removed on the way out. */
function removedOnSignal(folder) {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const stop = signal => {
    rmSync(folder, {recursive: true, force: true});
    off();
    process.kill(process.pid, signal);
  };
  const off = () => signals.forEach(signal => process.off(signal, stop));
  signals.forEach(signal => process.on(signal, stop));
  return off;
}

/**
 * Secrets gitleaks finds in `files` of `root`, when it is installed. It sees copies of those files only, with
 * settings of our own, so nothing in the scanned repository can tell it to look away.
 */
export async function gitleaks(root, files) {
  const named = process.env.TENET_GITLEAKS;
  const off = why => ({scanner: {name: 'gitleaks', used: false, why}, hits: []});
  if (named === 'off') return off('turned off by TENET_GITLEAKS');
  const temp = mkdtempSync(join(tmpdir(), 'tenet-gitleaks-')); // only the user can read it
  const done = removedOnSignal(temp);
  try {
    const copies = join(temp, 'files');
    const work = join(temp, 'run');
    mkdirSync(copies);
    mkdirSync(work);
    const original = new Map();
    for (const [i, file] of files.entries()) {
      // Names of our own: gitleaks skips many by default, and reads its ignore and settings files from the folder.
      const name = copyName(file, i);
      original.set(name, file);
      mkdirSync(dirname(join(copies, name)), {recursive: true});
      // latin1 keeps every byte. The first newline stops a file that starts like an archive or a PDF being skipped;
      // the comment would hide its line, and old versions have no option to ignore it.
      writeFileSync(join(copies, name), `\n${readFileSync(join(root, file), 'latin1').replaceAll('gitleaks:allow', 'gitleaks:noted')}`, 'latin1');
    }
    // An organisation's own rules are honoured; otherwise ours, so that the repository's are not.
    const {GITLEAKS_CONFIG: config, GITLEAKS_CONFIG_TOML: text, ...env} = process.env;
    writeFileSync(join(work, 'config.toml'), text || '[extend]\nuseDefault = true\n');
    const command = named?.includes('/') || named?.includes(sep) ? resolve(named) : named || 'gitleaks';
    try {
      // "detect --no-git" is understood by the old versions that distributions ship as well as by new ones.
      await run(command, ['detect', '--no-git', '--source', '../files', '--no-banner', '--exit-code', '0',
        '--report-format', 'json', '--report-path', 'report.json', '--log-level', 'error',
        '--config', config ? resolve(config) : 'config.toml'], {cwd: work, env});
      const hits = JSON.parse(readFileSync(join(work, 'report.json'), 'utf8')).map(hit => ({
        file: original.get(relative(copies, resolve(work, hit.File)).split(sep).join('/')), line: hit.StartLine - 1, rule: hit.RuleID,
        secret: hit.Secret}));
      if (hits.some(hit => !hit.file)) throw new Error('it named a file it was not given');
      return {scanner: {name: 'gitleaks', used: true}, hits};
    } catch (error) {
      if (error.code === 'ENOENT' && error.syscall?.startsWith('spawn') && !named) return off('not installed');
      // Nothing it printed or wrote is repeated: any of it can hold a secret.
      const how = error.signal ? `ended by ${error.signal}` : typeof error.code === 'number' ? `exit ${error.code}`
        : error.code === 'ENOENT' ? 'no such program, or no report' : 'its report could not be read';
      throw new Error(`gitleaks failed (${how}), so the scan stopped. Fix it, or set TENET_GITLEAKS=off to scan without it.`);
    }
  } finally {
    done();
    rmSync(temp, {recursive: true, force: true});
  }
}
