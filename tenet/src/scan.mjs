import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {basename, dirname, join, relative, resolve, sep} from 'node:path';
import {parse} from 'yaml';
import {git} from './fetch.mjs';
import {controlIds} from './diagram.mjs';
import {libraryFor} from './pipeline.mjs';
import {unusable} from './accepted.mjs';
import {cleaner, secretValues} from './redact.mjs';
import {gitleaks} from './gitleaks.mjs';
import {isLink} from './write.mjs';
import {convert} from './yaml-to-calm.mjs';

const MAX_BYTES = 500_000;
/** Extensions of data and settings, as opposed to source code. */
const DATA = '(json|ya?ml|toml|ini|txt|conf|cfg|properties|xml|env|csv|pass)';
const COPY = '(\\.(bak|old|orig))?';
/** Source code is scanned even when its name sounds like a secret. Env files are not: frameworks write secrets to them. */
const SOURCE = /\.(py|go|js|mjs|cjs|jsx|ts|tsx|java|kt|rs|rb|php|cs|c|cpp|h|swift|scala)$/;
/** Designs and what a scan writes: no evidence of what is built. */
const OWN = [/\.tenet\.ya?ml$/, /\.architecture\.json$/, /\.svg$/, /^scan-findings\.json$/, /^discover\.json$/];
/** Names of files that hold secrets whatever their extension says. */
const SECRET_FILE = [new RegExp(`\\.(pem|key|pfx|p12|p8|jks|keystore|kdbx|ppk|gpg|asc|tfvars|tfplan)${COPY}$`),
  /\.tfvars\.json$/, /\.tfstate/, /_(rsa|dsa|ecdsa|ed25519)$/,
  new RegExp(`^(\\.npmrc|\\.netrc|_netrc|\\.pgpass|\\.git-credentials|\\.htpasswd|\\.pypirc|\\.yarnrc\\.yml|\\.dockercfg|\\.my\\.cnf|\\.s3cfg|kubeconfig)${COPY}$`),
  new RegExp(`(^|[-_.])(secrets?|credentials?|passwords?)([-_.][\\w-]+)*\\.${DATA}${COPY}$`), /^(secrets?|credentials?)$/,
  /^\.vault_pass/, /^client_secret.*\.json$/, /^firebase-adminsdk.*\.json$/, /service[-_]?account(?!.*schema).*\.json$/];
/** Names that mean a secret unless the file is source code. */
const UNLESS_SOURCE = [/^id_(rsa|dsa|ecdsa|ed25519)/, /^tfplan/];
/** Env files in any language, apart from type declarations. */
const ENV_FILE = [/^\.env(rc)?(\.|$)/, /\.env(\.|$)/];
/** Folders that hold secrets, matched on the whole path. */
const SECRET_PATH = [/(^|\/)(\.git|\.env|\.aws|\.ssh|\.kube|\.gnupg)\//, /(^|\/)\.docker\/config\.json$/,
  // In a folder of secrets, a file with no extension or a data extension is one; source code there is not.
  new RegExp(`(^|/)\\.?secrets/(.*/)?(?!(dockerfile|makefile|jenkinsfile|readme)$)([^./]+|[^/]+\\.${DATA}${COPY})$`)];

function secretByName(file) {
  const path = file.toLowerCase();
  const name = basename(path);
  return SECRET_FILE.some(p => p.test(name)) || SECRET_PATH.some(p => p.test(path)) ||
    !SOURCE.test(name) && UNLESS_SOURCE.some(p => p.test(name)) ||
    !name.endsWith('.d.ts') && ENV_FILE.some(p => p.test(name));
}

/**
 * The files a scan may read: tracked by Git, ordinary, small, text, not secret, and inside the repository.
 * The script decides this, not the model. Every tracked file it leaves out is named, apart from designs,
 * so nothing is mistaken for read.
 */
