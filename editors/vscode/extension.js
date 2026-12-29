const vscode = require('vscode');
const {LanguageClient} = require('vscode-languageclient/node');
const {existsSync} = require('node:fs');
const {command, previewFile, withPreview} = require('./command');

let client;

/** The live diagram of the design in front, as a picture beside it. */
async function openPreview(uri = vscode.window.activeTextEditor?.document.uri) {
  if (!uri) return;
  const preview = previewFile(uri.fsPath);
  if (!existsSync(preview)) {
    vscode.window.showWarningMessage(`tenet: there is no ${preview} yet. It is drawn while the language server runs ` +
      'with "tenet.preview" on.');
    return;
  }
  await vscode.commands.executeCommand('vscode.openWith', uri.with({path: vscode.Uri.file(preview).path}),
    'imagePreview.previewEditor', {viewColumn: vscode.ViewColumn.Beside, preserveFocus: true});
}

async function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand('tenet.openPreview', openPreview));
  const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
  const found = command(vscode.workspace.getConfiguration('tenet').get('command'), folders);
  if (!found) {
    vscode.window.showWarningMessage('tenet: designs are not checked. Set "tenet.command", for example ' +
      '["/path/to/node", "/path/to/tenet/bin/tenet.mjs", "lsp"], then reload the window.');
    return;
  }
  const [program, ...args] = withPreview(found, vscode.workspace.getConfiguration('tenet').get('preview'));
  client = new LanguageClient('tenet', 'tenet', {command: program, args},
    {documentSelector: [{scheme: 'file', language: 'tenet'}],
      // No need for the server's own code action; no YAML extension completes designs here, so the server does.
      initializationOptions: {previewButton: true, completion: true}});
  await client.start();
}

module.exports = {activate, deactivate: () => client?.stop()};
