/** The rules a firewall really has, read from tenet's common CSV format. */
import {readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {basename} from 'node:path';
import {spanOf} from './deployed-compare.mjs';

const COLUMNS = ['firewall', 'source', 'destination', 'protocol', 'port', 'action'];
/** The columns that are read; any other is named in the report. */
const KNOWN = [...COLUMNS, 'order', 'name', 'enabled', 'disabled', 'status', 'state'];
const ANY = ['any', '*', 'internet'];
const PROTOCOLS = {tcp: 'tcp', udp: 'udp', icmp: 'icmp', any: 'any', all: 'any', '*': 'any', '-1': 'any'};
// A host name has a dot. A single word is as likely an object group or a service tag, which is not read.
const HOST = /^(?=.*[a-z])[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+\.?$/i;

/** Rows of fields, each with the line it starts on. Quoted fields may hold commas, quotes and line breaks. */
function rows(text, fail) {
  const out = [];
  let row = [], field = '', quoted = false, closed = false, line = 1, start = 1;
  const next = () => { row.push(field); field = ''; closed = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') line++;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') field += text[++i];
      else if (c === '"') [quoted, closed] = [false, true];
      else field += c;
    } else if (c === ',') next();
    else if (c === '\n') { next(); out.push({fields: row, line: start}); row = []; start = line; }
    else if (c === '\r' || closed && (c === ' ' || c === '\t')) continue;
    else if (closed) fail(`line ${start}: there is text after a closing quote`);
    else if (c === '"' && !field) quoted = true;
    else field += c;
  }
  // Everything after it would otherwise be one field, and those rules gone without a word.
  if (quoted) fail(`line ${start}: a quote is never closed`);
  if (field || row.length) { next(); out.push({fields: row, line: start}); }
  return out.filter(r => r.fields.some(f => f.trim()));
}

const NEGATES = /^(not|except|excluding|excludes?|excluded|negated?|but|minus|without|other|than)$|[!()]/i;
/** Something that holds an address and is not one: what is around it may turn it round. */
const HOLDS_ADDRESS = /(\d{1,3}\.){3}\d{1,3}|[0-9a-f]*:[0-9a-f]*:/i;

/** A netmask or wildcard mask such as 255.255.0.0 or 0.0.255.255: ones then zeroes, or zeroes then ones. */
function isMask(word) {
  if (isIP(word) !== 4) return false;
  const bits = word.split('.').map(part => Number(part).toString(2).padStart(8, '0')).join('');
  return /^(1*0*|0*1*)$/.test(bits);
}

/** One cell of addresses: {spans, unknown}, and the text to show. */
function addresses(cell, negated, known) {
  const words = cell.split(/[\s;]+/).filter(Boolean);
  const out = {spans: [], unknown: !words.length};
  const text = [];
  let odd = false;
  for (const [i, word] of words.entries()) {
    const all = ANY.includes(word.toLowerCase());
    const span = spanOf(all ? 'any' : word, {host: (HOST.test(word) || known.has(word.toLowerCase())) && !isIP(word)});
    if (span) out.spans.push(span);
    else {
      out.unknown = true;
      odd ||= HOLDS_ADDRESS.test(word);
    }
    // After an address, a mask changes what it means; alone, only 0.0.0.0 cannot be an address.
    const after = i > 0 && isIP(words[i - 1].split('/')[0]) === 4;
    odd ||= word === '0.0.0.0' || after && (isMask(word) || /^0\.\d+\.\d+\.\d+$/.test(word));
    text.push(all ? 'any' : word);
  }
  // A negation turns the rest inside out, and a mask changes what the address before it means: none of the cell is cover.
  if (negated || odd || words.some(word => NEGATES.test(word))) Object.assign(out, {spans: [], unknown: true});
  return {...out, text: text.join(' ')};
}

/** The transports and ports of a rule, as spans of one line: TCP, then UDP, then everything else. */
function ports(protocol, port) {
  const transport = PROTOCOLS[protocol.trim().toLowerCase()];
  const words = port.split(/[\s;,]+/).filter(Boolean);
  const every = words.length === 1 && ANY.includes(words[0].toLowerCase());
  const unknown = {spans: [], unknown: true};
  if (!transport) return unknown;
  if (transport === 'icmp') return {spans: [[131072n, 131073n]], unknown: false};
  if (transport === 'any' && (every || !words.length)) return {spans: [[0n, 196608n]], unknown: false};
  const ranges = every ? [[0, 65535]] : words.map(word => {
    const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(word);
    const [from, to] = match ? [Number(match[1]), Number(match[2] ?? match[1])] : [1, 0];
    return from <= to && to <= 65535 ? [from, to] : null;
  });
  if (!ranges.length || ranges.includes(null)) return unknown;
  const at = transport === 'tcp' ? [0n] : transport === 'udp' ? [65536n] : [0n, 65536n];
  return {spans: at.flatMap(base => ranges.map(([from, to]) => [base + BigInt(from), base + BigInt(to) + 1n])), unknown: false};
}

