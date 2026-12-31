// What a pipeline step does, from fixed rules on known actions, tasks, templates and commands. Step names are
// never read.

export const KINDS = ['build', 'tests', 'code-scan', 'dependency-scan', 'secret-scan', 'container-scan',
  'infrastructure-scan', 'sbom', 'signing', 'approval', 'deploy'];

const yes = v => v === true || /^(true|yes|on|y)$/i.test(String(v));
const no = v => v === false || /^(false|no|off|n)$/i.test(String(v));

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
  [/^(azure\/webapps-deploy|azure\/k8s-deploy|(.*\/)?amazon-ecs-deploy-task-definition|(.*\/)?deploy-cloudrun|actions\/deploy-pages)$/, 'deploy'],
  // What is published is what people run, so publishing is a deploy.
  [/^(softprops\/action-gh-release|ncipollo\/release-action|pypa\/gh-action-pypi-publish|js-devtools\/npm-publish)$/, 'deploy'],
];
/** Actions of the same families that only set a tool up. */
const INSTALLS = /^snyk\/actions\/setup$|^sonarsource\/.*install/;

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
  ['docker', 'deploy', i => ['push', 'buildandpush'].includes(command(i, 'buildAndPush'))],
  ['npm', 'deploy', i => command(i, 'install') === 'publish'],
  ['githubrelease', 'deploy'],
];

function ofAction(uses, inputs) {
  const name = uses.split('@')[0].toLowerCase();
  if (INSTALLS.test(name) || (name.startsWith('snyk/actions/') && command(inputs, '') === 'monitor')) return [];
  if (name === 'aquasecurity/trivy-action') {
    const type = String(inputs['scan-type'] ?? 'image');
    const kind = type === 'fs' || type === 'repo' ? 'dependency-scan' : type === 'config' ? 'infrastructure-scan' : 'container-scan';
    // It passes whatever it finds unless told otherwise.
    return [{kind, mayFail: !Number(inputs['exit-code'])}];
  }
  // A Sonar scan passes whatever it finds unless it waits for the quality gate.
  const quiet = no(inputs['fail-build']) || yes(inputs.soft_fail) || yes(inputs['warn-only']) || no(inputs['fail-on-denial']) ||
    (name === 'sonarsource/sonarqube-scan-action' && !String(inputs.args).includes('qualitygate.wait=true'));
  const found = ACTIONS.filter(([pattern]) => pattern.test(name)).map(([, kind]) => ({kind, mayFail: quiet}));
  // Asked to push, or asked by something the files cannot settle.
  if (name === 'docker/build-push-action' && inputs.push !== undefined && !no(inputs.push)) found.push({kind: 'deploy', mayFail: quiet});
  return found;
}

const argsOf = v => String(v ?? '').slice(0, 2000).split(/\s+/).filter(Boolean);

function ofTask(task, inputs) {
  const name = task.split('@')[0].toLowerCase();
  // These run a build tool: what it is asked to do is read as a command.
  const tool = name === 'npm' && command(inputs, 'install') === 'custom' ? {name: 'npm', args: argsOf(inputs.customCommand)}
    : name === 'maven' ? {name: 'mvn', args: [...argsOf(inputs.goals ?? 'package'), ...argsOf(inputs.options)]}
      : name === 'gradle' ? {name: 'gradle', args: [...argsOf(inputs.tasks ?? 'build'), ...argsOf(inputs.options)]} : null;
  if (tool) return ofCommand(tool).map(kind => ({kind, mayFail: quiet(tool, kind), condition: mayBeEmpty(tool, kind)}));
  const mayFail = (name === 'manualvalidation' && command({command: inputs.onTimeout}, '') === 'resume') || name === 'sonarqubeanalyze';
  return TASKS.filter(([n, , when]) => n === name && (!when || when(inputs))).map(([, kind]) => ({kind, mayFail}));
}

const KEYWORDS = new Set(['then', 'do', 'else', 'if', 'elif', 'while', 'until', '!', 'time']);

/**
 * The commands of a script in order, each with its line and what joins it to the next: "\n" ends a statement.
 * Brackets that group commands are commands of their own.
 */
