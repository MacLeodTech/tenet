/**
 * `tenet lsp`: design findings underlined in an editor. Opening and typing write nothing and contact nothing;
 * saving also redraws the diagram, as `watch` does.
 * With --preview, the text being edited is also drawn, unchecked, into <name>.preview.svg, and a code action
 * opens that file in editors that can be asked to.
 */
import {existsSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import languageServer from 'vscode-languageserver/node';
import {TextDocument} from 'vscode-languageserver-textdocument';
import {complete, hover} from './complete.mjs';
import {draw, withBanner} from './diagram.mjs';
import {lastSvg, libraryFor, outputsFor, run, writeArch, writeSvg} from './pipeline.mjs';
import {convert} from './yaml-to-calm.mjs';

const {createConnection, TextDocuments, TextDocumentSyncKind} = languageServer;
const SEVERITY = {error: 1, warning: 2, info: 3};
const DESIGN = /\.tenet\.ya?ml$/i;
const PAUSE_MS = 250;   // how long typing must rest before the text is read

export function serve({preview = false} = {}) {
  console.log = console.error;   // stdout carries the protocol and nothing else
  const connection = createConnection(process.stdin, process.stdout);
  const documents = new TextDocuments(TextDocument);
  const states = new Map();   // per open document
  const jobs = new Map();     // per document, kept past a close so that two runs never write at once

  /** A whole line, from its first character that is not a space. */
  const span = (lines, at) => ({start: {line: at, character: Math.max(lines[at].search(/\S/), 0)},
    end: {line: at, character: lines[at].trimEnd().length}});

  function diagnostic(text, line, severity, message) {
    const lines = text.split('\n');
    return {range: span(lines, Math.min(Math.max(line, 1), lines.length) - 1), severity: SEVERITY[severity], source: 'tenet', message};
  }

  /** Where a line of the checked text is now: the equal line with the most equal neighbours, then the nearest. */
  function moved(at, before, after) {
    let best = Math.min(at, after.length - 1), score = 0;
    after.forEach((line, i) => {
      if (line !== before[at]) return;
      let n = 1;
      for (let d = 1; at >= d && before[at - d] === after[i - d]; d++) n++;
      for (let d = 1; at + d < before.length && before[at + d] === after[i + d]; d++) n++;
      if (n > score || n === score && Math.abs(i - at) < Math.abs(best - at)) [best, score] = [i, n];
    });
    return best;
  }

  /** What could not be checked at all. */
  function unchecked(text, error) {
    if (error.name === 'DesignError') return diagnostic(text, error.line ?? 1, 'error', error.message);
    const key = error.message.startsWith('blocks') ? /^blocks\s*:/ : /^standards\s*:/;
    const standards = error.name === 'Offline' ? text.split('\n').findIndex(line => key.test(line)) : -1;
    return diagnostic(text, standards + 1, 'warning', `design not checked: ${error.message}`);
  }

  /** What the last check found, moved to where those lines are now, and what is wrong with the text being typed. */
  function publish(uri, state) {
    const before = state.text.split('\n'), after = (documents.get(uri)?.getText() ?? state.text).split('\n');
    const checked = state.checked.filter(d => d.message !== state.typing?.message)
      .map(d => ({...d, range: span(after, moved(d.range.start.line, before, after))}));
    connection.sendDiagnostics({uri, diagnostics: state.typing ? [state.typing, ...checked] : checked});
  }

  /** The banner for a design that stops at an error. */
  const banner = (file, error) => {
    const at = error.name === 'DesignError' && error.line ? `:${error.line}` : '';
    return [`${basename(file)}${at}: ${error.message}`];
  };

  /** A preview that fails is only logged: the underlines do not depend on it. */
  function writePreview(file, picture) {
    try {
      writeSvg(file, picture(), 'previewSvg');
    } catch (error) {
      connection.console.error(`${basename(file)}: ${error.message}`);
    }
  }

  async function check(uri, state, save) {
    const file = fileURLToPath(uri);
    let checked, result, failure, text = documents.get(uri)?.getText() ?? '';
    try {
      text = readFileSync(file, 'utf8');
      result = await run(file, {offline: true});
      checked = result.findings.map(f => diagnostic(text, !f.file && f.line || result.where(f.element, f.control),
        f.severity, f.control ? `${f.control} ${f.message}` : f.message));
      if (!result.ran) checked.push(diagnostic(text, 1, 'warning', 'design not checked: the checks did not run'));
    } catch (error) {
      failure = error;
      checked = [unchecked(text, error)];
    }
    // A save writes even if the document has closed since; only an open one is told.
    if (save) {
      const write = work => {
        try {
          work();
        } catch (error) {
          connection.console.error(`${basename(file)}: ${error.message}`);
          checked.push(diagnostic(text, 1, 'warning', `a file beside the design could not be written: ${error.message}`));
        }
      };
      if (!failure) write(() => writeArch(file, result.arch));
      write(() => writeSvg(file, failure ? withBanner(lastSvg(file), banner(file, failure)) : result.svg));
      // The preview follows, unless the design has closed or moved on.
      if (preview && states.get(uri) === state && documents.get(uri)?.getText() === text) {
        // Under an error it keeps its own last picture, which can be newer than the committed one.
        writePreview(file, () => failure ? withBanner(lastSvg(file, 'previewSvg'), banner(file, failure)) : result.svg);
        state.previewed = text;
      }
    }
    if (states.get(uri) !== state) return;
    Object.assign(state, {checked, text, broken: failure?.name === 'DesignError'});
    publish(uri, state);
  }

  /** One run at a time for a document. What arrives meanwhile makes one more run, which saves if any asked to. */
  async function request(uri, state, save) {
    const job = jobs.get(uri) ?? {running: false, queued: null};
    jobs.set(uri, job);
    job.queued = {state, save: save || job.queued?.save === true};
    if (job.running) return;
    job.running = true;
    while (job.queued) {
      const next = job.queued;
      job.queued = null;
      if (!next.save && states.get(uri) !== next.state) continue;
      try {
        await check(uri, next.state, next.save);
      } catch (error) {
        connection.console.error(`${basename(fileURLToPath(uri))}: ${error.message}`);
      }
    }
    job.running = false;
  }

  /** While typing only the text is read, so that a broken design shows at once. */
  async function read(document) {
    const {uri, version} = document;
    const state = states.get(uri);
    const text = document.getText();
    const stale = () => states.get(uri) !== state || documents.get(uri)?.version !== version;
    let typing = null, converted, failure;
    try {
      const {lib} = await libraryFor(fileURLToPath(uri), text, {offline: true});
      converted = convert(text, lib);
    } catch (error) {
      failure = error;
      if (error.name === 'DesignError') typing = unchecked(text, error);
    }
    if (stale()) return;
    if (preview) sketch(uri, state, text, converted, failure, stale);
    // With nothing to say or take back, say nothing: the editor moves the underlines as the text changes.
    if (!typing && !state.typing && !state.broken) return;
    // The error the last check stopped at is gone, but nothing else has been checked.
    if (!typing && state.broken) {
      Object.assign(state, {broken: false, text,
        checked: [diagnostic(text, 1, 'warning', 'not checked yet: save to check this design')]});
    }
    state.typing = typing;
    publish(uri, state);
  }

  /** The text being typed, drawn without checks. A checked picture of the same text is left in place. */
  async function sketch(uri, state, text, converted, failure, stale) {
    if (text === state.previewed) return;
    state.previewed = null;
    const file = fileURLToPath(uri);
    try {
      const svg = failure ? withBanner(lastSvg(file, 'previewSvg'), banner(file, failure))
        : await draw(converted.arch, converted.findings, {checked: false});
      // A save may have drawn this text, checked, while this one was being drawn.
      if (!stale() && text !== state.previewed) writePreview(file, () => svg);
    } catch (error) {
      connection.console.error(`${basename(file)}: ${error.message}`);
    }
  }

  /** Whether this is a design to check. An address that names no local file is answered here. */
  function ours(uri) {
    try {
      return uri.startsWith('file:') && DESIGN.test(fileURLToPath(uri));
    } catch (error) {
      if (DESIGN.test(uri))
        connection.sendDiagnostics({uri, diagnostics: [diagnostic('', 1, 'warning', `design not checked: ${error.message}`)]});
      return false;
    }
  }

  documents.onDidOpen(({document}) => {
    if (!ours(document.uri)) return;
    const state = {checked: [], text: document.getText(), typing: null, broken: false, previewed: null, timer: null, opened: document.version};
    states.set(document.uri, state);
    request(document.uri, state, false);
    read(document);   // what is in the editor can differ from the file
  });
  documents.onDidChangeContent(({document}) => {
    const state = states.get(document.uri);
    if (!state || document.version === state.opened) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => read(document), PAUSE_MS);
  });
  documents.onDidSave(({document}) => {
    const state = states.get(document.uri);
    if (!state) return;
    state.typing = null;
    request(document.uri, state, true);
  });
  documents.onDidClose(({document}) => {
    clearTimeout(states.get(document.uri)?.timer);
    if (!states.delete(document.uri) && !DESIGN.test(document.uri)) return;
    connection.sendDiagnostics({uri: document.uri, diagnostics: []});
  });

  // For editors with no preview button of their own (Zed extensions cannot add one).
  let offerPreview = false;
  connection.onCodeAction(({textDocument: {uri}}) => {
    if (!offerPreview || !states.has(uri)) return [];
    const file = outputsFor(fileURLToPath(uri)).previewSvg;
    return existsSync(file)
      ? [{title: 'Open preview', command: {title: 'Open preview', command: 'tenet.showPreview', arguments: [pathToFileURL(file).href]}}]
      : [];
  });
  connection.onExecuteCommand(async ({command, arguments: [uri] = []}) => {
    if (command === 'tenet.showPreview') await connection.window.showDocument({uri, takeFocus: true});
  });

  // Keys, known values and hover are for an editor with no YAML server on designs, which asks for them; part ids
  // are for every editor, as no schema knows them.
  let everything = false;
  connection.onCompletion(async ({textDocument: {uri}, position}) => {
    const document = states.has(uri) && documents.get(uri);
    if (!document) return [];
    const text = document.getText();
    let controls = [];
    if (everything) {
      try {
        controls = [...(await libraryFor(fileURLToPath(uri), text, {offline: true})).lib.controls.keys()];
      } catch {
        // Standards that cannot be read add nothing; the underlines say why.
      }
    }
    return complete(text, position, {controls, schema: everything});
  });
  connection.onHover(({textDocument: {uri}, position}) => {
    const found = everything && states.has(uri) && hover(documents.get(uri)?.getText() ?? '', position);
    return found ? {contents: {kind: 'plaintext', value: found}} : null;
  });

  connection.onInitialize(({capabilities, initializationOptions}) => {
    everything = initializationOptions?.completion === true;
    offerPreview = preview && !initializationOptions?.previewButton && capabilities.window?.showDocument?.support === true;
    return {capabilities: {
      textDocumentSync: {openClose: true, change: TextDocumentSyncKind.Incremental, save: true},
      completionProvider: {triggerCharacters: [' ', '[', '{']}, hoverProvider: true,
      ...(offerPreview && {codeActionProvider: true, executeCommandProvider: {commands: ['tenet.showPreview']}})}};
  });
  documents.listen(connection);
  connection.listen();
}
