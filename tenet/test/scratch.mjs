// Gives a test file its own temporary folder and removes it when the file's process ends. Everything made under
// os.tmpdir() lands in it, also by programs the tests start. Import it in every test file that uses tmpdir().
import {chmodSync, mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'tenet-test-'));
process.env.TMPDIR = root;

// A test may leave a folder that cannot be read or written, which would stop the removal.
function open(folder) {
  chmodSync(folder, 0o700);
  for (const entry of readdirSync(folder, {withFileTypes: true}))
    if (entry.isDirectory()) open(join(folder, entry.name));
}

process.on('exit', () => {
  // A tool a killed server had started can still be writing for a moment.
  try { open(root); } finally { rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}); }
});
