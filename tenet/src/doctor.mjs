import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {findPython} from './python.mjs';

const CALM = fileURLToPath(new URL('../node_modules/@finos/calm-cli/dist/index.js', import.meta.url));
// A package ships PyYAML beside the tools. Python finds it there for them; the check has to look there too.
const TOOLS = fileURLToPath(new URL('../../tools', import.meta.url));

/** The first line a program prints, or null if it cannot be run. */
function output(command, args) {
  try {
    return execFileSync(command, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000})
      .trim().split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

/** Whether a Node version will do: 24 or later, but not 26.0.0 to 26.15.0, which the calm CLI refuses. */
export function supportedNode(version) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (major === 26) return minor > 15 || minor === 15 && patch >= 1;
  return major >= 24;
}

/** What tenet needs on this machine, each as {state: 'ok' | 'warning' | 'missing', name, detail}. */
export function diagnose({node = process.versions.node, python = findPython(), run = output, calm = existsSync(CALM)} = {}) {
  const item = (name, found, detail, absent, state = 'missing') =>
    ({name, state: found ? 'ok' : state, detail: found ? detail : absent});
  const version = run(python, ['--version']);
  const git = run('git', ['--version']);
  const gitleaks = process.env.TENET_GITLEAKS === 'off' ? null : run(process.env.TENET_GITLEAKS || 'gitleaks', ['version']);
  const has = module => version !== null && run(python, ['-c', `import sys; sys.path.append(sys.argv[1]); import ${module}; print("yes")`, TOOLS]) === 'yes';
  return [
    item('Node', supportedNode(node), node, `${node}: 24 or later is asked for (not 26.0 to 26.15.0)`, 'warning'),
    item('calm CLI', calm, 'installed', 'not installed: run `npm install` in the tenet folder'),
    item('Python', version !== null, `${version} (${python})`, `"${python}" does not run: install Python 3, or set PY to its path`),
    item('PyYAML', has('yaml'), 'installed', `not installed: ${python} -m pip install pyyaml`),
    item('Git', git !== null, git, 'not found: needed for standards from Git and for scans'),
    item('python-hcl2', has('hcl2'), 'installed', 'not installed: only --tf-dir needs it', 'warning'),
    item('gitleaks', gitleaks !== null, gitleaks, 'not used: only the repository scan needs it', 'warning'),
  ];
}

/** Print what diagnose found. 1 if something tenet cannot do without is missing. */
export function doctor() {
  const items = diagnose();
  for (const {state, name, detail} of items) console.log(`${state.toUpperCase().padEnd(8)} ${name.padEnd(12)} ${detail}`);
  return items.some(i => i.state === 'missing') ? 1 : 0;
}