function tokenize(script) {
  const commands = [];
  const open = [];   // "group" for a subshell, "sub" for a bracket inside a word, "brace"
  let words = [], word = null, quote = null, heredoc = null, at = 0, line = 0;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const end = op => {
    endWord();
    if (words.length) commands.push({words, op, line: at});
    else {
      const last = commands.at(-1);
      // What follows a closing bracket says what happens to the group.
      if (last?.op === '') last.op = op;
    }
    words = [];
  };
  const bracket = token => {
    endWord();
    commands.push({words: [token], pre: words, op: '', line});
    words = [];
  };
  const starts = () => word === null && words.every(w => KEYWORDS.has(w));
  const source = String(script).replace(/\r\n?/g, '\n').replace(/<#[\s\S]*?#>/g, m => m.replace(/[^\n]/g, ''));
  const lines = source.split('\n');
  for (line = 0; line < lines.length; line++) {
    const text = lines[line];
    if (heredoc) {
      if (text.trim() === heredoc) heredoc = null;
      continue;
    }
    let carried = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i], next = text[i + 1];
      if (word === null && !words.length) at = line;
      if (quote) {
        if (c === quote) quote = null;
        else if (c === '\\' && quote === '"') word += text[++i] ?? '';
        else word += c;
      } else if (c === '"' || c === "'") {
        quote = c;
        word ??= '';
      } else if (c === '\\') {
        if (next === undefined) carried = true;
        else word = (word ?? '') + text[++i];
      } else if (c === '#' && word === null) break;
      else if (/\s/.test(c)) endWord();
      else if (c === ';') end('\n');
      else if (c === '<' && next === '<' && text[i + 2] !== '<') {
        const here = /^<<-?\s*\\?['"]?([\w-]+)['"]?/.exec(text.slice(i, i + 200));
        if (here) {
          heredoc = here[1];
          i += here[0].length - 1;
        }
      } else if (c === '&' && next === '&') { end('&&'); i++; }
      else if (c === '|' && next === '|') { end('||'); i++; }
      else if (c === '|' && !(word ?? '').endsWith('>')) { end('|'); if (next === '&') i++; }
      else if (c === '&' && next !== '>' && !/[<>]$/.test(word ?? '')) end('&');
      else if (c === '(') {
        if (starts()) { open.push('group'); bracket('('); }
        else { open.push('sub'); word = (word ?? '') + c; }
      } else if (c === ')') {
        const top = open.at(-1);
        if (top === 'group') { open.pop(); end(''); bracket(')'); }
        else { if (top === 'sub') open.pop(); word = (word ?? '') + c; }
      } else if (c === '{' && starts() && (next === undefined || /\s/.test(next))) { open.push('brace'); bracket('{'); }
      else if (c === '}' && starts() && open.at(-1) === 'brace') { open.pop(); bracket('}'); }
      else word = (word ?? '') + c;
    }
    if (quote) word += '\n';
    else if (carried) endWord();
    else if (words.length || word !== null || commands.at(-1)?.op === '') end('\n');
  }
  end('\n');
  return commands;
}

const WRAPPERS = ['sudo', 'npx', 'env', 'time', 'then', 'do', 'else', '!'];
const RUNNERS = [['poetry', 'run'], ['uv', 'run'], ['pipenv', 'run'], ['bundle', 'exec']];
const NAMES = {mvnw: 'mvn', gradlew: 'gradle'};
// Options that take a value in the next word, which is not the subcommand.
const WITH_VALUE = new Set(['--prefix', '-w', '--workspace', '-C', '--filter', '--dir', '-n', '--namespace', '--context',
  '--kubeconfig', '--region', '--profile', '-f', '--file']);

function unwrap(words) {
  let i = 0;
  for (;;) {
    if (i < words.length && (WRAPPERS.includes(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]))) i++;
    else if (RUNNERS.some(([a, b]) => words[i] === a && words[i + 1] === b)) i += 2;
    else break;
  }
  if (i >= words.length) return null;
  const path = words[i];
  const base = path.startsWith('@') ? path : path.split(/[/\\]/).at(-1);
  return {name: NAMES[base] ?? base, path, args: words.slice(i + 1)};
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

