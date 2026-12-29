import {lstatSync, rmSync, writeFileSync} from 'node:fs';

export const isLink = file => lstatSync(file, {throwIfNoEntry: false})?.isSymbolicLink() ?? false;

/**
 * Write a file tenet names itself, beside a design. A link there is replaced, never followed:
 * a repository can carry one that points anywhere.
 */
export function writeOwn(file, data) {
  if (isLink(file)) rmSync(file);
  writeFileSync(file, data);
}
