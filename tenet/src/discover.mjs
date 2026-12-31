import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {outputsFor, run, writeArch, writeSvg} from './pipeline.mjs';
import {findPython} from './python.mjs';
import {cleaner} from './redact.mjs';
import {quoted, scanFiles} from './scan.mjs';
import {isLink} from './write.mjs';
import {terminal} from './text.mjs';

const DISCOVER = fileURLToPath(new URL('../../tools/discover.py', import.meta.url));

/** What tools/discover.py finds in these files of a repository. Throws with its message if it cannot. */
async function found(repo, files, {tfshow, manifests, arm, cloudformation = [], claims = [], python, timeout}) {
  const scratch = mkdtempSync(join(tmpdir(), 'tenet-discover-'));
  try {
    const list = join(scratch, 'files.json');
    const added = join(scratch, 'claims.json');
    writeFileSync(list, JSON.stringify([...files].sort()));
    writeFileSync(added, JSON.stringify(claims));
    return await new Promise((done, fail) => execFile(python,
      ['-X', 'utf8', '-B', DISCOVER, '--repo', repo, '--files', list, '--add', added,
        ...(tfshow ? ['--tfshow', resolve(tfshow)] : []), ...(manifests ? ['--manifests', resolve(manifests)] : []),
        ...(arm ? ['--arm', resolve(arm)] : []),
        ...cloudformation.flatMap(file => ['--cloudformation', resolve(file)])],
      {maxBuffer: 64 * 1024 * 1024, timeout, killSignal: 'SIGKILL'}, (error, stdout, stderr) =>
        // Exit 2 carries a message written to be shown. A crash does not: its text can quote a file.
        error ? fail(new Error(error.killed ? `reading the files took longer than ${Math.ceil(timeout / 1000)} seconds, so it was stopped`
          : error.code === 2 ? stderr.trim() : `tools/discover.py failed (${error.code})`)) : done(JSON.parse(stdout))));
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
}

const sha256 = text => createHash('sha256').update(text).digest('hex');
const PROTOCOLS = ['HTTP', 'HTTPS', 'FTP', 'SFTP', 'JDBC', 'WebSocket', 'SocketIO', 'LDAP', 'AMQP', 'TLS', 'mTLS', 'TCP'];
const TYPES = ['actor', 'service', 'database', 'system', 'network', 'ldap', 'webclient', 'data-asset', 'ecosystem'];
const ID = /^[a-z][a-z0-9-]*$/;
/** A setting given as a reference to a value kept elsewhere, such as `secret_id = var.name`: there is nothing to hide. */
const REFERENCE = /(?<=[:=]\s*)(?:(?:var|local|module|data)\.[\w.[\]"-]+|process\.env\.\w+|os\.environ\[[^\]]+\]|\$\{[\w.]+\})(?=[\s,;]*$)/;
const RESERVED = ['system', 'user', 'true', 'false', 'null', 'yes', 'no', 'on', 'off'];

/** The text of the `count` lines from `line` of a file. */
const linesAt = (repo, file, line, count) => readFileSync(join(repo, file), 'utf8').split(/\r?\n/).slice(line - 1, line - 1 + count);

/**
 * Whether what an earlier claim quoted is still there. The record keeps a digest of those lines, not their text. A
 * claim from a record without one is kept.
 */
const still = (repo, readable, c) => readable.has(c.file) &&
  (!c.seen || sha256(linesAt(repo, c.file, c.line, c.lines).join('\n')) === c.seen);

/**
 * The agent's claims whose evidence holds: the quoted text is on that line of a file it could read, and it shows
 * nothing secret. Text the agent wrote is cleaned before it is shown.
 */
function checked(additions, ids, repo, files, hidden) {
  let data;
  try {
    data = JSON.parse(readFileSync(additions, 'utf8'));
  } catch {
    throw new Error(`${additions} is not JSON`);
  }
  const {add = [], doubt = []} = data ?? {};
  if (!Array.isArray(add) || !Array.isArray(doubt)) throw new Error(`${additions}: "add" and "doubt" must be lists`);
  const clean = cleaner(hidden);
  const readable = new Set(files);
  const unproven = c => {
    if (!c || typeof c !== 'object') return 'not a map';
    if (!readable.has(c.file)) return 'not a file that may be read';
    if (!Number.isInteger(c.line) || typeof c.quote !== 'string' || !c.quote.trim()) return 'no line and quote';
    const lines = readFileSync(join(repo, c.file), 'utf8').split(/\r?\n/);
    if (!quoted(lines, c)) return 'the quote is not on that line';
    const span = lines.slice(c.line - 1, c.line - 1 + c.quote.trim().split('\n').length);
    // Values known from elsewhere in the repository, and anything on the line itself that reads as one.
    const secret = line => hidden.some(value => line.includes(value)) ||
      !REFERENCE.test(line) && clean(line).includes('[redacted]');
    return span.some(secret) ? 'the line holds a secret' : null;
  };
  const known = new Set(ids);
  const wrong = c => {
    if (c.kind === 'part')
      return ID.test(c.id) && !RESERVED.includes(c.id) && TYPES.includes(c.type) ? null : 'not an id and a part type';
    if (c.kind !== 'link') return 'neither a part nor a link';
    if (!PROTOCOLS.includes(c.protocol)) return 'not a protocol';
    return known.has(c.from) && known.has(c.to) ? null : 'no part by that id';
  };
  const accepted = [];
  const rejected = [];
  const proof = c => {
    const count = c.quote.trim().split('\n').length;
    return {file: c.file, line: c.line, lines: count, seen: sha256(linesAt(repo, c.file, c.line, count).join('\n'))};
  };
  // Parts first: a link may name one added beside it, but not one that was refused.
  const isPart = ([, c]) => c?.kind === 'part';
  const claims = [...add.entries()];
  for (const [i, c] of [...claims.filter(isPart), ...claims.filter(e => !isPart(e))]) {
    const why = unproven(c) ?? wrong(c);
    if (!why && c.kind === 'part') known.add(c.id);
    if (why) rejected.push(`add[${i}] ${clean(String(c?.file ?? ''))}:${Number(c?.line) || '?'}: ${why}`);
    // Only these fields go on: nothing else the agent wrote reaches the design.
    else accepted.push(c.kind === 'part' ? {kind: 'part', id: c.id, type: c.type, ...proof(c)}
      : {kind: 'link', from: c.from, to: c.to, protocol: c.protocol, ...proof(c)});
  }
  const doubts = doubt.filter(d => !unproven(d) && ids.includes(d.id))
    .map(d => `${d.id}: ${clean(String(d.reason))} (${d.file}:${d.line})`);
  return {accepted, rejected, doubts, total: add.length, lost: doubt.length - doubts.length};
}

/** The earlier run's record, if the design is still as discover wrote it. */
function earlier(out, evidence, tfshow, manifests, arm, cloudformation) {
  if (!existsSync(out) || !existsSync(evidence)) throw new Error(`run tenet discover first: ${out} and ${evidence} are needed`);
  if (isLink(out) || isLink(evidence)) throw new Error(`${out} or ${evidence} is a link; remove it first`);
  const record = JSON.parse(readFileSync(evidence, 'utf8'));
  if (record.design !== sha256(readFileSync(out, 'utf8')))
    throw new Error(`${out} has been edited since discover wrote it, so it is left alone; add by hand, or draft anew with --out`);
  if (record.plan !== Boolean(tfshow)) throw new Error(`give --tfshow as on the first run: it was ${record.plan ? '' : 'not '}used`);
  if (Boolean(record.manifests) !== Boolean(manifests))
    throw new Error(`give --manifests as on the first run: it was ${record.manifests ? '' : 'not '}used`);
  if (Boolean(record.arm) !== Boolean(arm)) throw new Error(`give --arm as on the first run: it was ${record.arm ? '' : 'not '}used`);
  if (Boolean(record.cloudformation) !== cloudformation.length > 0)
    throw new Error(`give --cloudformation as on the first run: it was ${record.cloudformation ? '' : 'not '}used`);
  return record;
}

/** Everything left unread, each with why. */
const unreadList = (shown, unread) => [
  ...shown.withheld.map(w => `${w.file} (holds secrets by its name)`),
  ...[...new Set(shown.secrets.map(s => s.file))].map(file => `${file} (gitleaks found a secret)`),
  ...shown.skipped.map(s => `${s.file} (${s.why})`),
  ...unread.map(([file, why]) => `${file} (${why})`)];

/**
 * `tenet discover`: a draft design, its diagram and discover.json beside it. The design is a person's from the
 * first edit, so only one still as discover wrote it is written again, to take in the agent's checked claims.
 */
export async function discover({repo = '.', tfshow, manifests, arm, cloudformation = [], out = 'draft.tenet.yaml', add} = {}, {python = findPython(), timeout = 120000} = {}) {
  const evidence = join(dirname(out), 'discover.json');
  const record = add ? earlier(out, evidence, tfshow, manifests, arm, cloudformation) : null;
  const taken = !add && [out, evidence, outputsFor(out).svg, outputsFor(out).json].find(existsSync);
  if (taken) throw new Error(`${taken} already exists; move it, or name another design with --out in another folder`);
  const {shown, hidden} = await scanFiles(repo);
  const readable = new Set(shown.files);
  const claims = (record?.claims ?? []).filter(c => still(repo, readable, c));
  const stale = (record?.claims ?? []).filter(c => !claims.includes(c));
  let report;
  if (add) {
    report = checked(add, record.items.filter(i => i.kind === 'part').map(i => i.id), repo, shown.files, hidden);
    const seen = new Set(claims.map(c => JSON.stringify(c)));
    claims.push(...report.accepted.filter(c => !seen.has(JSON.stringify(c))));
  }
  const {yaml, items, unread} = await found(repo, shown.files, {tfshow, manifests, arm, cloudformation, claims, python, timeout});
  writeFileSync(out, yaml, {flag: add ? 'w' : 'wx'});
  writeFileSync(evidence, `${JSON.stringify({design: sha256(yaml), plan: Boolean(tfshow), manifests: Boolean(manifests), arm: Boolean(arm), cloudformation: cloudformation.length > 0, items, claims}, null, 2)}\n`,
    {flag: add ? 'w' : 'wx'});
  const result = await run(out);
  writeArch(out, result.arch);
  writeSvg(out, result.svg);

  const count = (kind, certainty) => items.filter(i => i.kind === kind && i.certainty === certainty).length;
  console.log(`Wrote ${out}: ${count('part', 'fact')} parts and ${count('link', 'fact')} connections. ` +
    `${count('part', 'guess')} parts and ${count('link', 'guess')} connections are guesses, left as comments.`);
  console.log(`Where each came from: ${evidence}`);
  if (report) {
    console.log(`Dropped ${report.rejected.length} of ${report.total} claims, ${report.lost} doubts.`);
    for (const c of stale) console.log(terminal(`Dropped an earlier claim: ${c.file}:${c.line} no longer says what it did`));
    for (const line of report.rejected) console.log(`  ${terminal(line)}`);
    if (report.doubts.length) console.log(`Doubted, and left in for you to decide:\n${report.doubts.map(d => `  ${terminal(d)}`).join('\n')}`);
  }
  const left = unreadList(shown, unread);
  if (left.length) console.log(`Not read:\n${left.map(l => `  ${terminal(l)}`).join('\n')}`);
  if (!shown.secretScanner.used) console.log(`gitleaks: ${shown.secretScanner.why}, so only file names were checked for secrets.`);
  return result.ran ? 0 : 2;
}