// Tools that only check: run from an image, one of these can never count as tests or a deploy.
const SCANNERS = new Set(['checkov', 'gitleaks', 'govulncheck', 'grype', 'osv-scanner', 'semgrep', 'syft', 'trivy', 'trufflehog']);
// Options of `docker run` that take no value; any other takes the next word unless it holds "=".
const DOCKER_FLAGS = /^(--(rm|interactive|tty|detach|init|privileged|read-only|quiet|no-healthcheck)|-[itdPq]+)$/;
const basename = reference => reference.split('@')[0].split('/').at(-1).split(':')[0];

/** The tool a command runs for you: `go run tool@version`, or a scanner's image with `docker run`. Else itself. */
function tool(command) {
  const {name, args} = command;
  if (name === 'go' && args[0] === 'run') {
    const i = args.findIndex((a, at) => at > 0 && !a.startsWith('-'));
    const found = i > 0 && args[i].includes('@') ? basename(args[i]) : null;
    return found && SCANNERS.has(found) ? {name: found, args: args.slice(i + 1)} : command;
  }
  if (name !== 'docker' || args[0] !== 'run') return command;
  let i = 1;
  while (i < args.length && args[i].startsWith('-')) i += DOCKER_FLAGS.test(args[i]) || args[i].includes('=') ? 1 : 2;
  const found = i < args.length ? basename(args[i]) : null;
  if (!SCANNERS.has(found)) return command;
  const rest = args.slice(i + 1);
  return {name: found, args: rest[0] === found ? rest.slice(1) : rest};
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
      add('deploy', a === 'publish' || (a === 'npm' && b === 'publish'));
      break;
    case 'mvn': {
      const skipped = args.some(x => /^-D(skipTests|maven\.test\.skip)(=true)?$/.test(x));
      add('build', any('package', 'install'));
      add('tests', !skipped && any('package', 'install', 'test', 'verify'));
      break;
    }
    case 'gradle':
      add('build', any('build'));
      add('tests', any('build', 'test', 'check') && !args.some((x, i) => x === '-x' && args[i + 1] === 'test'));
      break;
    case 'go': add('build', a === 'build'); add('tests', a === 'test' && !args.includes('-list')); break;
    case 'cargo': add('build', a === 'build'); add('tests', a === 'test' && !args.includes('--no-run')); add('dependency-scan', a === 'audit'); add('deploy', a === 'publish'); break;
    case 'dotnet': add('build', a === 'build' || a === 'publish'); add('tests', a === 'test'); break;
    case 'docker':
      add('build', a === 'build' || (a === 'buildx' && b === 'build'));
      add('deploy', a === 'push' || (a === 'compose' && b === 'push') || (a === 'buildx' && args.includes('--push')));
      break;
    case 'gh': add('deploy', a === 'release' && (b === 'create' || b === 'upload')); break;
    case 'twine': add('deploy', a === 'upload'); break;
    case 'poetry': case 'uv': add('deploy', a === 'publish'); break;
    case 'make': add('build', any('build')); add('tests', any('test', 'check')); break;
    case 'python': case 'python3': {
      const module = args[args.indexOf('-m') + 1];
      add('tests', args.includes('-m') && (module === 'pytest' || module === 'unittest'));
      add('deploy', args.includes('-m') && module === 'twine' && args.includes('upload'));
      break;
    }
    case 'node': add('tests', args.includes('--test')); break;
    case 'pytest': add('tests', !args.some(x => x === '--collect-only' || x === '--co')); break;
    case 'jest': case 'vitest': case 'rspec': case 'phpunit': add('tests'); break;
    case 'snyk': add('dependency-scan', a === 'test'); add('container-scan', a === 'container' && b === 'test'); break;
    case 'semgrep': case 'bandit': case 'gosec': case 'sonar-scanner': add('code-scan'); break;
    case 'pip-audit': case 'govulncheck': case 'osv-scanner': add('dependency-scan'); break;
    case 'trivy':
      add('dependency-scan', a === 'fs' || a === 'repo');
      add('container-scan', a === 'image');
      add('infrastructure-scan', a === 'config');
      break;
    case 'gitleaks': case 'trufflehog': case 'detect-secrets': case 'detect-secrets-hook': add('secret-scan'); break;
    case 'grype': add('container-scan'); break;
    case 'checkov': case 'tfsec': case 'terrascan': case 'kics': add('infrastructure-scan'); break;
    case 'syft': add('sbom'); break;
    case 'cosign': add('signing', a === 'sign'); break;
    case 'kubectl': add('deploy', a === 'apply'); break;
    case 'helm': add('deploy', a === 'upgrade' || a === 'install' || a === 'push'); break;
    case 'terraform': case 'tofu': add('deploy', a === 'apply'); break;
    case 'az':
      add('deploy', (a === 'webapp' && b === 'deploy') || (a === 'functionapp' && b === 'deployment') ||
        (a === 'containerapp' && b === 'update'));
      break;
    case 'aws': add('deploy', (a === 'ecs' && b === 'update-service') || (a === 'lambda' && b === 'update-function-code')); break;
    case 'gcloud': add('deploy', (a === 'run' || a === 'app') && (b === 'deploy' || c === 'deploy')); break;
    case 'serverless': add('deploy', a === 'deploy'); break;
    case 'dnscontrol': add('deploy', a === 'push'); break;
    case 'mkdocs': add('deploy', a === 'gh-deploy'); break;
    default: add('sbom', /^(@cyclonedx\/)?cyclonedx/.test(name));
  }
  return kinds;
}

