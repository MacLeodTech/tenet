// What a pipeline step does, from fixed rules on known actions, tasks, templates and commands. Step names are
// never read.

export const KINDS = ['build', 'tests', 'code-scan', 'dependency-scan', 'secret-scan', 'container-scan',
  'infrastructure-scan', 'sbom', 'signing', 'approval', 'deploy'];

const set = v => v === true || String(v).toLowerCase() === 'true';
const unset = v => v === false || String(v).toLowerCase() === 'false';

// By the name of an action or template, without its version.
const ACTIONS = [
  [/^docker\/build-push-action$/, 'build'],
  [/^(github\/codeql-action\/analyze|sonarsource\/.+|returntocorp\/semgrep-action|gitlab:(security|jobs)\/sast)$/, 'code-scan'],
  [/^(actions\/dependency-review-action|snyk\/actions\/.+|gitlab:(security|jobs)\/dependency-scanning)$/, 'dependency-scan'],
  [/^(gitleaks\/gitleaks-action|trufflesecurity\/trufflehog|gitlab:(security|jobs)\/secret-detection)$/, 'secret-scan'],
  [/^(anchore\/scan-action|gitlab:(security|jobs)\/container-scanning)$/, 'container-scan'],
  [/^(bridgecrewio\/checkov-action|gitlab:(security|jobs)\/sast-iac)$/, 'infrastructure-scan'],
  [/^anchore\/sbom-action$/, 'sbom'],
  [/^actions\/attest-build-provenance$/, 'signing'],
  [/^trstringer\/manual-approval$/, 'approval'],
  [/^(azure\/webapps-deploy|azure\/k8s-deploy|(.*\/)?amazon-ecs-deploy-task-definition|(.*\/)?deploy-cloudrun)$/, 'deploy'],
];

// By the name of an Azure task, with a test of its inputs where one command of several does the thing.
const command = (inputs, fallback) => String(inputs.command ?? fallback).toLowerCase();
const TASKS = [
  ['docker', 'build', i => ['build', 'buildandpush'].includes(command(i, 'buildAndPush'))],
  ['dotnetcorecli', 'build', i => ['build', 'publish'].includes(command(i, 'build'))],
  ['dotnetcorecli', 'tests', i => command(i, 'build') === 'test'],
  ['vstest', 'tests'],
  ['sonarqubeanalyze', 'code-scan'],
  ['advancedsecurity-codeql-analyze', 'code-scan'],
  ['snyksecurityscan', 'dependency-scan'],
  ['advancedsecurity-dependency-scanning', 'dependency-scan'],
  ['manualvalidation', 'approval'],
  ['azurewebapp', 'deploy'],
  ['azurermwebappdeployment', 'deploy'],
  ['kubernetesmanifest', 'deploy', i => String(i.action ?? 'deploy').toLowerCase() === 'deploy'],
  ['helmdeploy', 'deploy', i => ['upgrade', 'install'].includes(command(i, ''))],
];

function ofAction(uses, inputs) {
  const name = uses.split('@')[0].toLowerCase();
  if (name === 'aquasecurity/trivy-action') {
    const type = String(inputs['scan-type'] ?? 'image');
    const kind = type === 'fs' || type === 'repo' ? 'dependency-scan' : type === 'config' ? 'infrastructure-scan' : 'container-scan';
    // It passes whatever it finds unless told otherwise.
    return [{kind, mayFail: !Number(inputs['exit-code'])}];
  }
  const quiet = unset(inputs['fail-build']) || set(inputs.soft_fail) || set(inputs['warn-only']);
  return ACTIONS.filter(([pattern]) => pattern.test(name)).map(([, kind]) => ({kind, mayFail: quiet}));
}

function ofTask(task, inputs) {
  const name = task.split('@')[0].toLowerCase();
  return TASKS.filter(([n, , when]) => n === name && (!when || when(inputs))).map(([, kind]) => ({kind, mayFail: false}));
}

