/** Reading the two designs a comparison is between. */
import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {parse} from 'yaml';
import {blocksFor, libraryFor} from './pipeline.mjs';
import {convert, DesignError} from './yaml-to-calm.mjs';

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

/** A design as tenet reads it, after its blocks, without checking it. `lib` shares one control library. */
export async function readSide(file, {library = [], locked = false, lib} = {}) {
  const text = readFileSync(file, 'utf8');
  const found = await libraryFor(file, text, {library, locked});
  try {
    const {blocks} = await blocksFor(file, text, {locked});
    const {arch} = convert(text, {...lib ?? found.lib, blocks});
    const data = parse(text);
    return {arch, data, sets: rulesOf(found), pattern: typeof data.pattern === 'string' ? contents(resolve(dirname(file), data.pattern)) : undefined};
  } catch (error) {
    if (error instanceof DesignError) error.file = file;
    throw error;
  }
}