/** Told to pass when there is nothing to run: the files do not show that anything did. */
const mayBeEmpty = ({name, args}, kind) => (['npm', 'yarn', 'pnpm'].includes(name) && args.includes('--if-present')) ||
  (kind === 'tests' && args.some(a => /^--passWithNoTests(=true)?$/.test(a)));

/** A test or scan that reports and passes does not stop the pipeline. */
function quiet({name, args}, kind) {
  const value = flag => {
    const i = args.findIndex(a => a === flag || a.startsWith(`${flag}=`));
    return i < 0 ? null : args[i].includes('=') ? args[i].slice(flag.length + 1) : args[i + 1];
  };
  const has = (...flags) => args.some(a => flags.includes(a.split('=')[0]));
  if (name === 'mvn') return kind === 'tests' && (args.includes('-Dmaven.test.failure.ignore=true') || has('-fn', '--fail-never'));
  if (!kind.endsWith('-scan')) return false;
  if (name === 'trivy') return !Number(value('--exit-code'));
  if (name === 'semgrep') return subcommands(args)[0] !== 'ci' && !has('--error');
  if (name === 'grype') return !has('--fail-on', '-f');
  if (name === 'trufflehog') return !has('--fail');
  if (name === 'detect-secrets') return true;
  if (name === 'sonar-scanner') return !args.includes('-Dsonar.qualitygate.wait=true');
  return has('--soft-fail', '--exit-zero', '-no-fail') || value('--exit-code') === '0';
}

/** The team's own commands: the command itself, or what a shell is given to run, from its first word. */
function named({path, name, args}, matches) {
  const texts = [[path, ...args].join(' ')];
  if (['bash', 'sh', 'pwsh'].includes(name)) texts.push(args.filter((a, i) => i || !a.startsWith('-')).join(' '));
  return matches.some(m => texts.some(t => t === m || t.startsWith(`${m} `)));
}

const OPENERS = ['if', 'while', 'until', 'for', 'case'];
const CLOSERS = ['fi', 'done', 'esac'];
const TESTS = ['if', 'while', 'until', 'elif'];
const DEPTH = 50;
/** How many scripts and Makefiles one may lead to another. */
const DEEPEST = 3;

const exitCode = words => words[1]?.toLowerCase() === '/b' ? words[2] : words[1];
/** An exit that is sure to report a failure; "after" says it follows "||", where the status is a failure. */
const failingExit = (words, after) => words[0] === 'exit' &&
  (/^[1-9]\d*$/.test(exitCode(words) ?? '') || (after && [undefined, '$?', '$LASTEXITCODE', '%errorlevel%'].includes(exitCode(words))));
const isOpener = c => c.pre && (c.words[0] === '(' || c.words[0] === '{');
const isCloser = c => c.pre && (c.words[0] === ')' || c.words[0] === '}');

