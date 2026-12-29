// The command that starts `tenet lsp`, kept apart from the extension so it can be tested without VS Code.
const {existsSync} = require('node:fs');
const {basename, dirname, join} = require('node:path');

/** The setting if it says anything, else tenet from the first open folder that holds it, else null. */
function command(setting, folders, exists = existsSync) {
  if (setting?.length) return setting;
  const found = folders.map(folder => join(folder, 'tenet/bin/tenet.mjs')).find(file => exists(file));
  return found ? ['node', found, 'lsp'] : null;
}

/** The command with --preview added, when wanted and it is the language server's. */
function withPreview(cmd, wanted) {
  return wanted && cmd.includes('lsp') && !cmd.includes('--preview') ? [...cmd, '--preview'] : cmd;
}

/** Where `tenet lsp --preview` draws a design. */
function previewFile(design) {
  return join(dirname(design), `${basename(design).replace(/(\.tenet)?\.ya?ml$/i, '')}.preview.svg`);
}

module.exports = {command, previewFile, withPreview};