/** For each column that can turn a rule off: the words for "it is in force" and "it is not". Another word is refused. */
const YES = ['true', 'yes', 'y', 't', '1', 'on', 'x'];
const NO = ['false', 'no', 'n', 'f', '0', 'off'];
const ON = ['enabled', 'enable', 'active', 'on', ''];
const OFF = ['disabled', 'disable', 'inactive', 'expired', 'off'];
const SWITCHES = {
  enabled: {on: [...YES, 'enabled', 'enable'], off: [...NO, 'disabled', 'disable']},
  disabled: {on: [...NO, 'enabled', ''], off: [...YES, 'disabled', 'disable']},
  status: {on: ON, off: OFF},
  state: {on: ON, off: OFF},
};
const MASK = /mask|wildcard|prefix.?len/;
/** Which sides a negation column turns round: all of them unless its name says one. */
const sidesOf = column => /^(source|src)/.test(column) ? ['source'] : /^(destination|dest|dst)/.test(column) ? ['destination'] : ['source', 'destination', 'ports'];

/** `hosts` are the single-word host names the design uses; any other single word is not read. */
export function readDeployed(paths, firewalls, hosts = []) {
  const known = new Set(hosts.map(host => host.toLowerCase()));
  const rules = [], files = [], ordered = new Map();
  for (const path of paths) {
    const name = basename(path);
    const fail = message => { throw Object.assign(new Error(message), {file: path}); };
    let content;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      fail(`it cannot be read (${error.code})`);
    }
    const [head, ...body] = rows(content.replace(/^\uFEFF/, ''), fail);
    const columns = (head?.fields ?? []).map(field => field.trim().toLowerCase());
    const lacking = COLUMNS.filter(column => !columns.includes(column));
    if (lacking.length) fail(`it needs the columns ${COLUMNS.join(', ')}; it has no ${lacking.join(', ')}`);
    const twice = columns.find((column, i) => KNOWN.includes(column) && columns.indexOf(column) !== i);
    if (twice) fail(`there is more than one column called ${twice}`);
    if (!body.length) fail('it holds no rules');
    let disabled = 0;
    for (const {fields, line} of body) {
      if (fields.slice(columns.length).some(field => field.trim()))
        fail(`line ${line}: it has more fields than the header; quote a list such as "80,443"`);
      const cell = column => String(fields[columns.indexOf(column)] ?? '').trim();
      // A rule that is off allows nothing, and must not stand as one in place.
      const off = Object.entries(SWITCHES).filter(([column]) => columns.includes(column)).map(([column, {on, off}]) => {
        const value = cell(column).toLowerCase();
        if (!on.includes(value) && !off.includes(value)) fail(`line ${line}: "${column}" does not say whether the rule is in force: '${value}'`);
        return off.includes(value);
      });
      if (off.includes(true)) { disabled++; continue; }
      const mask = columns.find((column, i) => MASK.test(column) && String(fields[i] ?? '').trim());
      if (mask) fail(`line ${line}: the column '${mask}' holds a mask, which changes what an address means; write addresses as CIDR ranges`);
      const firewall = cell('firewall'), action = cell('action').toLowerCase();
      if (!firewalls.has(firewall)) fail(`line ${line}: the design has no firewall called '${firewall}'`);
      if (action !== 'allow' && action !== 'deny') fail(`line ${line}: "action" is "allow" or "deny", not '${action}'`);
      const negated = new Set(columns.flatMap((column, i) =>
        /negat/.test(column) && !['', ...NO].includes(String(fields[i] ?? '').trim().toLowerCase()) ? sidesOf(column) : []));
      const [source, destination] = ['source', 'destination'].map(side => addresses(cell(side), negated.has(side), known));
      const service = negated.has('ports') ? {spans: [], unknown: true} : ports(cell('protocol'), cell('port'));
      const written = columns.includes('order') ? cell('order') : '';
      if (written && !/^\d{1,9}$/.test(written)) fail(`line ${line}: "order" is a whole number, the lowest matched first, not '${written}'`);
      const order = written ? Number(written) : null;
      // Which rule comes first is known for all of a firewall's rules or for none.
      const given = ordered.get(firewall) ?? {by: order !== null, path};
      if (given.by !== (order !== null)) fail(`line ${line}: "order" is given on every rule of '${firewall}' or on none`);
      // Each export numbers its own rules, so two cannot be put in one order.
      if (given.by && given.path !== path) fail(`line ${line}: '${firewall}' is ordered in ${basename(given.path)} too; put a firewall's ordered rules in one file`);
      ordered.set(firewall, given);
      const where = `${name} line ${line}`;
      rules.push({firewall, action, order, source, destination, ports: service, where,
        name: columns.includes('name') ? cell('name') : '',
        text: {source: source.text, destination: destination.text, protocol: cell('protocol'), port: cell('port')}});
    }
    files.push({name, count: body.length - disabled, disabled,
      unread: columns.filter(column => column && !KNOWN.includes(column) && !/negat/.test(column) && !MASK.test(column))});
  }
  return {rules, files};
}
