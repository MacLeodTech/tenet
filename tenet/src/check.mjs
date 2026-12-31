import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripVTControlCharacters} from 'node:util';
import {findPython} from './python.mjs';

const CALM = fileURLToPath(new URL('../node_modules/@finos/calm-cli/dist/index.js', import.meta.url));
const ENFORCE = fileURLToPath(new URL('../../tools/enforce.py', import.meta.url));
const DRIFT = fileURLToPath(new URL('../../tools/drift.py', import.meta.url));

/** Run a program without a shell. Resolves whatever the exit code; `code` is null if it never ran. */
const spawn = (program, args, env) => new Promise(done => execFile(program, args, {maxBuffer: 32 * 1024 * 1024, env},
  (error, stdout, stderr) => done({code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
    stdout, stderr: stderr || error?.message || ''})));

const failure = (source, message) => ({severity: 'error', source, element: null, control: null,
  message: `${source} did not run: ${stripVTControlCharacters(message).trim().split('\n').slice(-3).join(' ').slice(0, 500)}`, file: null, line: null});

export async function withArch(arch, work) {
  const dir = await mkdtemp(join(tmpdir(), 'tenet-'));
  try {
    const file = join(dir, 'design.architecture.json');
    await writeFile(file, JSON.stringify(arch, null, 2));
    return await work(file, dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

/** Turn a CALM path such as /nodes/api/controls/audit/requirements/0/config/x into element and control. */
function locate(arch, path = '') {
  const [list, key, ...rest] = path.split('/').slice(1);
  const controlAt = (holder, domain, index) => holder?.controls?.[domain]?.requirements?.[Number(index)]?.config?.['control-id'] ?? null;
  // Controls of the design as a whole: /controls/<domain>/requirements/<n>/...
  if (list === 'controls') return {element: null, control: controlAt(arch, key, rest[1])};
  const elements = arch[list];
  if (!Array.isArray(elements) || key === undefined) return {element: null, control: null};
  const element = elements.find(e => e?.['unique-id'] === key) ?? elements[Number(key)];
  return {element: element?.['unique-id'] ?? null, control: rest[0] === 'controls' ? controlAt(element, rest[1], rest[3]) : null};
}

/** For a control setting the field name is enough: element and control are reported beside it. */
function describe({message, path}) {
  if (!path) return message;
  const field = path.split('/config/')[1];
  return field ? `${field}: ${message}` : `${message} (${path})`;
}

/**
 * An environment in which calm loads no URL: its allowed hosts come from ~/.calm.json and CALM_ variables, so
 * it gets an empty home and one allowed host, an address it refuses anyway.
 */
function isolated(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CALM_')));
  return {...env, HOME: home, USERPROFILE: home, CALM_ALLOWED_REMOTE_HOSTS: '127.0.0.1'};
}

const NOT_LOADED = /(?:Failed to load document from URL: |Direct URL loading is restricted[^]*?Host )/;

/** In the editor a URL that was not loaded is no fault of the design, but what it holds was not checked. */
function notLoaded(finding) {
  if (!NOT_LOADED.test(finding.message)) return finding;
  const url = /https?:\/\/[^'\s]+|Host '[^']+'/.exec(finding.message)?.[0] ?? 'a URL';
  return {...finding, severity: 'warning',
    message: `not checked here, because the editor loads no URLs (${url}); \`tenet check\` does`};
}

async function validate(arch, file, dir, {urlMap, patternPath, calm, offline}) {
  const map = join(dir, 'url-map.json');
  const out = join(dir, 'validation.json');
  await writeFile(map, JSON.stringify(urlMap));
  // Windows cannot run a script by its shebang line, so Node is named.
  const [program, ...script] = calm.endsWith('.js') ? [process.execPath, calm] : [calm];
  const run = await spawn(program, [...script, 'validate', '-a', file, '-u', map, ...(patternPath ? ['-p', patternPath] : []),
    '--strict', '-f', 'json', '-o', out], offline ? isolated(dir) : undefined);
  let report;
  try {
    report = JSON.parse(await readFile(out, 'utf8'));
  } catch {
    return {findings: [failure('validate', run.stderr || run.stdout)], ran: false};
  }
  const findings = [...report.jsonSchemaValidationOutputs ?? [], ...report.spectralSchemaValidationOutputs ?? []]
    .filter(o => o.severity === 'error' || o.severity === 'warning')
    .map(o => ({severity: o.severity, source: 'validate', ...locate(arch, o.path),
      message: describe(o), file: null, line: null}));
  if (report.hasErrors && !findings.some(f => f.severity === 'error'))
    findings.push({severity: 'error', source: 'validate', element: null, control: null,
      message: 'calm validate reported errors', file: null, line: null});
  return {findings: offline ? findings.map(notLoaded) : findings, ran: true};
}

async function enforce(file, args, python) {
  const run = await spawn(python, ['-X', 'utf8', '-B', ENFORCE, '--arch', file, '--json', ...args]);
  try {
    if (run.code !== 0 && run.code !== 1) throw new Error();
    return {findings: JSON.parse(run.stdout), ran: true};
  } catch {
    return {findings: [failure('enforce', run.stderr)], ran: false};
  }
}

/** Checks that need only the design: CALM schema, control configs, pattern and required network paths. */
export function checkDesign(arch, {urlMap, patternPath, offline, calm = process.env.CALM || CALM, python = findPython()}) {
  return withArch(arch, async (file, dir) => {
    const results = await Promise.all([
      validate(arch, file, dir, {urlMap, patternPath, calm, offline}),
      enforce(file, ['--model-only'], python),
    ]);
    return {findings: results.flatMap(r => r.findings), ran: results.every(r => r.ran)};
  });
}

/** Every check in tools/enforce.py, against a repository. */
export function checkRepo(arch, {repo, compose, tfshow, kubernetes, python = findPython()}) {
  return withArch(arch, file => enforce(file,
    ['--repo', repo, ...(compose ? ['--compose', compose] : []), ...(tfshow ? ['--tfshow', tfshow] : []),
    ...(kubernetes ? ['--kubernetes', kubernetes] : [])], python));
}

/**
 * How a Compose file, Terraform plan or Kubernetes manifests differ from the design, plus the controls' checks of that file.
 * Throws if the file cannot be compared, so an empty or wrong file never reads as "no differences".
 */
export function checkDeployment(arch, {kind, path, tfDir, python = findPython()}) {
  return withArch(arch, async file => {
    const drift = await spawn(python, ['-X', 'utf8', '-B', DRIFT, '--arch', file, '--json', `--${kind}`, path,
      ...(tfDir ? ['--tf-dir', tfDir] : [])]);
    if (drift.code === 2) throw new Error(drift.stderr.trim());
    let differences;
    try {
      if (drift.code !== 0 && drift.code !== 1) throw new Error();
      differences = JSON.parse(drift.stdout);
    } catch {
      return {findings: [failure('drift', drift.stderr)], ran: false};
    }
    const checks = await enforce(file, ['--only', kind, '--repo', dirname(path),
      {compose: '--compose', terraform: '--tfshow', kubernetes: '--kubernetes'}[kind], path, ...(tfDir ? ['--tf-dir', tfDir] : [])], python);
    return {findings: [...differences, ...checks.findings], ran: checks.ran};
  });
}
