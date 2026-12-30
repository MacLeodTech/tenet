/** Reading the two designs a comparison is between. */
import {readFileSync} from 'node:fs';
import {blocksFor, libraryFor} from './pipeline.mjs';
import {convert, DesignError} from './yaml-to-calm.mjs';

/** A design as tenet reads it, after its blocks, without checking it. `lib` shares one control library. */
export async function readSide(file, {library = [], locked = false, lib} = {}) {
  const text = readFileSync(file, 'utf8');
  lib ??= (await libraryFor(file, text, {library, locked})).lib;
  try {
    const {blocks} = await blocksFor(file, text, {locked});
    return {arch: convert(text, {...lib, blocks}).arch};
  } catch (error) {
    if (error instanceof DesignError) error.file = file;
    throw error;
  }
}