/** Whether what follows "||" at `i` stops the script: an exit with a failure, or a group that makes one. */
function stops(commands, i) {
  const next = commands[i];
  if (!next) return false;
  if (next.words[0] === 'false' || failingExit(next.words, true)) return !['||', '|', '&'].includes(next.op);
  if (!isOpener(next)) return false;
  let depth = 0;
  for (let j = i; j < commands.length && j < i + 200; j++) {
    const c = commands[j];
    if (isOpener(c)) depth++;
    else if (isCloser(c)) { if (--depth === 0) return false; }
    else if (depth === 1 && !['&&', '||'].includes(commands[j - 1].op) && failingExit(c.words, true)) return true;
  }
  return false;
}

/** Whether the block of "if ! command" is sure to fail the script. */
function handled(commands, i) {
  for (let j = i + 1; j < commands.length && j < i + 50; j++) {
    const words = commands[j].words[0] === 'then' ? commands[j].words.slice(1) : commands[j].words;
    if ([...OPENERS, ...CLOSERS, 'else', 'elif'].includes(words[0])) return false;
    if (!['&&', '||'].includes(commands[j - 1].op) && failingExit(words, false)) return true;
  }
  return false;
}

/** For each command, its statement and what comes before and after it there. */
function chains(commands) {
  const info = commands.map(() => ({}));
  let statement = 0, andBefore = false, orBefore = false;
  commands.forEach((c, i) => {
    Object.assign(info[i], {statement, andBefore, orBefore});
    andBefore ||= c.op === '&&';
    orBefore ||= c.op === '||';
    if (c.op === '\n' || c.op === '&') {
      statement++;
      andBefore = orBefore = false;
    }
  });
  let andAfter = false, rescue = null;
  for (let i = commands.length - 1; i >= 0; i--) {
    if (info[i].statement !== info[i + 1]?.statement) [andAfter, rescue] = [false, null];
    if (commands[i].op === '&&') andAfter = true;
    if (commands[i].op === '||') rescue = i + 1;
    Object.assign(info[i], {andAfter, rescue});
  }
  return info;
}

/**
 * Every command of a script, saying whether it may not run and whether its failure may pass unnoticed. What is
 * not understood (functions, traps, early exits, unknown `set`) leaves the commands conditional, so never met.
 */
