/**
 * Completion and hover for a design being typed. The text is often not valid YAML at that moment, so the place is
 * found from indentation and open brackets, not from a parse; where that cannot tell, nothing is offered.
 */
import {readFileSync} from 'node:fs';
import {parse} from 'yaml';

const SCHEMA = JSON.parse(readFileSync(new URL('../schema/tenet-design.schema.json', import.meta.url), 'utf8'));
const KIND = {key: 10, value: 12, id: 18};   // the protocol's Property, Value and Reference
const WORD = /[\w.$-]*$/;
const ITEM = '[]';
/** Two spellings of one key: writing either rules out the other. */
const ALSO = {type: 'node-type', 'node-type': 'type'};

/** Where a quote opens a string: at the start of a value, not an apostrophe inside plain text. */
const OPENS = /(^\s*(-\s+)*|[:{[,]\s*)$/;

/**
 * A line without its comment, and with what quotes hold blanked, so that only structure is left. `quote` is the one
 * a line above left open, and the one this line leaves open.
 */
function bare(line, quote = '') {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = '';
      out += quote ? '_' : c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return {out, comment: true, quote};
    else {
      if ((c === '"' || c === "'") && OPENS.test(line.slice(0, i))) quote = c;
      out += c;
    }
  }
  return {out, comment: false, quote};
}

/** `key:` at the start of a text, where a colon is followed by a space or ends it. */
const KEY = /^([^{}[\],:][^{}[\],]*?|"[^"]*"|'[^']*')\s*:(?=\s|$|[{[])/;

/**
 * Where the text ends: the keys leading there, whether a value is being written (after `key:`), the keys already
 * written beside it, and whether nothing at all can be said (a comment, a quote, a block of text).
 */
function place(text) {
  const block = [];    // {column, key, item}: the block mappings and list items the text is inside
  const flow = [];     // {bracket, key, seen}: the open { and [
  const beside = new Map();   // the path of a mapping -> the keys written in it
  let pendingKey = null, textBelow = null, quote = '', state = {nothing: false};
  const path = () => [...block.map(b => b.key), ...flow.map(f => f.bracket === '[' ? ITEM : f.key).filter(k => k !== null)];
  const note = (where, key) => {
    const id = JSON.stringify(where);
    if (!beside.has(id)) beside.set(id, new Set());
    beside.get(id).add(key);
  };
  const lines = text.split('\n');
  for (const [n, raw] of lines.entries()) {
    const last = n === lines.length - 1;
    const column = raw.search(/\S/) < 0 ? raw.length : raw.search(/\S/);
    if (textBelow !== null) {
      if (!raw.trim() && !last || column > textBelow) {
        if (last) state = {nothing: true};
        continue;
      }
      textBelow = null;
    }
    const continued = Boolean(quote);
    const {out, comment, quote: left} = bare(raw, quote);
    quote = left;
    if (last && (comment || quote || continued)) return {nothing: true};
    if (continued) continue;
    let rest = out.slice(column), at = column;
    if (!flow.length) {
      if (!rest && !last) continue;
      // A dash opens a list item; a list may sit at the same column as the key holding it.
      let dash;
      while ((dash = /^-(\s+|$)/.exec(rest))) {
        while (block.length && (block.at(-1).column > at || block.at(-1).column === at && block.at(-1).key === ITEM)) block.pop();
        beside.delete(JSON.stringify([...path(), ITEM]));
        block.push({column: at, key: ITEM, line: n, content: at + dash[0].length});
        at += dash[0].length;
        rest = rest.slice(dash[0].length);
        if (!dash[1]) at += 1;
      }
      while (block.length && block.at(-1).column >= at && !(block.at(-1).key === ITEM && block.at(-1).column < at)) block.pop();
      const key = KEY.exec(rest);
      pendingKey = null;
      if (key) {
        const name = key[1].replace(/^["']|["']$/g, '');
        note(path(), name);
        rest = rest.slice(key[0].length);
        if (/^\s*[|>][\d+-]*\s*$/.test(rest)) textBelow = at;
        if (/^\s*([&!]\S+\s*)*$/.test(rest)) {
          block.push({column: at, key: name, line: n});
          if (last) pendingKey = {value: true, key: null};
          continue;
        }
        pendingKey = {value: true, key: name};
      }
    }
    // Flow is what a value or an item opens with a bracket; a bracket inside plain text is only text.
    if (!flow.length && !/^\s*([&!]\S+\s+)*[{[]/.test(rest)) continue;
    for (let i = 0; i < rest.length;) {
      const c = rest[i];
      if (c === '{' || c === '[') {
        const outer = flow.at(-1);
        const holder = outer ? (outer.bracket === '{' ? outer.key : ITEM) : pendingKey?.key ?? null;
        // The frame's own key is what leads into it.
        flow.push({bracket: c, key: null, holder});
        i++;
      } else if (c === '}' || c === ']') {
        flow.pop();
        if (!flow.length) pendingKey = {value: true, key: null, closed: true};
        i++;
      } else if (c === ',') {
        if (flow.at(-1)) flow.at(-1).key = null;
        i++;
      } else {
        const key = flow.at(-1) && KEY.exec(rest.slice(i));
        if (key) {
          const name = key[1].trim().replace(/^["']|["']$/g, '');
          flow.at(-1).key = name;
          note(inFlow(block, flow, false), name);
          i += key[0].length;
        } else i++;
      }
    }
  }
  if (state.nothing) return state;
  if (flow.length) {
    const inner = flow.at(-1);
    const value = inner.bracket === '{' && inner.key !== null;
    const where = inFlow(block, flow, value);
    return {path: where, value, flow: true, indent: block.at(-1)?.column ?? -1, seen: beside.get(JSON.stringify(where))};
  }
  const line = bare(lines.at(-1)).out;
  const after = line.slice(line.search(/\S|$/)).replace(/^(-\s+)*/, '');
  const key = KEY.exec(after);
  const where = block.map(b => b.key);
  if (key) {
    const name = key[1].replace(/^["']|["']$/g, '');
    const written = after.slice(key[0].length).trim();
    if (pendingKey?.closed) return {nothing: true};
    if (where.at(-1) !== name || written) where.push(name);
    return {path: where, value: true};
  }
  return {path: where, value: false, seen: beside.get(JSON.stringify(where)), parent: block.at(-1)};
}

/** The keys leading into the innermost open bracket, and, for a value there, its key. */
function inFlow(block, flow, value) {
  const where = block.map(b => b.key);
  for (const [i, frame] of flow.entries()) {
    if (i === 0) {
      if (frame.holder !== null && where.at(-1) !== frame.holder) where.push(frame.holder);
    } else where.push(frame.holder);
    if (frame.bracket === '[') where.push(ITEM);
  }
  if (value) where.push(flow.at(-1).key);
  return where;
}

/** Every schema a schema stands for, its references and alternatives followed. */
function expand(schema, found = []) {
  if (!schema || typeof schema !== 'object') return found;
  if (schema.$ref) {
    found.push({description: schema.description});
    return expand(schema.$ref.split('/').slice(1).reduce((s, k) => s[k], SCHEMA), found);
  }
  found.push(schema);
  for (const one of [...schema.anyOf ?? [], ...schema.oneOf ?? []]) if (!one.required || one.type) expand(one, found);
  return found;
}

const step = (schemas, key) => schemas.flatMap(s => key === ITEM ? expand(s.items)
  : expand(s.properties?.[key] ?? (typeof s.additionalProperties === 'object' ? s.additionalProperties : null)));
const schemaAt = path => path.reduce(step, expand(SCHEMA));
const describe = schemas => schemas.map(s => s.description).find(Boolean) ?? '';

/** The ids of the design's own parts, from a parse where there is one and from the indentation where not. */
function partIds(text) {
  try {
    const nodes = parse(text)?.nodes;
    if (nodes && typeof nodes === 'object' && !Array.isArray(nodes)) return Object.keys(nodes);
  } catch {
    // Still being typed.
  }
  const found = [];
  let inside = false, column = null;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) inside = /^nodes\s*:/.test(line);
    else if (inside) {
      const key = /^( +)([\w.-]+)\s*:/.exec(line);
      if (key && (column ??= key[1].length) === key[1].length) found.push(key[2]);
    }
  }
  return found;
}

/** Whether a part's id is wanted here: an end of a connection, what a part contains, a waiver's element. */
function wantsPart(where) {
  if (where.value) return where.path.join() === `waivers,${ITEM},element` || where.path.at(-1) === 'contains';
  if (where.path.join() === `connects,${ITEM}`) return true;
  return where.path.at(-1) === ITEM && where.path.at(-2) === 'contains';
}

const upTo = (text, {line, character}) => {
  const lines = text.split('\n').slice(0, line + 1);
  lines[line] = (lines[line] ?? '').slice(0, character);
  return lines.join('\n');
};

const columnOf = line => line.search(/\S/);
const meaningful = line => line.trim() && !line.trim().startsWith('#');

/**
 * Whether a key can be written at this column of an otherwise blank line: level with the others of its mapping,
 * deeper than its holder when there are none, and not above lines that are deeper still.
 */
function fits(lines, at, column, parent) {
  const next = lines.slice(at + 1).find(meaningful);
  if (next !== undefined && columnOf(next) > column) return false;
  // A line level with this one that is neither a key nor an item is a value, which a key cannot go above.
  if (next !== undefined && columnOf(next) === column && !/^-(\s|$)/.test(next.trim()) && !KEY.test(next.trim())) return false;
  if (!parent) return column === 0;
  // An item that opened with a bracket or a plain value takes no further keys.
  if (parent.key === ITEM) {
    const first = lines[parent.line].slice(parent.content);
    return column === parent.content && (!first.trim() || KEY.test(first));
  }
  for (let n = parent.line + 1; n < lines.length; n++) {
    if (n === at || !meaningful(lines[n])) continue;
    const found = columnOf(lines[n]);
    if (found <= parent.column) break;
    // Nor does a key whose value is written below it in brackets.
    const first = lines[n].trim();
    return column === found && (first.startsWith('-') || KEY.test(first));
  }
  return column > parent.column;
}

/** The keys of the same mapping written after the cursor. */
function keysAfter(lines, {line, character}, inFlow) {
  const found = [];
  if (inFlow) {
    let depth = 0;
    const rest = [bare(lines[line].slice(character)).out, ...lines.slice(line + 1).map(l => bare(l).out)].join('\n');
    for (let i = 0; i < rest.length && depth >= 0; i++) {
      if (rest[i] === '{' || rest[i] === '[') depth++;
      else if (rest[i] === '}' || rest[i] === ']') depth--;
      else if (depth === 0 && (i === 0 || /[,\s]/.test(rest[i - 1]))) {
        const key = /^([\w.$-]+)\s*:/.exec(rest.slice(i));
        if (key) found.push(key[1]);
      }
    }
    return found;
  }
  const written = lines[line];
  const column = /^\s*(-\s+)*/.exec(written.slice(0, character))[0].length;
  for (const next of lines.slice(line + 1).filter(meaningful)) {
    if (columnOf(next) < column) break;
    const key = columnOf(next) === column && KEY.exec(next.slice(column));
    if (key) found.push(key[1].replace(/^["']|["']$/g, ''));
  }
  return found;
}

/**
 * What can be written at a position. `controls` adds control ids to the schema's own. Without `schema`, only part
 * ids are offered, for an editor whose YAML server does the rest.
 */
export function complete(text, position, {controls = [], schema = true} = {}) {
  const where = place(upTo(text, position));
  if (where.nothing) return [];
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  const {line, character} = position;
  const written = lines[line] ?? '';
  const before = written.slice(0, character);
  const rest = /^[\w.$-]*/.exec(written.slice(character))[0];
  const colon = /^\s*:/.test(written.slice(character + rest.length));

  // Something already follows: inserting here would run into it, unless it is a key's own name being replaced.
  // Between brackets, what follows may be on a later line.
  const after = [written.slice(character + rest.length), ...where.flow ? lines.slice(line + 1) : []];
  if (!(rest && colon) && !/^([,}\]]|$)/.test(after.map(l => bare(l).out).join('\n').trimStart())) return [];

  // What is being replaced: a word, or, for a part's id, which may hold spaces, all of the item so far.
  const spanning = wantsPart(where) && /(->|^\s*-\s|[[,]|[\w"']:\s)\s*([^[\]{},:>]*)$/.exec(before);
  let word = spanning ? spanning[2] : WORD.exec(before)[0];
  // A part's id may hold spaces, but one that ends in a space is finished.
  if (/\S\s+-?$/.test(word)) return [];
  let lead = before.slice(0, before.length - word.length);
  if (word.startsWith('-') && !lead.trim()) {
    // A dash typed with no space after it yet.
    lead += '-';
    word = word.slice(1);
  } else if (word.startsWith('-')) return [];
  // A new word can only start a line or follow something that leaves room for it.
  const earlier = [...lines.slice(0, line).map(l => bare(l).out), bare(lead).out].join('\n').trimEnd();
  const blank = !lead.trim();
  if (where.flow ? !/([[{,:]|->)$/.test(earlier) : !blank && !/(:|->|^\s*(-\s+)*-)$/.test(bare(lead).out.trimEnd())) return [];
  if (!where.flow && blank && !fits(lines, line, lead.length, where.parent)) return [];
  // A line inside brackets still has to be indented under what holds them.
  if (where.flow && blank && lead.length <= where.indent) return [];

  const start = character - word.length;
  const space = /(:|->|-)$/.test(written.slice(0, start)) ? ' ' : '';
  const range = {start: {line, character: start}, end: {line, character: character + rest.length}};
  const items = new Map();
  const offer = (label, kind, newText = label, documentation) => items.has(label) || items.set(label,
    {label, kind: KIND[kind], textEdit: {range, newText: space + newText}, ...(documentation && {documentation})});
  // In a block, a value needs a dash, a colon or an arrow before it.
  const values = where.flow || !blank;
  if (values && wantsPart(where)) {
    const list = where.value && where.path.at(-1) === 'contains';
    for (const id of partIds(text)) {
      const name = /^[\w.-]+$/.test(id) ? id : JSON.stringify(id);
      offer(id, 'id', list ? `[${name}]` : name);
    }
  }
  if (schema) {
    // `a -> b: HTTPS` is short for the protocol, which the schema cannot say of a string.
    const short = where.value && where.path.length === 3 && where.path[0] === 'connects';
    const here = short ? expand(SCHEMA.definitions.protocol) : schemaAt(where.path);
    if (values) {
      for (const value of here.flatMap(s => s.enum ?? [])) offer(value, 'value');
      if (here.some(s => s.enum?.includes('SEC-PIN-01'))) for (const id of controls) offer(id, 'value');
    }
    // Keys start a line, or follow a comma, a bracket or a dash: not a colon or an arrow.
    if (!where.value && !/(:|->)\s*$/.test(lead)) {
      const taken = new Set([...where.seen ?? [], ...keysAfter(lines, position, where.flow)]);
      for (const s of here) for (const [key, child] of Object.entries(s.properties ?? {})) {
        if (taken.has(key) || taken.has(ALSO[key]) || !Object.keys(child).length) continue;
        offer(key, 'key', colon ? key : `${key}: `, describe(expand(child)));
      }
    }
  }
  return [...items.values()];
}

/** The schema's description of the key under the position, or null. */
export function hover(text, {line, character}) {
  const written = text.split('\n')[line] ?? '';
  const before = WORD.exec(written.slice(0, character))[0], after = /^[\w.$-]*/.exec(written.slice(character))[0];
  const end = character + after.length;
  if (!(before + after) || !/^\s*:/.test(written.slice(end))) return null;
  const where = place(upTo(text, {line, character: end + written.slice(end).indexOf(':') + 1}));
  if (where.nothing || !where.path) return null;
  const path = where.path.at(-1) === before + after ? where.path : [...where.path, before + after];
  return describe(schemaAt(path)) || null;
}
