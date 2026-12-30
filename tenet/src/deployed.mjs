/** The rules a firewall really has, read from tenet's common CSV format. */
import {readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {basename} from 'node:path';
import {spanOf} from './deployed-compare.mjs';

const COLUMNS = ['firewall', 'source', 'destination', 'protocol', 'port', 'action'];
const ANY = ['any', '*', 'internet'];
const PROTOCOLS = {tcp: 'tcp', udp: 'udp', icmp: 'icmp', any: 'any', all: 'any', '*': 'any', '-1': 'any'};
// A host name has a dot. A single word is as likely an object group or a service tag, which is not read.
const HOST = /^(?=.*[a-z])[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+\.?$/i;

/** Rows of fields, each with the line it starts on. Quoted fields may hold commas, quotes and line breaks. */
function rows(text) {
  const out = [];
  let row = [], field = '', quoted = false, line = 1, start = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') line++;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') field += text[++i];
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && !field) quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { out.push({fields: [...row, field], line: start}); row = []; field = ''; start = line; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) out.push({fields: [...row, field], line: start});
  return out.filter(r => r.fields.some(f => f.trim()));
}

/** One cell of addresses: {spans, names, unknown, any}, and the text to show. */
function addresses(cell) {
  const words = cell.split(/[\s;]+/).filter(Boolean);
  const out = {spans: [], unknown: !words.length, text: []};
  for (const word of words) {
    const all = ANY.includes(word.toLowerCase());
    const span = spanOf(all ? 'any' : word, {host: HOST.test(word) && !isIP(word)});
    if (span) out.spans.push(span);
    else out.unknown = true;
    out.text.push(all ? 'any' : word);
  }
  return {...out, text: out.text.join(' ')};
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

export function readDeployed(paths, firewalls) {
  const rules = [], files = [];
  for (const path of paths) {
    const name = basename(path);
    const fail = message => { throw new Error(`${name}: ${message}`); };
    const [head, ...body] = rows(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const columns = (head?.fields ?? []).map(field => field.trim().toLowerCase());
    const lacking = COLUMNS.filter(column => !columns.includes(column));
    if (lacking.length) fail(`it needs the columns ${COLUMNS.join(', ')}; it has no ${lacking.join(', ')}`);
    if (!body.length) fail('it holds no rules');
    for (const {fields, line} of body) {
      const cell = column => String(fields[columns.indexOf(column)] ?? '').trim();
      const firewall = cell('firewall'), action = cell('action').toLowerCase();
      if (!firewalls.has(firewall)) fail(`line ${line}: the design has no firewall called '${firewall}'`);
      if (action !== 'allow' && action !== 'deny') fail(`line ${line}: "action" is "allow" or "deny", not '${action}'`);
      const [source, destination] = [addresses(cell('source')), addresses(cell('destination'))];
      const where = `${name} line ${line}`;
      rules.push({firewall, action, source, destination, ports: ports(cell('protocol'), cell('port')), where,
        name: columns.includes('name') ? cell('name') : '',
        text: {source: source.text, destination: destination.text, protocol: cell('protocol'), port: cell('port')}});
    }
    files.push({name, count: body.length});
  }
  return {rules, files};
}