/** The script as statements (lines and `;`), each a chain of commands with what joins them to the next. */
function statements(script) {
  const all = [];
  let chain = [], words = [], word = null, quote = null, heredoc = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = op => {
    endWord();
    if (words.length) chain.push({words, op});
    else if (chain.length && op === '\n' && chain.at(-1).op !== '\n') return;   // a chain carried to the next line
    words = [];
  };
  const endStatement = () => {
    endCommand('\n');
    if (chain.length) {
      chain.at(-1).op = chain.at(-1).op === '&' ? '&' : '\n';
      all.push(chain);
    }
    chain = [];
  };
  const source = String(script).replace(/\r\n?/g, '\n').replace(/\\\n/g, ' ');
  for (const line of source.split('\n')) {
    if (heredoc) {
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    for (let i = 0; i < line.length; i++) {
      const c = line[i], next = line[i + 1];
      if (quote) {
        if (c === quote) quote = null;
        else if (c === '\\' && quote === '"') word += line[++i] ?? '';
        else word += c;
      } else if (c === '"' || c === "'") {
        quote = c;
        word ??= '';
      } else if (c === '\\') word = (word ?? '') + (line[++i] ?? '');
      else if (c === '#' && word === null) break;
      else if (/\s/.test(c)) endWord();
      else if (c === ';') endStatement();
      else if (c === '<' && next === '<' && line[i + 2] !== '<') {
        const at = /^<<-?\s*['"]?([\w-]+)['"]?/.exec(line.slice(i));
        if (at) {
          heredoc = at[1];
          i += at[0].length - 1;
        }
      } else if (c === '&' && next === '&') { endCommand('&&'); i++; }
      else if (c === '|' && next === '|') { endCommand('||'); i++; }
      else if (c === '|' && !(word ?? '').endsWith('>')) endCommand('|');
      else if (c === '&' && next !== '>' && !/[<>]$/.test(word ?? '')) { endCommand('&'); endStatement(); }
      else word = (word ?? '') + c;
    }
    if (quote) word += '\n';
    else if (chain.length && !words.length && word === null && ['&&', '||', '|'].includes(chain.at(-1).op)) continue;
    else endStatement();
  }
  endStatement();
  return all;
}

const WRAPPERS = ['sudo', 'npx', 'env', 'time', 'then', 'do', 'else', '!', '(', '{'];
const RUNNERS = [['poetry', 'run'], ['uv', 'run'], ['pipenv', 'run'], ['bundle', 'exec']];
const NAMES = {mvnw: 'mvn', gradlew: 'gradle'};
// Options that take a value in the next word, which is not the subcommand.
const WITH_VALUE = new Set(['--prefix', '-w', '--workspace', '-C', '--filter', '--dir', '-n', '--namespace', '--context',
  '--kubeconfig', '--region', '--profile', '-f', '--file']);

function unwrap(words) {
  let rest = words;
  for (;;) {
    if (rest.length && (WRAPPERS.includes(rest[0]) || /^[A-Za-z_]\w*=/.test(rest[0]))) rest = rest.slice(1);
    else if (RUNNERS.some(([a, b]) => rest[0] === a && rest[1] === b)) rest = rest.slice(2);
    else break;
  }
  if (!rest.length) return null;
  const path = rest[0].replace(/^\(+/, '');
  const base = path.startsWith('@') ? path : path.split(/[/\\]/).at(-1);
  return {name: NAMES[base] ?? base, args: rest.slice(1)};
}

/** The words that are not options or their values. */
function subcommands(args) {
  const found = [];
  for (let i = 0; i < args.length; i++) {
    if (WITH_VALUE.has(args[i])) i++;
    else if (!args[i].startsWith('-')) found.push(args[i]);
  }
  return found;
}

function ofCommand({name, args}) {
  if (args.some(a => /^--(dry-run|help|version)(=|$)/.test(a))) return [];
  const sub = subcommands(args);
  const [a, b, c] = sub;
  const any = (...names) => sub.some(s => names.includes(s));
  const script = a === 'run' ? b ?? '' : a ?? '';
  const kinds = [];
  const add = (kind, when = true) => { if (when) kinds.push(kind); };
  switch (name) {
    case 'npm': case 'yarn': case 'pnpm':
      add('build', /^build($|:)/.test(script));
      add('tests', script.startsWith('test'));
      add('dependency-scan', a === 'audit' || (a === 'npm' && b === 'audit'));
      break;
    case 'mvn': {
      const skipped = args.some(x => /^-D(skipTests|maven\.test\.skip)(=true)?$/.test(x));
      add('build', any('package', 'install'));
      add('tests', !skipped && any('test', 'verify'));
      break;
    }
    case 'gradle':
      add('build', any('build'));
      add('tests', any('test', 'check') && !args.some((x, i) => x === '-x' && args[i + 1] === 'test'));
      break;
    case 'go': add('build', a === 'build'); add('tests', a === 'test'); break;
    case 'cargo': add('build', a === 'build'); add('tests', a === 'test'); add('dependency-scan', a === 'audit'); break;
    case 'dotnet': add('build', a === 'build' || a === 'publish'); add('tests', a === 'test'); break;
    case 'docker': add('build', a === 'build' || (a === 'buildx' && b === 'build')); break;
    case 'make': add('build', any('build')); break;
    case 'python': case 'python3': {
      const module = args[args.indexOf('-m') + 1];
      add('tests', args.includes('-m') && (module === 'pytest' || module === 'unittest'));
      break;
    }
    case 'node': add('tests', args.includes('--test')); break;
    case 'pytest': case 'jest': case 'vitest': case 'rspec': case 'phpunit': add('tests'); break;
    case 'semgrep': case 'bandit': case 'gosec': case 'sonar-scanner': add('code-scan'); break;
    case 'pip-audit': case 'govulncheck': case 'osv-scanner': add('dependency-scan'); break;
    case 'trivy':
      add('dependency-scan', a === 'fs' || a === 'repo');
      add('container-scan', a === 'image');
      add('infrastructure-scan', a === 'config');
      break;
    case 'gitleaks': case 'trufflehog': case 'detect-secrets': add('secret-scan'); break;
    case 'grype': add('container-scan'); break;
    case 'checkov': case 'tfsec': case 'terrascan': case 'kics': add('infrastructure-scan'); break;
    case 'syft': add('sbom'); break;
    case 'cosign': add('signing', a === 'sign'); break;
    case 'kubectl': add('deploy', a === 'apply'); break;
    case 'helm': add('deploy', a === 'upgrade' || a === 'install'); break;
    case 'terraform': case 'tofu': add('deploy', a === 'apply'); break;
    case 'az':
      add('deploy', (a === 'webapp' && b === 'deploy') || (a === 'functionapp' && b === 'deployment') ||
        (a === 'containerapp' && b === 'update'));
      break;
    case 'aws': add('deploy', (a === 'ecs' && b === 'update-service') || (a === 'lambda' && b === 'update-function-code')); break;
    case 'gcloud': add('deploy', (a === 'run' || a === 'app') && (b === 'deploy' || c === 'deploy')); break;
    case 'serverless': add('deploy', a === 'deploy'); break;
    default: add('sbom', /^(@cyclonedx\/)?cyclonedx/.test(name));
  }
  return kinds;
}

/** A scan that reports and passes does not stop the pipeline. */
function quiet({name, args}) {
  const value = flag => {
    const i = args.findIndex(a => a === flag || a.startsWith(`${flag}=`));
    return i < 0 ? null : args[i].includes('=') ? args[i].slice(flag.length + 1) : args[i + 1];
  };
  if (name === 'trivy') return !Number(value('--exit-code'));
  return args.some(a => a === '--soft-fail' || a === '--exit-zero') || value('--exit-code') === '0';
}

const stops = chain => chain && (chain[0].words[0] === 'false' ||
  chain.some(c => c.words[0] === 'exit' && c.words[1] !== '0') || (chain[0].words[0] === '{' && chain.some(c => c.words[0] === 'exit')));
const OPENERS = ['if', 'while', 'until', 'for', 'case'];
const CLOSERS = ['fi', 'done', 'esac'];

/** Every command of a script, saying whether it may not run and whether its failure may pass unnoticed. */
function commands(script, {pipefail, lastOnly}, also) {
  const all = statements(script);
  const found = [];
  let errexit = !lastOnly, off = false, strict = pipefail, depth = 0;
  all.forEach((chain, s) => {
    const last = s === all.length - 1;
    chain.forEach((part, i) => {
      let {words} = part;
      const tested = ['if', 'while', 'until', 'elif'].includes(words[0]);
      const inBlock = depth > 0 && !tested;
      if (OPENERS.includes(words[0])) depth++;
      if (CLOSERS.includes(words[0])) depth = Math.max(0, depth - 1);
      if (tested) words = words.slice(1);
      if (words[0] === 'set') {
        const flags = words.slice(1).join(' ');
        if (/(^| )\+[a-z]*e/.test(flags)) [errexit, off] = [false, true];
        if (/(^| )-[a-z]*e/.test(flags)) [errexit, off] = [true, false];
        if (/-[a-z]*o pipefail/.test(flags)) strict = true;
        return;
      }
      const parsed = unwrap(words);
      if (!parsed || ['echo', 'printf', 'write-host', 'write-output'].includes(parsed.name.toLowerCase())) return;
      const before = chain.slice(0, i);
      const after = chain.slice(i);
      const rescued = after.findIndex(c => c.op === '||');
      const mayFail = tested || words.includes('!') || part.op === '&' ||
        (rescued >= 0 && !stops(chain.slice(i + rescued + 1))) ||
        (part.op === '|' && !strict) ||
        // With -e a failure before `&&` does not stop the script; without it only the last line's result counts.
        (!last && (lastOnly ? !errexit : after.some(c => c.op === '&&'))) ||
        // Someone turned stopping off; what follows is not trusted to stop anything.
        off;
      const condition = inBlock || before.some(c => c.op === '||');
      const text = words.join(' ');
      const kinds = ofCommand(parsed).map(kind => ({kind, mayFail: mayFail || (kind.endsWith('-scan') && quiet(parsed)), condition}));
      for (const [kind, matches] of Object.entries(also))
        if (matches.some(m => text.includes(m))) kinds.push({kind, mayFail, condition});
      found.push(...kinds);
    });
  });
  return found;
}

/** What a step does. `also` names, by kind, the team's own commands, actions or tasks. */
export function kindsOf(step, also = {}) {
  const found = [];
  for (const [name, of] of [[step.uses, ofAction], [step.task, ofTask]]) {
    if (!name) continue;
    found.push(...of(name, step.inputs ?? {}));
    for (const [kind, matches] of Object.entries(also))
      if (matches.some(m => name.includes(m))) found.push({kind, mayFail: false});
  }
  if (step.run) found.push(...commands(step.run, step, also));
  // One answer for each kind: the best of those found.
  const best = new Map();
  for (const {kind, mayFail, condition = false} of found) {
    const next = {kind, mayFail: mayFail || Boolean(step.mayFail), condition};
    const rank = k => (k.mayFail ? 2 : 0) + (k.condition ? 1 : 0);
    if (!best.has(kind) || rank(next) < rank(best.get(kind))) best.set(kind, next);
  }
  return [...best.values()];
}