export async function scanFiles(repo) {
  let listed;
  try {
    listed = await git(repo, 'ls-files', '-z', '-s');
  } catch (error) {
    throw new Error(`${repo} is not a git repository that can be listed: ${error.message}`);
  }
  const root = realpathSync(repo);
  const files = new Set();
  const skipped = new Map();
  const withheld = new Set();
  for (const entry of listed.split('\0').filter(Boolean)) {
    const file = entry.slice(entry.indexOf('\t') + 1);
    if (OWN.some(pattern => pattern.test(basename(file).toLowerCase()))) continue;
    if (secretByName(file)) {
      withheld.add(file);
      continue;
    }
    const why = leftOut(root, entry.slice(0, 6), file);
    if (why) skipped.set(file, why);
    else files.add(file);
  }
  const {scanner, hits} = await gitleaks(root, [...files]);
  const textOf = file => readFileSync(join(root, file), 'utf8');
  // Values to hide wherever they are printed, from the flagged files too.
  const hidden = [...[...files].flatMap(file => secretValues(textOf(file))),
    ...hits.flatMap(hit => hit.secret.split('\n').map(part => part.trim())).filter(value => value.length >= 6)];
  const secrets = hits.map(({file, line, rule}) => ({file, line, rule}));
  for (const {file} of secrets) files.delete(file);
  return {shown: {files: [...files], skipped: [...skipped].map(([file, why]) => ({file, why})),
    withheld: [...withheld].map(file => ({file})), secrets, secretScanner: scanner}, hidden};
}

/** Why a tracked file that is not a secret cannot be read, or null. */
function leftOut(root, mode, file) {
  if (mode === '120000') return 'a link';
  if (mode === '160000') return 'a submodule';
  const path = join(root, file);
  // Git's index is a file like any other and can name a path outside the repository.
  if (relative(root, path).split(sep)[0] === '..') return 'outside the repository';
  const stat = lstatSync(path, {throwIfNoEntry: false});
  // A folder can have been swapped for a link since it was committed.
  if (!stat?.isFile() || realpathSync(path) !== path)
    return file.includes('\ufffd') ? 'name is not UTF-8' : 'missing, or behind a link';
  return stat.size > MAX_BYTES ? `over ${MAX_BYTES / 1000} KB` : unreadable(path);
}

function unreadable(path) {
  try {
    return readFileSync(path).subarray(0, 8000).includes(0) ? 'not text' : null;
  } catch {
    return 'cannot be opened';
  }
}

/** What the skill writes beside the design. A link there would send the writing elsewhere. */
const WRITTEN = ['as-built.tenet.yaml', 'scan-findings.json', 'as-built.diff.svg'];

/** What the model is given: the files it may read, the ids to reuse and the controls to look for. */
export async function scanContext(design, {repo = '.', library = [], locked = false} = {}) {
  const link = WRITTEN.map(name => join(dirname(design), name)).find(isLink);
  if (link) throw new Error(`${link} is a link; remove it before scanning, the scan writes that file`);
  const text = readFileSync(design, 'utf8');
  const {lib} = await libraryFor(design, text, {library, locked});
  const {arch} = convert(text, lib);
  const describe = (element, holder) => controlIds(holder).map(control => ({element, control,
    description: Object.values(holder.controls).flatMap(domain => domain.requirements)
      .find(r => r.config?.['control-id'] === control).config.description ?? ''}));
  const parts = [...arch.nodes, ...arch.relationships];
  // Containment is written on the node, so its relationship has no id anyone needs to reuse.
  const ids = parts.filter(p => !p['relationship-type']?.['composed-of']).map(p => p['unique-id']).filter(Boolean);
  return {...(await scanFiles(repo)).shown, ids,
    controls: [...describe(null, arch), ...parts.flatMap(p => describe(p['unique-id'], p))]};
}

class Malformed extends Error {}

/** One entry of the model's findings file, or an error naming the field. */
function claim(entry, i) {
  const at = field => `findings[${i}]${field ? `.${field}` : ''}`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Malformed(`${at()} must be a map`);
  const need = (ok, field, what) => {
    if (!ok) throw new Malformed(`${at(field)} ${what}`);
  };
  const {element = null, control = null, message, file, line, quote, status, issue = null} = entry;
  need(status === 'gap' || status === 'no-evidence', 'status', 'must be "gap" or "no-evidence"');
  need(typeof message === 'string' && message.trim(), 'message', 'must be text');
  need(element === null || typeof element === 'string', 'element', 'must be an id or null');
  need(control === null || typeof control === 'string', 'control', 'must be a control id or null');
  need(issue === null || typeof issue === 'string', 'issue', 'must be text');
  if (status === 'gap') {
    need(typeof file === 'string' && file, 'file', 'must be a path');
    need(Number.isInteger(line) && line > 0, 'line', 'must be a line number');
    need(typeof quote === 'string' && quote.trim(), 'quote', 'must be the text found on that line');
  }
  return {element, control, message, file, line, quote, status, issue};
}

