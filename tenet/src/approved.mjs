/** Reading the two designs a comparison is between. */
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {parse} from 'yaml';
import {readAddresses} from './addresses.mjs';
import {resolveStandards} from './fetch.mjs';
import {blocksFor, libraryFor, outputsFor} from './pipeline.mjs';
import {convert, DesignError, readApproved, readBlocks, readStandards} from './yaml-to-calm.mjs';

/** True when `path` is `folder` or inside it, following links. A path that does not exist is judged as written. */
export function inside(folder, path) {
  const real = p => existsSync(p) ? realpathSync(p) : resolve(p);
  const from = relative(real(folder), real(path));
  return from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/**
 * The approved design a design names: where it is, the commit behind its tag, and the folder it must stay in.
 * The pin goes in the tenet.lock beside the design that names it.
 */
export async function approvedDesign(file, {locked = false, updateApproval} = {}) {
  const wanted = readApproved(readFileSync(file, 'utf8'));
  if (!wanted) return null;
  const {design} = wanted;
  const found = await resolveStandards(wanted, {projectDir: dirname(resolve(file)), cacheDir: process.env.TENET_CACHE || undefined,
    update: updateApproval, locked, what: 'approved design',
    holds: path => existsSync(join(path, design)) && !existsSync(join(path, 'HEAD'))});
  if (found.commit === null && wanted.version !== undefined)
    throw new Error(`an approved design in the folder ${wanted.source} is read as it is, so it takes no version`);
  const path = resolve(found.dir, design);
  if (isAbsolute(design) || !inside(found.dir, path)) throw new Error(`the approved design '${design}' must be a path inside ${wanted.source}`);
  if (!existsSync(path)) throw new Error(`${wanted.source} has no design at '${design}'`);
  return {path, within: found.dir, source: wanted.source, version: wanted.version, commit: found.commit, warning: found.warning};
}

/** A file's JSON as data, so that layout is not a difference. */
function contents(path) {
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The rules of the sets a design applies. A pattern is compared by what it says, not by where it was read. */
const rulesOf = ({standards, sets}) => new Map((standards ? sets : []).map(name =>
  [name, (standards.sets.get(name) ?? []).map(rule => rule.pattern ? {pattern: contents(rule.pattern)} : rule)]));

/** The approved design is read from its own repository and nowhere else. A bare repository is fetched by its pin. */
function contained(file, text, within) {
  const pattern = parse(text)?.pattern;
  const local = [readStandards(text)?.source, readBlocks(text)?.source].filter(s => /^(\.{1,2}($|[\\/])|\/|[a-z]:[\\/])/i.test(s ?? ''));
  for (const path of [...local, ...typeof pattern === 'string' ? [pattern] : []])
    if (!inside(within, resolve(dirname(file), path)) && !(isAbsolute(path) && existsSync(join(path, 'HEAD')) || isAbsolute(path) && existsSync(join(path, '.git'))))
      throw new Error(`'${path}' is outside the approved design's repository`);
}

/** A design as tenet reads it, after its blocks, without checking it. `lib` shares one control library. */
export async function readSide(file, {library = [], locked = false, updateStandards, lib, within} = {}) {
  const text = readFileSync(file, 'utf8');
  if (within) contained(file, text, within);
  const found = await libraryFor(file, text, {library, locked, updateStandards, contained: !!within});
  try {
    const {blocks} = await blocksFor(file, text, {updateStandards, locked});
    const {arch, meta} = convert(text, {...lib ?? found.lib, blocks});
    const data = parse(text);
    return {arch, blocks: meta.blocks, waivers: meta.waivers, library: found.lib, data, sets: rulesOf(found), pattern: typeof data.pattern === 'string' ? contents(resolve(dirname(file), data.pattern)) : undefined};
  } catch (error) {
    if (error instanceof DesignError) error.file = file;
    throw error;
  }
}

/** The address file beside the approved design, which like the design may not lead out of the approval. */
export function approvedAddresses({path, within}, arch) {
  const {addresses, found} = outputsFor(path);
  for (const file of [addresses, found])
    if (within && existsSync(file) && !inside(within, file)) throw new Error(`${basename(file)} is outside the approved design's repository`);
  return readAddresses(path, arch);
}

/**
 * A design and the approval it is compared with: the file given, or else the one the design names. Without
 * either, `approval` and `approved` are null. Neither design is checked.
 */
export async function readBoth(file, {approvedFile, library = [], locked = false, updateStandards, updateApproval} = {}) {
  let approval = null, approved = null;
  if (approvedFile) {
    approval = {source: approvedFile, path: approvedFile};
    approved = await readSide(approvedFile, {library, locked});
  } else if (readApproved(readFileSync(file, 'utf8'))) {
    // A library of the project's own would change what the approved design's controls say.
    if (library.length) throw new Error('--library cannot be used with the approval a design names');
    approval = await approvedDesign(file, {locked, updateApproval});
    if (realpathSync(approval.path) === realpathSync(file))
      throw new Error(`${basename(file)} names itself as its approval, so it would be compared with itself`);
    // The approval's own pins decide what it means, and nothing is written into it.
    approved = await readSide(approval.path, {locked: true, within: approval.within});
  }
  return {approval, approved, asBuilt: await readSide(file, {library, locked, updateStandards})};
}
