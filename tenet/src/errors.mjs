import {lines} from './text.mjs';

// What to print for an error. Node names a full quota only "Unknown system error -122".
export function explain(error) {
  const full = error.errno === -122 || error.code === 'EDQUOT' || error.code === 'ENOSPC';
  return lines(full ? `${error.message}\nThe disk is full or over quota. Free space, or set TMPDIR to a folder elsewhere.`
    : error.message);
}