function fromScript(script, {pipefail = false, lastOnly = false}, also, from = null) {
  const commands = tokenize(script);
  const info = chains(commands);
  const last = info.at(-1)?.statement;
  const found = [];
  const groups = [];
  let errexit = !lastOnly, off = false, strict = pipefail, depth = 0, exited = false, murky = false, moved = false;

  commands.forEach((part, i) => {
    const {statement, andBefore, orBefore, andAfter, rescue} = info[i];
    const final = statement === last;
    const before = commands[i - 1]?.op;
    if (isOpener(part)) {
      if (groups.length >= DEPTH) murky = true;
      else groups.push({from: found.length, tested: part.pre.some(w => TESTS.includes(w) || w === '!'), before});
      return;
    }
    if (isCloser(part)) {
      const group = groups.pop();
      if (!group) return;
      const mayFail = group.tested || part.op === '&' || (part.op === '|' && !strict) || (part.op === '&&' && !final) ||
        (part.op === '||' && !stops(commands, i + 1));
      const condition = group.before === '||' || (group.before === '&&' && !final);
      if (mayFail || condition)
        for (const f of found.slice(group.from)) Object.assign(f, {mayFail: f.mayFail || mayFail, condition: f.condition || condition});
      return;
    }
    let words = part.words;
    while (['then', 'do', 'else'].includes(words[0])) words = words.slice(1);
    const tested = TESTS.includes(words[0]);
    const inBlock = depth > 0 && !tested;
    if (OPENERS.includes(words[0])) depth++;
    if (CLOSERS.includes(words[0])) depth = Math.max(0, depth - 1);
    if (tested) words = words.slice(1);
    if (words[0] === 'function' || words[0] === 'trap' || words.some(w => w.endsWith('()'))) murky = true;
    if (words[0] === 'exit' || words[0] === 'return') {
      if (!failingExit(words, before === '||')) exited = true;
      return;
    }
    if (words[0] === 'set') {
      for (let j = 1; j < words.length; j++) {
        const flag = /^([-+])([A-Za-z]+)$/.exec(words[j]);
        if (!flag) continue;
        const on = flag[1] === '-';
        const option = flag[2].includes('o') ? words[++j] : null;
        if (flag[2].includes('e') || option === 'errexit') [errexit, off] = [on, !on];
        if (option === 'pipefail') strict = on;
        if (/[^euxvEfo]/.test(flag[2]) || (option && !['errexit', 'pipefail', 'nounset', 'xtrace', 'errtrace'].includes(option)))
          murky = true;
      }
      return;
    }
    const parsed = unwrap(words);
    if (!parsed || ['echo', 'printf', 'write-host', 'write-output'].includes(parsed.name.toLowerCase())) return;
    const negated = words[0] === '!';
    const mayFail = (tested ? !(negated && handled(commands, i)) : negated) || part.op === '&' ||
      (rescue !== null && !stops(commands, rescue)) ||
      (part.op === '|' && !strict) ||
      // With -e a failure before `&&` does not stop the script; without it only the last line's result counts.
      (!final && (lastOnly ? !errexit : andAfter)) ||
      // Someone turned stopping off; what follows is not trusted to stop anything.
      off;
    const condition = inBlock || exited || orBefore || (andBefore && !final);
    const add = (kind, failing, empty = false) => found.push({kind, mayFail: failing, condition: condition || empty, line: part.line});
    const runs = tool(parsed);
    // After a change of folder, a file named here may be another one.
    if (['cd', 'pushd'].includes(parsed.name)) moved = true;
    const inner = from && !moved && from.seen.length < DEEPEST && from.budget.left > 0 ? from.expand(runs, from.dir) : null;
    let shown = [];
    if (inner && !from.seen.includes(inner.key)) {
      from.budget.left--;
      shown = fromScript(inner.script, {lastOnly: inner.lastOnly}, also, {...from, dir: inner.dir, seen: [...from.seen, inner.key]});
    }
    // What the file shows of a kind is believed over what the command is called.
    for (const kind of ofCommand(runs))
      if (!shown.some(f => f.kind === kind)) add(kind, mayFail || quiet(runs, kind), mayBeEmpty(runs, kind));
    for (const f of shown)
      found.push({kind: f.kind, mayFail: f.mayFail || mayFail, condition: f.condition || condition, line: part.line});
    for (const [kind, matches] of Object.entries(also))
      if (named(parsed, matches)) add(kind, mayFail);
  });
  if (murky) for (const f of found) f.condition = true;
  return found;
}

/**
 * Everything a step does, in the order it does it, each with its line in the script. `also` names, by kind, the
 * team's own commands, actions or tasks.
 */
export function occurrencesOf(step, also = {}) {
  const found = [];
  for (const [name, of] of [[step.uses, ofAction], [step.task, ofTask]]) {
    if (!name) continue;
    found.push(...of(name, step.inputs ?? {}));
    const bare = name.split('@')[0];
    for (const [kind, matches] of Object.entries(also))
      if (matches.some(m => m === name || m === bare)) found.push({kind, mayFail: false});
  }
  const dir = step.dir === undefined ? '' : step.dir;
  const read = step.expand && dir !== null ? {expand: step.expand, dir, seen: [], budget: {left: 50}} : null;
  if (step.run) for (const f of fromScript(step.run, step, also, read)) found.push(f);
  return found.map(f => ({condition: false, line: 0, ...f, mayFail: f.mayFail || Boolean(step.mayFail)}));
}

/** What a step does: one answer for each kind, the best of those found. */
export function kindsOf(step, also = {}) {
  const best = new Map();
  const rank = k => (k.mayFail ? 2 : 0) + (k.condition ? 1 : 0);
  for (const {kind, mayFail, condition} of occurrencesOf(step, also))
    if (!best.has(kind) || rank({mayFail, condition}) < rank(best.get(kind))) best.set(kind, {kind, mayFail, condition});
  return [...best.values()];
}
