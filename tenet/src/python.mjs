import {execFileSync} from 'node:child_process';

const runs = (command, code) => {
  try {
    execFileSync(command, ['-c', code], {stdio: 'ignore', timeout: 30_000});
    return true;
  } catch {
    return false;
  }
};

/**
 * The Python to run the tools with. PY always wins. Elsewhere it is `python3`. On Windows that is often only the
 * Microsoft Store's stand-in, and some installs have just the `py` launcher, so each is tried, preferring one
 * that has PyYAML.
 */
export function choosePython({env = process.env, platform = process.platform, probe = runs} = {}) {
  if (env.PY) return env.PY;
  if (platform !== 'win32') return 'python3';
  const commands = ['python', 'py', 'python3'];
  return commands.find(command => probe(command, 'import yaml')) ?? commands.find(command => probe(command, '')) ?? 'python';
}

let chosen;
/** choosePython(), looked for once. */
export const findPython = () => chosen ??= choosePython();
