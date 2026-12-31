// What `make <target>` and a shell script run, read from the repository so that the commands inside can be judged.
import {posix} from 'node:path';
import {readText} from './yaml.mjs';

const LONGEST = 64 * 1024;
const SHELL = /^#!.*\b(ba|da|z|k)?sh\b/;
/** A path inside the folder `dir`, or null when it leads out. */
function within(dir, path) {
  const full = posix.normalize(posix.join(dir || '.', path));
  return posix.isAbsolute(path) || full === '..' || full.startsWith('../') ? null : full;
}

/** The variables and rules of a Makefile. What stands under a condition is marked, as it may not be there. */
function parse(source) {
  const variables = new Map(), rules = new Map();
  let open = [], conditions = 0, defining = false;
  for (const line of source.replace(/\r\n?/g, '\n').replace(/\\\n\t?/g, ' ').split('\n')) {
    if (defining) {
      defining = !/^\s*endef\b/.test(line);
      continue;
    }
    if (line.startsWith('\t')) {
      for (const rule of open) rule.recipe.push({text: line.slice(1), conditional: conditions > 0});
      continue;
    }
    const word = line.trim().split(/\s+/)[0];
    if (/^(ifeq|ifneq|ifdef|ifndef)$/.test(word)) conditions++;
    else if (word === 'endif') conditions--;
    else if (word === 'define') defining = true;
    if (!word || word.startsWith('#') || /^(ifeq|ifneq|ifdef|ifndef|else|endif|define)$/.test(word)) continue;
    const set = /^(?:export\s+|override\s+)?([\w.-]+)\s*(\?=|::?=|\+=|=)\s*(.*)$/.exec(line);
    if (set) {
      const [, name, how, value] = set;
      if (how === '+=') variables.set(name, `${variables.get(name) ?? ''} ${value}`);
      else if (how !== '?=' || !variables.has(name)) variables.set(name, value);
      open = [];
      continue;
    }
    const rule = /^([^=:#]+)::?(?!=)([^=;#]*)(?:;(.*))?/.exec(line);
    open = [];
    if (!rule) continue;
    for (const target of rule[1].trim().split(/\s+/)) {
      const found = rules.get(target) ?? {needs: [], recipe: []};
      found.needs.push(...rule[2].split(/\s+/).filter(n => n && n !== '|'));
      if (rule[3]) found.recipe.push({text: rule[3].trim(), conditional: conditions > 0});
      rules.set(target, found);
      open.push(found);
    }
  }
  return {variables, rules};
}

function filled(text, variables, depth = 0) {
  return text.replace(/\$\$|\$[({]([\w.-]+)[)}]/g, (all, name) => {
    if (all === '$$') return '$';
    if (name === 'MAKE') return 'make';
    return variables.has(name) && depth < 5 ? filled(variables.get(name), variables, depth + 1) : all;
  });
}

/** The script make would run for `args`, in the order it would, or null when the files do not show it. */
function make(repo, args, dir) {
  let folder = dir, file = null, ignore = false;
  const targets = [], given = new Map();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(-n|-q|-t|--just-print|--dry-run|--recon|--question|--touch)$/.test(a)) return null;
    if (a === '-C') folder = within(folder, args[++i] ?? '');
    else if (a === '-f') file = args[++i] ?? '';
    else if (a === '-i' || a === '--ignore-errors') ignore = true;
    else if (/^-[jl]$/.test(a) && /^\d+$/.test(args[i + 1] ?? '')) i++;
    else if (/^[\w.-]+=/.test(a)) given.set(a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1));
    else if (!a.startsWith('-')) targets.push(a);
    if (folder === null) return null;
  }
  const paths = (file === null ? ['GNUmakefile', 'makefile', 'Makefile'] : [file]).map(n => within(folder, n));
  const path = paths.find(p => p !== null && readText(repo, p) !== null);
  if (path === undefined) return null;
  const {variables, rules} = parse(readText(repo, path));
  for (const [name, value] of given) variables.set(name, value);
  const first = [...rules.keys()].find(t => !t.startsWith('.'));
  const done = new Set(), lines = [];
  let length = 0;
  const run = (target, depth) => {
    const rule = rules.get(target);
    if (!rule || done.has(target) || depth > 20) return;
    done.add(target);
    for (const need of rule.needs) run(filled(need, variables), depth + 1);
    for (const {text, conditional} of rule.recipe) {
      const [, marks, command] = /^\s*([@+-]*)\s*(.*)$/s.exec(filled(text, variables));
      if (!command || command.startsWith('#') || (length += command.length) > LONGEST) continue;
      // Each line is a shell of its own, without -e: after a ";" only the last command's result counts.
      const loose = command.includes(';') && !/\b(then|do)\b/.test(command);
      const line = marks.includes('-') || ignore ? `${command} || true` : command;
      lines.push(...conditional ? ['if unknown; then'] : [], ...loose ? ['set +e'] : [], line,
        ...loose ? ['set -e'] : [], ...conditional ? ['fi'] : []);
    }
  };
  for (const target of targets.length ? targets : [first]) run(target, 0);
  return lines.length ? {key: `make ${path} ${targets.join(' ')}`, script: lines.join('\n'), lastOnly: false, dir: folder} : null;
}

/** The script a command runs: a shell given a file, or a file run as itself. */
function script(repo, {name, path, args}, dir) {
  const shell = ['sh', 'bash'].includes(name);
  if (!shell && !path.includes('/')) return null;
  const at = shell ? args.findIndex(a => !a.startsWith('-')) : -1;
  // -c takes the script as a word, and -n only reads it.
  if (shell && (at < 0 || args.slice(0, at).some(a => /^-\w*[cn]/.test(a)))) return null;
  const file = within(dir, shell ? args[at] : path);
  const source = file === null ? null : readText(repo, file);
  if (source === null || source.length > LONGEST) return null;
  const head = source.split('\n')[0];
  if (shell ? false : !SHELL.test(head)) return null;
  const errexit = (shell ? args.slice(0, at) : head.split(/\s+/).slice(1)).some(a => /^-\w*e/.test(a));
  return {key: `script ${file}`, script: `${errexit ? 'set -e\n' : ''}${source}`, lastOnly: true, dir};
}

/** `(command, folder) -> {key, script, lastOnly, dir}`, or null when the command runs nothing to be read. */
export const expander = repo => (command, dir) => command.name === 'make' ? make(repo, command.args, dir) : script(repo, command, dir);