/** Whether the quoted text really is at that place. Each line of it is a whole line, or a long enough part of one. */
export function quoted(lines, {line, quote}) {
  return quote.trim().split('\n').map(part => part.trim()).every((part, i) => {
    const there = lines[line - 1 + i];
    return there !== undefined && (there.trim() === part || (part.length >= 8 && there.includes(part)));
  });
}

/** An acceptance is for one whole line as it stands, so any change to the line ends it. */
const covers = (entry, claim, lines) => entry.file === claim.file && entry.control === (claim.control ?? 'none') &&
  !claim.quote.trim().includes('\n') && entry.quote.trim() === lines[claim.line - 1]?.trim();

/** The design's "accepted" list: places a reviewer has agreed to live with. */
function acceptances(design) {
  if (!design) return [];
  let list;
  try {
    list = parse(readFileSync(design, 'utf8'))?.accepted ?? [];
  } catch (error) {
    throw new Error(`${design} cannot be read: ${error.message}`);
  }
  if (!Array.isArray(list)) throw new Error(`${design}: "accepted" must be a list`);
  return list;
}

const note = (clean, severity, message) =>
  ({severity, source: 'scan', element: null, control: null, message: clean(message), file: null, line: null});

/** The model's file: a list of findings, or a map that also says which files were read. */
function contents(findingsFile) {
  let data;
  try {
    data = JSON.parse(readFileSync(findingsFile, 'utf8'));
  } catch {
    throw new Malformed(`${findingsFile} is not JSON`);
  }
  if (Array.isArray(data)) return {read: null, entries: data};
  if (!Array.isArray(data?.findings)) throw new Malformed(`${findingsFile} must hold a list of findings`);
  const {read = null} = data;
  if (read !== null && !(Array.isArray(read) && read.every(file => typeof file === 'string')))
    throw new Malformed(`${findingsFile}: "read" must be a list of paths`);
  return {read, entries: data.findings};
}

/** A path as Git lists it, however it was written. */
const listedName = (repo, file) => relative(resolve(repo), resolve(repo, file)).split(sep).join('/');

/** How much of what could be read was read, by the scanner's own account. Null when it gave none. */
function coverageOf(listed, read, repo, clean) {
  if (!read) return null;
  const opened = new Set(read.map(file => listedName(repo, file)));
  const folders = new Map();
  for (const file of listed.filter(f => !opened.has(f))) folders.set(dirname(file), (folders.get(dirname(file)) ?? 0) + 1);
  const unread = [...folders].map(([folder, files]) => ({folder: clean(folder), files}))
    .sort((a, b) => b.files - a.files || a.folder.localeCompare(b.folder));
  return {listed: listed.length, read: listed.filter(f => opened.has(f)).length, unread};
}

/** Findings that are one problem in several places: the same issue (or message), control, severity and approval. */
function group(findings) {
  const groups = new Map();
  for (const f of findings) {
    const name = f.issue?.trim() || f.message;
    // With no place to tell them apart, findings about different parts stay apart.
    const key = JSON.stringify([f.severity, f.control, name.trim().toLowerCase(), f.approval ?? '', f.file ? '' : [f.element, f.said]]);
    if (!groups.has(key)) groups.set(key, {severity: f.severity, control: f.control, issue: name, places: [], findings: []});
    const g = groups.get(key);
    g.findings.push(f);
    if (f.file) g.places.push(`${f.file}:${f.line}`);
  }
  return [...groups.values()];
}

