/** What a Terraform plan states of the parts' addresses and ports, written beside the design. */
import {execFile} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {basename, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse, stringify} from 'yaml';
import {readAddresses, readTyped, refused} from './addresses.mjs';
import {readSide} from './approved.mjs';
import {checkDeployment, withArch} from './check.mjs';
import {outputsFor} from './pipeline.mjs';
import {findPython} from './python.mjs';
import {writeOwn} from './write.mjs';
import {onlyEnvironment, zonesOf} from './zones.mjs';

const FOUND = fileURLToPath(new URL('../../tools/found.py', import.meta.url));
const HEADER = '# Written by tenet from Terraform.';

const read = (arch, plan, python) => withArch(arch, file => new Promise((done, fail) => execFile(python,
  ['-X', 'utf8', '-B', FOUND, '--arch', file, '--tfshow', plan], {maxBuffer: 32 * 1024 * 1024}, (error, stdout, stderr) =>
    // Exit 2 carries a message written to be shown. A crash does not: its text can quote the plan.
    error ? fail(new Error(error.code === 2 ? stderr.trim() : `tools/found.py failed (${error.code})`)) : done(JSON.parse(stdout)))));

const runtimeOf = node => [node.metadata ?? []].flat().find(m => m?.runtime)?.runtime;

/**
 * Parts whose resource a part of another environment names too. One plan cannot say which environment it is,
 * so without being told, neither is filled.
 */
function ambiguous(arch, resources) {
  const model = zonesOf(arch);
  const named = new Map();
  for (const node of arch.nodes) {
    const environment = model?.places[node['unique-id']]?.environment;
    if (!environment) continue;
    // The resources a name stands for, not the name: "db" and "db[0]" may be one.
    const written = [runtimeOf(node)?.['terraform-address'] ?? []].flat();
    for (const address of new Set([...written, ...resources[node['unique-id']] ?? []]))
      named.set(address, [...named.get(address) ?? [], {id: node['unique-id'], environment}]);
  }
  return new Set([...named.values()].filter(list => new Set(list.map(p => p.environment)).size > 1).flatMap(list => list.map(p => p.id)));
}

/** The protocols the connections of a design use to reach each part. */
function received(arch) {
  const protocols = new Map();
  for (const {protocol, 'relationship-type': type} of arch.relationships ?? [])
    for (const to of type.connects ? [type.connects.destination.node] : [type.interacts?.nodes ?? []].flat())
      protocols.set(to, (protocols.get(to) ?? new Set()).add(typeof protocol === 'string' ? protocol : ''));
  return protocols;
}

const one = list => list.length === 1 ? list[0] : list;

/** One part's entry: only values tenet would accept if typed. */
function entry(part, values, protocols, missing) {
  const out = {};
  for (const key of ['address', 'sends-from']) {
    if (!values[key]) continue;
    const why = values[key].map(refused).find(Boolean);
    if (why) missing(part, key, why);
    else Object.assign(out, {[key]: one(values[key]), [`${key}-source`]: values[`${key}-source`]});
  }
  if (values.port) {
    const mine = [...protocols.get(part) ?? []];
    if (mine.length !== 1 || !mine[0]) missing(part, 'port', mine.length > 1 ? `it receives ${mine.length} protocols, so the port's is not known` : 'no connection states the protocol it receives');
    else if (values.port.length > 1) missing(part, 'port', `it has ${values.port.length} ports (${values.port.join(', ')}) for one protocol`);
    else Object.assign(out, {ports: {[mine[0]]: values.port[0]}, 'port-source': values['port-source']});
  }
  return Object.keys(out).length ? out : null;
}

const ours = path => !existsSync(path) || readFileSync(path, 'utf8').startsWith(HEADER);

export async function findAddresses(file, {tfshow, environment, check = false, library = [], locked = false, python = findPython()}) {
  const {arch} = await readSide(file, {library, locked});
  const path = outputsFor(file).found;
  if (!ours(path)) throw new Error(`${basename(path)} was not written by tenet, so it was left alone; rename it`);
  const seen = environment === undefined ? arch : onlyEnvironment(arch, environment);
  const plan = resolve(tfshow);
  const {parts, unfilled, resources} = await read(seen, plan, python);
  const {findings} = await checkDeployment(seen, {kind: 'terraform', path: plan, python});
  const undesigned = findings.filter(f => f.source === 'drift' && /is given access to .* but the design has no connection/.test(f.message)).map(f => f.message);
  // Saying nothing would read as "there are none". The crash's own text can quote the plan, so it is not repeated.
  if (findings.some(f => f.source === 'drift' && f.message.startsWith('drift did not run')))
    undesigned.push('The plan could not be compared with the design: connections the code has and the design does not were not looked for.');

  const places = zonesOf(arch)?.places;
  // With an environment only its parts are read and replaced; a part of another, or of none, is left as it was.
  const replaced = id => environment === undefined || places?.[id]?.environment === environment;
  const shared = environment === undefined ? ambiguous(arch, resources) : new Set();
  const protocols = received(arch);
  const missing = (part, value, why) => unfilled.push({part, value, why});
  // Only what is still a part: an entry for one now removed, or now a group of parts, goes.
  const ids = new Set(arch.nodes.map(node => node['unique-id']).filter(id => !places || places[id]));
  // A mistake in the typed file is said before anything is written.
  readTyped(file, arch);
  let before = {};
  try {
    if (existsSync(path)) before = parse(readFileSync(path, 'utf8'))?.parts ?? {};
  } catch (error) {
    // --check only has to say the file is not what the plan gives; a run that writes would lose the other environments.
    if (!check) throw error;
  }
  const next = new Map(Object.entries(before).filter(([id]) => ids.has(id) && !replaced(id)));
  for (const id of shared) missing(id, 'address', 'parts of more than one environment name its resource; run with --environment');
  for (const [id, values] of Object.entries(parts)) {
    if (!replaced(id) || shared.has(id)) continue;
    const written = entry(id, values, protocols, missing);
    if (written) next.set(id, written);
  }
  const sorted = Object.fromEntries([...next].sort(([a], [b]) => a < b ? -1 : 1));
  const text = `${HEADER} Put corrections in ${basename(outputsFor(file).addresses)}.\n${stringify({parts: sorted}, {lineWidth: 0})}`;
  const stale = !existsSync(path) || readFileSync(path, 'utf8').replaceAll('\r\n', '\n') !== text;
  if (!check) writeOwn(path, text);
  let says = [];
  try {
    says = [...readAddresses(file, arch)].flatMap(([id, e]) => (e.says ?? []).map(said => `${id}: ${said}`));
  } catch (error) {
    // A file that is out of date anyway may also be unreadable after a hand edit.
    if (!check || !stale) throw error;
  }
  return {path, stale, filled: next.size, undesigned, says,
    unfilled: unfilled.filter(u => replaced(u.part) && (u.value !== 'address' || !shared.has(u.part) || u.why.includes('--environment')))};
}