/** One line for each problem, naming every place it was found and anything said differently there. */
export const collapse = groups => groups.map(({findings}) => {
  const [first, ...others] = findings;
  if (!others.length) return first;
  const element = [...new Set(findings.map(f => f.element).filter(Boolean))].join(', ') || null;
  const also = others.filter(f => f.file).map(f => `${f.file}:${f.line}` +
    (f.said === first.said ? '' : ` — ${f.said}`));
  return {...first, element, message: also.length ? `${first.message} (also at ${also.join(', ')})` : first.message};
});

/** Keep only the findings whose evidence is real. None of them is ever an error. */
export async function scanVerify(findingsFile, {repo = '.', design} = {}) {
  const {read, entries} = contents(findingsFile);
  const claims = entries.map(claim).map(c => c.status === 'gap' ? {...c, file: listedName(repo, c.file)} : c);
  const {shown: {files: listed, skipped, withheld, secrets, secretScanner}, hidden} = await scanFiles(repo);
  const textOf = file => readFileSync(join(repo, file), 'utf8');
  const clean = cleaner(hidden);
  const flagged = new Set(secrets.map(secret => secret.file));
  const allowed = new Set(listed);
  const linesOf = file => textOf(file).split(/\r?\n/);
  const notes = [];
  const accepted = [];
  for (const [i, entry] of acceptances(design).entries()) {
    const why = unusable(entry);
    if (why) notes.push(note(clean, 'warning', `acceptance ignored (entry ${i + 1}): ${why}`));
    else accepted.push(entry);
  }
  const today = new Date().toLocaleDateString('en-CA');
  const used = new Set();
  const findings = [];
  const rejected = [];
  for (const c of claims) {
    const gap = c.status === 'gap';
    const lines = gap && allowed.has(c.file) ? linesOf(c.file) : null;
    if (gap && !(lines && quoted(lines, c))) {
      rejected.push({file: clean(c.file), line: c.line, why: lines ? 'the quote is not on that line'
        : flagged.has(c.file) ? 'the file holds a secret, so the scan may not read it' : 'not a file the scan may read'});
      continue;
    }
    // A quote can be part of a hidden value, which replacing the whole value would not catch.
    const secret = gap && lines.slice(c.line - 1, c.line - 1 + c.quote.trim().split('\n').length)
      .some(line => hidden.some(value => line.includes(value)));
    const matching = gap ? accepted.filter(a => covers(a, c, lines)) : [];
    matching.forEach(a => used.add(a));
    const current = matching.find(a => a.expires >= today);
    const why = current ? ` (accepted by ${current['approved-by']} until ${current.expires}: ${current.reason})`
      : matching.length ? ` (acceptance expired on ${matching[0].expires})` : '';
    findings.push({severity: gap && !current ? 'warning' : 'info', source: 'scan',
      element: c.element && clean(c.element), control: c.control && clean(c.control),
      said: clean(c.message), message: clean(c.message) + (gap ? ` — "${secret ? '[redacted]' : clean(c.quote.trim()).slice(0, 200)}"` : '') + clean(why),
      file: gap ? c.file : null, line: gap ? c.line : null, issue: c.issue && clean(c.issue), approval: clean(why)});
  }
  const dropped = claims.length - findings.length;
  for (const a of accepted.filter(a => !used.has(a))) {
    const expired = a.expires < today;
    notes.push(note(clean, expired ? 'warning' : 'info',
      `acceptance of "${a.quote}" in ${a.file} by ${a['approved-by']} ${expired ? `expired on ${a.expires}` : 'covers no finding'}`));
  }
  for (const {file, line, rule} of secrets) {
    const message = `secret found by gitleaks (${clean(rule)})`;
    findings.push({severity: 'warning', source: 'scan', element: null, control: null, said: message, message,
      file: clean(file), line, issue: message, approval: ''});
  }
  // A message carries its own quote, so only a shared "issue" or an identical message joins two places.
  const groups = group([...findings, ...notes]);
  return {findings: [...findings, ...notes], groups, coverage: coverageOf(listed, read, repo, clean),
    skipped: skipped.map(s => ({file: clean(s.file), why: s.why})),
    withheld: withheld.map(w => ({file: clean(w.file)})),
    secrets: secrets.map(s => ({...s, file: clean(s.file)})), secretScanner, rejected, dropped};
}
