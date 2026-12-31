import './scratch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readDeployed} from '../src/deployed.mjs';
import {checkRules} from '../src/deployed-compare.mjs';

const HEAD = 'firewall,name,source,destination,protocol,port,action';
const walls = new Set(['fw', 'other']);
function file(text) {
  const path = join(mkdtempSync(join(tmpdir(), 'deployed-')), 'export.csv');
  writeFileSync(path, text);
  return path;
}
const read = (...rows) => readDeployed([file([HEAD, ...rows, ''].join('\n'))], walls);
const rule = (more = {}) => ({key: 'fw:a:b:TLS', firewall: 'fw', from: 'a', to: 'b', protocol: 'TLS', status: 'approved',
  source: ['10.0.1.0/24'], destination: ['10.0.2.4'], port: '5432/tcp', ...more});
const check = (rows, lines, own = ['10.0.1.0/24', '10.0.2.4']) => checkRules({rows, rules: read(...lines).rules, own});
const result = (lines, more) => check([rule(more)], lines).rows[0].result;
const beyond = (lines, rows = [rule()], own) => check(rows, lines, own).beyond.map(b => b.result);
const OK = 'fw,app-db,10.0.1.0/24,10.0.2.4,tcp,5432,allow';

test('a spreadsheet export is read: any column order, extra columns, mark and Windows line ends', () => {
  const path = file('\uFEFF"Action",Owner,Firewall,Source,Destination,Protocol,Port\r\nallow,"net, team",fw,"10.0.0.1; 10.0.0.2",Internet,ANY,"80, 443"\r\n\r\n');
  const got = readDeployed([path], walls);
  assert.equal(got.files[0].count, 1);
  assert.equal(got.rules[0].text.destination, 'any');
  assert.equal(got.rules[0].where, 'export.csv line 2');
});

test('what cannot be used is an error that names the line', () => {
  assert.throws(() => read('nope,x,any,any,tcp,1,allow'), /line 2.*no firewall called 'nope'/);
  assert.throws(() => read('fw,x,any,any,tcp,1,'), /line 2.*"allow" or "deny"/);
  assert.throws(() => readDeployed([file('firewall,source\n')], walls), /needs the columns/);
  assert.throws(() => readDeployed([file(`${HEAD}\n`)], walls), /holds no rules/);
});

test('in place, partly, missing and not checked', () => {
  assert.equal(result([OK]), 'in place');
  assert.equal(result(['fw,half,10.0.1.0/25,10.0.2.4,tcp,5432,allow']), 'partly');
  assert.equal(result(['fw,a,10.0.1.0/25,10.0.2.4,tcp,5432,allow', 'fw,b,10.0.1.128/25,10.0.2.4,tcp,5432,allow']), 'in place');
  assert.equal(result(['fw,x,10.0.9.0/24,10.0.2.4,tcp,5432,allow']), 'missing');
  assert.equal(result(['fw,udp,10.0.1.0/24,10.0.2.4,udp,5432,allow']), 'missing');
  assert.equal(result(['other,x,any,any,any,any,allow']), 'not checked');
});

test('a deny, an unreadable value, a host name or a missing value cannot be told', () => {
  assert.equal(result([OK, 'fw,block,10.0.1.7,any,any,any,deny']), 'cannot tell');
  assert.equal(result([OK, 'fw,block,10.0.9.0/24,any,any,any,deny']), 'in place');
  assert.equal(result(['fw,group,app-servers,10.0.2.4,tcp,5432,allow']), 'cannot tell');
  assert.equal(result(['fw,named,10.0.1.0/24,db.example.invalid,tcp,5432,allow']), 'cannot tell');
  assert.equal(result([OK, 'fw,group,any,app-servers,tcp,22,deny']), 'in place');
  assert.equal(result([OK], {port: null}), 'cannot tell');
});

test('internet as a source is in place for any or all of IPv4', () => {
  for (const source of ['any', '*', '0.0.0.0/0'])
    assert.equal(result([`fw,web,${source},10.0.2.4,tcp,5432,allow`], {source: 'any'}), 'in place', source);
  assert.equal(result(['fw,web,203.0.113.0/24,10.0.2.4,tcp,5432,allow'], {source: 'any'}), 'partly');
});

test('a rule to close reads still open or closed, and one not approved says when it is already open', () => {
  assert.equal(result([OK], {status: 'to close'}), 'still open');
  assert.equal(result(['fw,x,10.0.9.9,10.0.9.8,tcp,1,allow'], {status: 'to close'}), 'closed');
  assert.equal(result([OK], {status: 'not approved'}), 'open before approval');
  assert.equal(result(['fw,x,10.0.9.9,10.0.9.8,tcp,1,allow'], {status: 'not approved'}), 'not open');
  assert.deepEqual(beyond([OK], [rule({status: 'to close'})]), []);
});

test('wider than asked, not on the list, and rules of another project', () => {
  assert.deepEqual(beyond([OK]), []);
  assert.deepEqual(beyond(['fw,broad,10.0.0.0/16,10.0.2.4,tcp,5432,allow']), ['wider than asked']);
  assert.deepEqual(beyond(['fw,ports,10.0.1.0/24,10.0.2.4,tcp,5000-6000,allow']), ['wider than asked']);
  assert.deepEqual(beyond(['fw,ssh,10.0.9.9,10.0.2.4,tcp,22,allow']), ['not on the list']);
  assert.deepEqual(beyond(['fw,all,any,any,any,any,allow']), ['wider than asked']);
  const theirs = check([rule()], [OK, 'fw,theirs,172.16.0.1,172.16.0.2,tcp,22,allow', 'fw,their-web,any,172.16.0.3,tcp,443,allow']);
  assert.deepEqual([theirs.beyond, theirs.others], [[], 2]);
});

test('one real rule that serves several listed rules exactly is not wider', () => {
  const rows = [rule(), rule({key: 'fw:a:c:TLS', to: 'c', destination: ['10.0.2.5']})];
  const got = check(rows, ['fw,both,10.0.1.0/24,10.0.2.4 10.0.2.5,tcp,5432,allow'], ['10.0.1.0/24', '10.0.2.4', '10.0.2.5']);
  assert.deepEqual([got.rows.map(r => r.result), got.beyond], [['in place', 'in place'], []]);
});

test('a rule that may be the design\'s is listed as cannot tell, not counted as another\'s', () => {
  assert.deepEqual(beyond(['fw,group,any,app-servers,tcp,22,allow']), ['cannot tell']);
  assert.deepEqual(beyond(['fw,named,10.0.1.0/24,db.example.invalid,tcp,5432,allow']), ['cannot tell']);
});

test('IPv4 and IPv6 are not mixed, and many rows are quick', () => {
  assert.equal(result(['fw,six,2001:db8::/64,2001:db8::4,tcp,5432,allow']), 'missing');
  const many = Array.from({length: 5000}, (_, i) => `fw,r${i},10.0.1.${i % 256},10.0.2.4,tcp,5432,allow`);
  const started = Date.now();
  assert.equal(result(many), 'in place');
  assert.ok(Date.now() - started < 10000);
});

// The final review's findings: never "in place", or nothing extra, when it cannot be told.
const open = lines => check([rule()], lines);

test('a netmask after an address is not read as a second host', () => {
  for (const source of ['10.0.1.0 255.255.255.0', '10.0.1.0 0.0.0.255', '0.0.0.0 0.0.0.0'])
    assert.equal(result([`fw,x,${source},10.0.2.4,tcp,5432,allow`]), 'cannot tell', source);
  assert.equal(result([OK, 'fw,block,10.0.1.0 255.255.255.0,any,any,any,deny']), 'cannot tell');
  assert.deepEqual(beyond(['fw,ssh,any,10.0.2.0 255.255.255.0,tcp,22,allow']), ['cannot tell']);
});

test('a negated cell covers nothing', () => {
  for (const source of ['not 10.0.1.0/24', '! 10.0.1.0/24', 'any except 10.0.1.0/24', '10.0.1.0/24 !10.0.1.7'])
    assert.equal(result([`fw,x,${source},10.0.2.4,tcp,5432,allow`]), 'cannot tell', source);
  const path = file(`${HEAD},source-negate\nfw,x,10.0.1.0/24,10.0.2.4,tcp,5432,allow,true\n`);
  assert.equal(checkRules({rows: [rule()], rules: readDeployed([path], walls).rules, own: []}).rows[0].result, 'cannot tell');
});

test('a file that would lose rows or values is refused', () => {
  const refusedFile = (text, why) => assert.throws(() => readDeployed([file(text)], walls), why);
  refusedFile(`${HEAD},note\n${OK},"note\nfw,x,any,any,any,any,allow\n`, /line 2.*quote is never closed/);
  refusedFile(`${HEAD}\nfw,"x"y,any,any,any,any,allow\n`, /line 2.*after a closing quote/);
  refusedFile('action,firewall,source,destination,protocol,port\nallow,fw,any,any,tcp,5432,22\n', /line 2.*more fields than the header/);
  refusedFile(`${HEAD},source\n${OK},any\n`, /more than one column called source/);
});

test('a disabled rule is not in force, and columns not read are named', () => {
  const path = file(`${HEAD},enabled,owner\n${OK},false,x\nfw,y,10.0.9.9,10.0.9.8,tcp,1,allow,true,x\n`);
  const got = readDeployed([path], walls);
  assert.equal(got.rules.length, 1);
  assert.deepEqual([got.files[0].disabled, got.files[0].unread], [1, ['owner']]);
  assert.equal(readDeployed([file(`${HEAD},disabled\n${OK},yes\n`)], walls).rules.length, 0);
});

test('what is certainly too much is said, whatever the unread value is', () => {
  assert.deepEqual(beyond(['fw,a,any GROUP,10.0.2.4,any,any,allow']), ['wider than asked']);
  assert.deepEqual(beyond(['fw,b,GROUP,10.0.2.4,tcp,22,allow']), ['not on the list']);
  assert.deepEqual(beyond(['fw,c,10.0.1.0/24,evil.example.com,any,any,allow']), ['not on the list']);
  assert.deepEqual(beyond(['fw,d,GROUP,10.0.2.4,tcp,5432,allow']), ['cannot tell']);
});

test('all of IPv4 written as a range is any, and any-sided rules of others are counted apart', () => {
  const got = open(['fw,web,0.0.0.0/0,172.16.0.9,tcp,443,allow']);
  assert.deepEqual([got.beyond, got.others, got.elsewhere.length], [[], 1, 1]);
});

test('access another approved rule needs is not "still open"', () => {
  for (const status of ['to close', 'not approved']) {
    const got = check([rule(), rule({key: 'fw:a:c:TLS', to: 'c', status})], [OK]);
    assert.equal(got.rows[1].result, 'still needed', status);
  }
});

test('an IPv4-mapped address is the IPv4 one, and a maybe is judged box by box', () => {
  assert.equal(result([OK, 'fw,block,::ffff:10.0.1.7,any,any,any,deny']), 'cannot tell');
  const two = {source: ['10.0.1.1', '10.0.1.2'], destination: ['10.0.2.4', '10.0.2.5']};
  assert.equal(result(['fw,x,10.0.1.1 GROUP,10.0.2.4,tcp,5432,allow'], two), 'cannot tell');
});

test('a short host name is read when the design uses it, and is otherwise a group', () => {
  const rows = [rule({destination: ['dbhost']})];
  const path = file(`${HEAD}\nfw,x,10.0.1.0/24,DbHost,tcp,5432,allow\n`);
  assert.equal(checkRules({rows, rules: readDeployed([path], walls, ['dbhost']).rules, own: []}).rows[0].result, 'in place');
  assert.equal(checkRules({rows, rules: readDeployed([path], walls).rules, own: []}).rows[0].result, 'cannot tell');
});

test('only what is left uncovered is shown', () => {
  const left = lines => check([rule()], lines).rows[0].open;
  assert.deepEqual(left(['fw,a,10.0.1.0/26,10.0.2.4,tcp,5432,allow']), ['10.0.1.64-10.0.1.255 -> 10.0.2.4 5432/tcp']);
  assert.deepEqual(left(['fw,a,10.0.1.0/25,10.0.2.4,tcp,5432,allow']), ['10.0.1.128/25 -> 10.0.2.4 5432/tcp']);
});

test('any-sided rules of others are listed, not only counted', () => {
  const got = check([rule()], [OK, 'fw,web,any,172.16.0.9,tcp,443,allow']);
  assert.deepEqual(got.elsewhere.map(r => r.name), ['web']);
});

test('a status column that says disabled leaves the rule out', () => {
  for (const [column, value] of [['status', 'Disabled'], ['state', 'inactive']])
    assert.equal(readDeployed([file(`${HEAD},${column}\n${OK},${value}\n`)], walls).rules.length, 0, column);
});

test('a cell of thousands of addresses is quick', () => {
  const many = Array.from({length: 2000}, (_, i) => `10.0.${i >> 8}.${i & 255}`).join(' ');
  const started = Date.now();
  assert.equal(result([`fw,big,${many},${many},tcp,"80,443,5432",allow`]), 'in place');
  assert.ok(Date.now() - started < 3000, `${Date.now() - started}ms`);
});

// The second review.
const csv = (extra, ...rows) => readDeployed([file([`${HEAD},${extra}`, ...rows, ''].join('\n'))], walls);
const read1 = (got, rows = [rule()]) => checkRules({rows, rules: got.rules, own: []}).rows[0].result;

test('any negation column that is set leaves nothing to cover', () => {
  for (const column of ['src-negate', 'src negated', 'dst_negate', 'service-negate', 'port-negate', 'negate'])
    assert.equal(read1(csv(column, `${OK},true`)), 'cannot tell', column);
});

test('a word that does not say on or off is refused', () => {
  for (const [column, value] of [['status', 'disable'], ['state', 'expired'], ['enabled', 'off'], ['enabled', 'disabled'], ['disabled', 'x'], ['disabled', 'on']])
    assert.equal(csv(column, `${OK},${value}`).rules.length, 0, `${column}=${value}`);
  for (const [column, value] of [['status', 'pending'], ['enabled', ''], ['enabled', 'maybe'], ['disabled', 'maybe']])
    assert.throws(() => csv(column, `${OK},${value}`), /line 2/, `${column}=${value}`);
  for (const [column, value] of [['status', 'active'], ['status', ''], ['enabled', 'Yes'], ['disabled', ''], ['disabled', 'no']])
    assert.equal(csv(column, `${OK},${value}`).rules.length, 1, `${column}=${value}`);
});

test('IPv6 sources count against a rule open to any', () => {
  const rows = status => [rule({source: 'any', destination: ['2001:db8::4'], status})];
  const got = source => readDeployed([file(`${HEAD}\nfw,x,${source},2001:db8::4,tcp,5432,allow\n`)], walls);
  assert.equal(read1(got('::/0'), rows('to close')), 'still open');
  assert.equal(read1(got('2001:db9::/32'), rows('not approved')), 'open before approval');
  assert.equal(read1(got('::/0'), rows('approved')), 'in place');
  assert.notEqual(read1(got('0.0.0.0/0'), rows('approved')), 'in place');
});

test('a listed host name excuses a single address, never a range', () => {
  const rows = [rule({destination: ['api.example.com']})];
  for (const destination of ['0.0.0.0/0', '172.16.0.0/12'])
    assert.equal(beyond([`fw,x,10.0.1.0/24,${destination},tcp,5432,allow`], rows).join(), 'not on the list', destination);
  // Both families are every address, the listed host's among them.
  for (const destination of ['any', '0.0.0.0/0 ::/0'])
    assert.equal(beyond([`fw,x,10.0.1.0/24,${destination},tcp,5432,allow`], rows).join(), 'wider than asked', destination);
  assert.deepEqual(beyond(['fw,x,10.0.1.0/24,172.16.0.1,tcp,5432,allow'], rows), ['cannot tell']);
});

test('an unread allow does not hide that a closed or unapproved rule is open', () => {
  const lines = ['fw,a,10.0.1.0/25,10.0.2.4,tcp,5432,allow', 'fw,g,GROUP,10.0.2.4,tcp,5432,allow'];
  assert.equal(result(lines, {status: 'to close'}), 'still open');
  assert.equal(result(lines, {status: 'not approved'}), 'open before approval');
});

test('other ways of writing a negation or a mask are not read as addresses', () => {
  for (const word of ['-10.0.1.7', '~10.0.1.7', '^10.0.1.7', 'not:10.0.1.7', 'EXCEPT:10.0.1.7', 'without 10.0.1.7', 'any other than 10.0.1.7'])
    assert.equal(result([`fw,x,10.0.1.0/24 ${word},10.0.2.4,tcp,5432,allow`]), 'cannot tell', word);
  assert.equal(result(['fw,x,10.0.1.0 0.0.254.0,10.0.2.4,tcp,5432,allow']), 'cannot tell');
  for (const column of ['source mask', 'wildcard', 'prefix-length'])
    assert.throws(() => csv(column, `${OK},255.0.0.0`), /mask/, column);
  assert.equal(csv('source mask', `${OK},`).rules.length, 1);
});

test('a lone address that looks like a mask is an address', () => {
  assert.equal(result([OK, 'fw,m,any,224.0.0.0,any,any,deny']), 'in place');
  assert.equal(result([OK, 'fw,b,255.255.255.255,any,any,any,deny']), 'in place');
});

test('a rule that may be one still lacking a value cannot be told', () => {
  assert.deepEqual(beyond([OK], [rule({port: null})]), ['cannot tell']);
  assert.deepEqual(beyond([OK], [rule({destination: null})]), ['cannot tell']);
  assert.deepEqual(beyond(['fw,x,any,any,any,any,allow'], [rule({destination: null})]), ['not on the list']);
});

test('a short name and its full name may be one host', () => {
  const rows = status => [rule({destination: ['dbhost'], status})];
  const got = readDeployed([file(`${HEAD}\nfw,x,10.0.1.0/24,dbhost.corp.example,tcp,5432,allow\n`)], walls);
  assert.equal(read1(got, rows('to close')), 'cannot tell');
});

test('a space after a closing quote is allowed', () => {
  assert.equal(read(`fw,"x" ,any,any,tcp,1,allow`).rules[0].name, 'x');
});

test('large cells inside wide listed ranges are quick, and what is left is cut short', () => {
  const hosts = (a, n, step = 1) => Array.from({length: n}, (_, i) => `10.${a}.${(i * step) >> 8}.${(i * step) & 255}`).join(' ');
  const wide = {source: ['10.1.0.0/16'], destination: ['10.2.0.0/16']};
  const started = Date.now();
  assert.equal(result([`fw,big,${hosts(1, 1200)},${hosts(2, 1200)},tcp,5432,allow`], wide), 'partly');
  assert.ok(Date.now() - started < 3000, `${Date.now() - started}ms`);
  const got = check([rule()], [`fw,odd,${hosts(0, 0)}10.0.1.1 10.0.1.3 10.0.1.5 10.0.1.7 10.0.1.9 10.0.1.11 10.0.1.13,10.0.2.4,tcp,5432,allow`]).rows[0].open;
  assert.equal(got.length, 6);
  assert.match(got[5], /^and \d+ more$/);
});

test('a range written first-last is read, and one that is backwards or mixed is not', () => {
  assert.equal(result(['fw,x,10.0.1.0-10.0.1.255,10.0.2.4,tcp,5432,allow']), 'in place');
  assert.equal(result(['fw,x,10.0.1.0-10.0.1.9,10.0.2.4,tcp,5432,allow']), 'partly');
  assert.equal(result([OK, 'fw,block,10.0.1.5-10.0.1.9,any,any,any,deny']), 'cannot tell');
  for (const source of ['10.0.1.9-10.0.1.0', '10.0.1.0-2001:db8::1', '10.0.1.0-255'])
    assert.equal(result([`fw,x,${source},10.0.2.4,tcp,5432,allow`]), 'cannot tell', source);
});

const ordered = (rows, more) => checkRules({rows: [rule(more)], own: ['10.0.1.0/24', '10.0.2.4'],
  rules: readDeployed([file([`${HEAD},order`, ...rows, ''].join('\n'))], walls).rules});
const orderedResult = (rows, more) => ordered(rows, more).rows[0].result;
const DENY_ALL = 'fw,end,any,any,any,any,deny';

test('with an order, a deny counts only against what comes after it', () => {
  assert.equal(orderedResult([`${OK},10`, `${DENY_ALL},999`]), 'in place');
  assert.equal(orderedResult([`${OK},10`, `${DENY_ALL},1`]), 'missing');
  assert.equal(orderedResult(['fw,d,10.0.1.0/25,any,any,any,deny,1', `${OK},10`]), 'partly');
  assert.equal(orderedResult([`${OK},10`, `${DENY_ALL},10`]), 'missing');   // at the same number the deny wins
  assert.equal(orderedResult(['fw,g,GROUP,any,any,any,deny,1', `${OK},10`]), 'cannot tell');
  assert.equal(orderedResult(['fw,g,GROUP,any,any,any,deny,20', `${OK},10`]), 'in place');
  assert.equal(orderedResult([`${OK},10`, `${DENY_ALL},1`], {status: 'to close'}), 'closed');
});

test('an allow that earlier denies shut off opens nothing', () => {
  for (const source of ['10.9.9.9', 'GROUP'])
    assert.deepEqual(ordered([`${DENY_ALL},1`, `fw,late,${source},10.0.2.4,tcp,22,allow,5`]).beyond, [], source);
  assert.deepEqual(ordered(['fw,d,10.9.0.0/16,any,any,any,deny,1', 'fw,x,10.9.9.9 10.8.8.8,10.0.2.4,tcp,22,allow,5']).beyond.map(b => b.result), ['not on the list']);
});

test('an order is a whole number, on every rule of a firewall or on none', () => {
  const bad = (text, why) => assert.throws(() => readDeployed([file(text)], walls), why);
  bad(`${HEAD},order\n${OK},first\n`, /line 2.*"order"/);
  bad(`${HEAD},order\n${OK},1\n${DENY_ALL},\n`, /every rule of 'fw'/);
  const [a, b] = [file(`${HEAD},order\n${OK},1\n`), file(`${HEAD}\n${DENY_ALL}\n`)];
  assert.throws(() => readDeployed([a, b], walls), /every rule of 'fw'/);
});

test('rules with thousands of scattered addresses on both sides are quick', () => {
  const scattered = net => Array.from({length: 3000}, (_, i) => `10.${net}.${(i * 2) >> 8}.${(i * 2) & 255}`).join(' ');
  const wide = {source: ['10.1.0.0/16'], destination: ['10.2.0.0/16']};
  const started = Date.now();
  assert.equal(result([`fw,a,${scattered(1)},${scattered(2)},tcp,5432,allow`, `fw,b,${scattered(1)},${scattered(2)},tcp,22,allow`,
    `fw,c,${scattered(1)},10.2.0.0/16,tcp,5432,deny`], wide), 'cannot tell');
  assert.ok(Date.now() - started < 3000, `${Date.now() - started}ms`);
});

test('the comparison agrees with trying every address and port, over random rules', () => {
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  const hosts = [0, 1, 2, 3, 4, 5], ports = [1, 2, 3];
  const some = list => { const got = list.filter(() => random(3) === 0); return got.length ? got : [list[random(list.length)]]; };
  const address = (net, list) => list.map(h => `10.0.${net}.${h}`);
  for (let round = 0; round < 1500; round++) {
    const listed = {s: some(hosts), d: some(hosts), p: ports[random(3)]};
    const withOrder = random(2) === 0;
    const real = Array.from({length: 1 + random(5)}, () => ({s: some(hosts), d: some(hosts), p: some(ports), deny: random(3) === 0, order: random(4)}));
    const rows = real.map((r, i) => `fw,r${i},${address(1, r.s).join(' ')},${address(2, r.d).join(' ')},tcp,"${r.p}",${r.deny ? 'deny' : 'allow'}${withOrder ? `,${r.order}` : ''}`);
    const holds = (r, s, d, p) => r.s.includes(s) && r.d.includes(d) && r.p.includes(p);
    const passes = (s, d, p) => real.some(r => !r.deny && holds(r, s, d, p)
      && !(withOrder && real.some(x => x.deny && x.order <= r.order && holds(x, s, d, p))));
    const all = listed.s.flatMap(s => listed.d.map(d => passes(s, d, listed.p)));
    const denied = !withOrder && real.some(x => x.deny && listed.s.some(s => listed.d.some(d => holds(x, s, d, listed.p))));
    const expected = denied ? 'cannot tell' : all.every(Boolean) ? 'in place' : all.some(Boolean) ? 'partly' : 'missing';
    const got = checkRules({rows: [rule({source: address(1, listed.s), destination: address(2, listed.d), port: `${listed.p}/tcp`})], own: [...address(1, hosts), ...address(2, hosts)],
      rules: readDeployed([file([`${HEAD}${withOrder ? ',order' : ''}`, ...rows, ''].join('\n'))], walls).rules});
    assert.equal(got.rows[0].result, expected, `round ${round}\n${rows.join('\n')}\n${JSON.stringify(listed)}`);
    const extra = real.map((r, i) => !r.deny && r.s.some(s => r.d.some(d => r.p.some(p => !(listed.s.includes(s) && listed.d.includes(d) && listed.p === p)
      && !(withOrder && real.some(x => x.deny && x.order <= r.order && holds(x, s, d, p)))))) ? `r${i}` : null).filter(Boolean);
    assert.deepEqual(got.beyond.map(b => b.rule.name), extra, `round ${round} beyond\n${rows.join('\n')}\n${JSON.stringify(listed)}`);
  }
});

// The third review: rule order with unread cells.
const run = (rows, listed = rule(), own = ['10.0.1.0/24', '10.0.2.4']) => checkRules({rows: [listed], own,
  rules: readDeployed([file([`${HEAD},order`, ...rows, ''].join('\n'))], walls).rules});

test('a cell part read and part unread may be more than the part read', () => {
  for (const more of ['host.corp', 'GRP']) {
    const shadowed = ['fw,d,10.0.1.5,any,any,any,deny,1', `fw,a,10.0.1.5 ${more},10.0.2.4,tcp,5432,allow,2`];
    assert.equal(run(shadowed, rule({status: 'to close'})).rows[0].result, 'cannot tell', more);
    assert.equal(run(shadowed, rule({status: 'not approved'})).rows[0].result, 'cannot tell', more);
    assert.equal(run(shadowed).rows[0].result, 'cannot tell', more);
    assert.equal(run(['fw,a,10.0.1.5,10.0.2.4,tcp,5432,allow,1', `fw,d,10.0.1.5 ${more},any,any,any,deny,2`, `${OK},3`]).rows[0].result, 'cannot tell', more);
  }
});

test('the first host name seen is still a name, after every IPv6 address', async () => {
  const {execFileSync} = await import('node:child_process');
  const code = `import {spanOf} from ${JSON.stringify(new URL('../src/deployed-compare.mjs', import.meta.url).href)};
    process.stdout.write(String(spanOf('first.corp')[0] > spanOf('::/0')[1]));`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code], {encoding: 'utf8'}), 'true');
});

test('what is open before every doubtful deny is open, or in place, whatever follows', () => {
  const rows = [`${OK},1`, 'fw,d,GRP,any,any,any,deny,2', 'fw,x,10.0.1.5,10.0.2.4,tcp,5432,allow,3'];
  assert.equal(run(rows, rule({status: 'to close'})).rows[0].result, 'still open');
  assert.equal(run(rows, rule({status: 'not approved'})).rows[0].result, 'open before approval');
  assert.equal(run(rows).rows[0].result, 'in place');
  assert.equal(run(['fw,d,GRP,any,any,any,deny,1', `${OK},2`], rule({status: 'to close'})).rows[0].result, 'cannot tell');
});

test('an earlier deny that leaves an excess standing does not hide it', () => {
  const wide = 'fw,g,GROUP,10.0.2.4,any,any,allow,5';
  const got = rows => run(rows).beyond.map(b => b.result);
  assert.deepEqual(got(['fw,d,any,any,tcp,23,deny,1', wide]), ['wider than asked']);
  // It may be that everything the group stands for is denied.
  assert.deepEqual(got(['fw,d,10.0.0.0/8,any,any,any,deny,1', wide]), ['cannot tell']);
  assert.deepEqual(got(['fw,d,any,any,any,any,deny,1', 'fw,a,any,any,any,any,allow,5']), []);
  assert.deepEqual(got(['fw,d,any,any,tcp,23,deny,1', 'fw,a,10.0.1.0/24,10.0.2.4,tcp,23 5432,allow,5']), []);
});

test('what is left is written a family at a time', () => {
  const open = real => run([`fw,x,${real},10.0.2.4,tcp,5432,allow,1`], rule({source: 'any', status: 'to close'})).rows[0].open;
  assert.deepEqual(open('0.0.0.0/0'), ['::/0 -> 10.0.2.4 5432/tcp']);
  assert.deepEqual(open('10.0.0.0/8'), ['0.0.0.0-9.255.255.255 -> 10.0.2.4 5432/tcp', '11.0.0.0-255.255.255.255 -> 10.0.2.4 5432/tcp', '::/0 -> 10.0.2.4 5432/tcp']);
  assert.deepEqual(open('0.0.0.0/0 ::/0'), []);
});

test('the order of one firewall comes from one file', () => {
  const [a, b] = [file(`${HEAD},order\n${OK},1\n`), file(`${HEAD},order\nfw,d,any,any,any,any,deny,1\n`)];
  assert.throws(() => readDeployed([a, b], walls), /'fw'.*one file/);
});

test('many ordered denies are quick', () => {
  const ip = (net, i) => `10.${net}.${i >> 8}.${i & 255}`;
  const time = (lines) => {
    const started = Date.now();
    run([...lines, 'fw,all,any,any,any,any,allow,100000']);
    const taken = Date.now() - started;
    assert.ok(taken < 5000, `${taken}ms`);
  };
  time(Array.from({length: 3000}, (_, i) => i % 2
    ? `fw,r${i},any,${ip(2, i)},tcp,${1000 + i},deny,${i}` : `fw,r${i},${ip(1, i)},any,any,any,deny,${i}`));
  const blocks = Array.from({length: 2000}, (_, i) => i < 1000
    ? `fw,s${i},${ip(3, i * 2)},any,any,any,deny,${i}` : `fw,t${i},any,${ip(4, i * 2)},any,any,deny,${i}`);
  time([...blocks, ...Array.from({length: 1000}, (_, i) => `fw,a${i},10.0.1.${i % 250},10.0.2.4,tcp,5432,allow,${5000 + i}`)]);
});

const doubts = got => got.beyond.map(b => b.doubt ?? null);
const ORDERED = `${HEAD},order`;
const byOrder = (rows, lines) => checkRules({rows, own: ['10.0.1.0/24', '10.0.2.4'],
  rules: readDeployed([file([ORDERED, ...lines, ''].join('\n'))], walls, ['web']).rules});

test('an extra opening an earlier unread deny may block still counts, and names that deny', () => {
  const lines = ['fw,app,10.0.1.0/24,10.0.2.4,tcp,5432,allow,2', 'fw,extra,10.0.1.9,10.0.2.4,tcp,22,allow,2'];
  const got = byOrder([rule()], [...lines, 'fw,block,some-group,10.0.2.4,tcp,22,deny,1']);
  assert.deepEqual(got.beyond.map(b => b.result), ['not on the list']);
  assert.deepEqual(doubts(got), [{denies: ['block'], name: false}]);
  // One that comes after, or is on another port, settles nothing.
  assert.deepEqual(doubts(byOrder([rule()], [...lines, 'fw,late,some-group,10.0.2.4,tcp,22,deny,3',
    'fw,other,some-group,10.0.2.4,tcp,80,deny,1'])), [null]);
  // Nor does a closing deny that is wholly read, where the file gives no order.
  assert.deepEqual(doubts(check([rule()], [OK, 'fw,extra,10.0.1.9,10.0.2.4,tcp,22,allow', 'fw,cleanup,any,any,any,any,deny'])), [null]);
});

test('one extra address that a listed host name may be is not called certain', () => {
  const got = byOrder([rule(), rule({key: 'w', source: ['web']})], ['fw,far,10.0.9.9,10.0.2.4,tcp,5432,allow,1']);
  assert.deepEqual(got.beyond.map(b => [b.result, b.doubt]), [['cannot tell', undefined]]);
});

test('still open says when another approved rule may need the same access under a host name', () => {
  for (const [needs, closes] of [['web', '10.0.1.5'], ['10.0.1.5', 'web']]) {
    const got = byOrder([rule({source: [needs]}), rule({key: 'j', status: 'to close', source: [closes]})],
      [`fw,old,${closes},10.0.2.4,tcp,5432,allow,1`]);
    assert.equal(got.rows[1].result, 'still open', needs);
    assert.equal(got.rows[1].doubt?.name, true, needs);
  }
  assert.equal(check([rule({status: 'to close'})], [OK]).rows[0].doubt, undefined);
});

test('a deny that may block a host name in the extra opening is named, and only a few are', () => {
  const lines = ['fw,extra,web,10.0.2.4,tcp,22,allow,9', ...[1, 2, 3, 4, 5].map(i => `fw,d${i},10.0.1.${i},10.0.2.4,tcp,22,deny,${i}`)];
  assert.deepEqual(doubts(byOrder([rule()], lines)), [{denies: ['d1', 'd2', 'd3', 'another'], name: false}]);
});

test('the note is there for a partly read allow, and for what "any" leaves open under a host name', () => {
  const partly = byOrder([rule()], ['fw,x,10.0.1.9,10.0.2.4 some-group,tcp,22,allow,2', 'fw,block,web,10.0.2.4,tcp,22,deny,1']);
  assert.deepEqual(partly.beyond.map(b => [b.result, b.doubt]), [['not on the list', {denies: ['block'], name: false}]]);
  const rows = [rule({status: 'not approved', source: 'any'}), rule({key: 'n', source: ['10.0.1.5']})];
  assert.equal(byOrder(rows, ['fw,old,web,10.0.2.4,tcp,5432,allow,1']).rows[0].doubt?.name, true);
  // Open to an address no approved rule has, whatever the name is: no note.
  assert.equal(byOrder(rows, ['fw,old,web,10.0.2.4,tcp,5432,allow,1', 'fw,o,10.0.1.9,10.0.2.4,tcp,5432,allow,1'])
    .rows[0].doubt, undefined);
});

test('a listed line that is open only by what a deny may block names that deny', () => {
  const rows = [rule({status: 'to close', source: 'any'})];
  const got = byOrder(rows, ['fw,old,web,10.0.2.4,tcp,5432,allow,2', 'fw,block,10.0.1.0/24,10.0.2.4,tcp,5432,deny,1']);
  assert.equal(got.rows[0].result, 'still open');
  assert.deepEqual(got.rows[0].doubt, {denies: ['block'], name: false});
});

test('a deny on a name is found for the unread side of a partly read allow', () => {
  const got = byOrder([rule()], ['fw,x,some-group,10.0.2.4,tcp,22,allow,2', 'fw,block,any,web,tcp,22,deny,1']);
  assert.deepEqual(doubts(got), [{denies: ['block'], name: false}]);
});

test('a doubtful deny that cannot block all of an opening does not hide it', () => {
  const lines = ['fw,old,10.0.1.0/24,10.0.2.4,tcp,5432,allow,5', 'fw,block,10.0.1.7,some-group,tcp,5432,deny,1'];
  assert.equal(byOrder([rule({status: 'to close'})], lines).rows[0].result, 'still open');
  assert.equal(byOrder([rule({status: 'not approved'})], lines).rows[0].result, 'open before approval');
  // What it may block is not certainly in place.
  assert.equal(byOrder([rule()], lines).rows[0].result, 'cannot tell');
  // Without an order, a deny that cannot reach an address leaves it open all the same.
  assert.equal(result([OK, 'fw,block,10.0.1.7,any,any,any,deny'], {status: 'to close'}), 'still open');
  // One that may block everything still leaves it in doubt, by group or by name.
  for (const deny of ['fw,block,some-group,10.0.2.4,tcp,5432,deny,1', 'fw,block,any,web,tcp,5432,deny,1'])
    assert.equal(byOrder([rule({status: 'to close'})], [lines[0], deny]).rows[0].result, 'cannot tell', deny);
});

test('many doubtful denies against many allows are quick', () => {
  const ip = (net, i) => `10.0.${net}.${i % 250}`;
  const started = Date.now();
  const got = result([...Array.from({length: 3000}, (_, i) => `fw,a${i},${ip(1, i)},10.0.2.4,tcp,5432,allow`),
    ...Array.from({length: 3000}, (_, i) => `fw,d${i},${ip(1, i)},grp${i},tcp,5432,deny`)], {status: 'to close'});
  assert.equal(got, 'cannot tell');
  assert.ok(Date.now() - started < 5000, `${Date.now() - started}ms`);
});

test('closing a rule against many ordered group denies is quick', () => {
  const ip = i => `10.0.1.${i % 250}`;
  const lines = [...Array.from({length: 3000}, (_, i) => `fw,d${i},grp${i},10.0.2.4,tcp,5432,deny,${i}`),
    ...Array.from({length: 3000}, (_, i) => `fw,a${i},${ip(i)},10.0.2.4,tcp,5432,allow,5000`)];
  const started = Date.now();
  assert.equal(byOrder([rule({status: 'to close'})], lines).rows[0].result, 'cannot tell');
  assert.ok(Date.now() - started < 5000, `${Date.now() - started}ms`);
});

const found = got => got.beyond.map(b => b.result);

test('an unread deny does not hide the read part of a partly read allow', () => {
  assert.deepEqual(found(byOrder([rule()], ['fw,blocklist,198.51.100.0/24,any,any,any,deny,1',
    'fw,x,10.0.1.9 GRP,10.0.2.4,tcp,22,allow,2'])), ['not on the list']);
});

test('a host name in a cell does not hide a pairing nobody asked for', () => {
  const rows = [rule(), rule({key: 'b', source: ['10.0.3.0/24'], destination: ['10.0.2.5']})];
  const line = 'fw,x,10.0.1.0/24,10.0.2.4 10.0.2.5 web,tcp,5432,allow';
  assert.deepEqual(found(byOrder(rows, [`${line},1`])), ['wider than asked']);
  assert.deepEqual(found(check(rows, [line])), ['wider than asked']);
  assert.deepEqual(found(byOrder(rows, ['fw,x,10.0.1.0/24 GRP,10.0.2.5,tcp,5432,allow,1'])), ['not on the list']);
});

test('a written range, or more addresses than listed host names could have, is certainly extra', () => {
  const rows = [rule(), rule({key: 'w', source: ['web']})];
  const allow = 'fw,x,10.0.9.8/30,10.0.2.4,tcp,5432,allow,2';
  assert.deepEqual(found(byOrder(rows, ['fw,d,10.0.9.9 10.0.9.11,any,any,any,deny,1', allow])), ['not on the list']);
  const many = n => Array.from({length: n}, (_, i) => `10.0.9.${i * 2}`).join(' ');
  assert.deepEqual(found(byOrder(rows, [`fw,x,${many(17)},10.0.2.4,tcp,5432,allow,2`])), ['not on the list']);
  assert.deepEqual(found(byOrder(rows, ['fw,x,10.0.9.8,10.0.2.4,tcp,5432,allow,2'])), ['cannot tell']);
});

test('a name among the addresses of a rule to close does not put them all in doubt', () => {
  const rows = [rule({status: 'to close', source: 'any', destination: ['10.0.2.0/24']})];
  const lines = ['fw,d,10.0.1.7,10.0.2.4 db,any,any,deny,1', 'fw,a,10.0.1.0/24 web,10.0.2.5,tcp,5432,allow,2'];
  assert.equal(byOrder(rows, lines).rows[0].result, 'still open');
});

test('only as much as the host names could stand for is said to be needed', () => {
  const rows = [rule({status: 'to close', source: 'any'}), rule({key: 'w', source: ['web']})];
  for (const source of ['any', '10.0.1.0/24'])
    assert.equal(byOrder(rows, [`fw,a,${source},10.0.2.4,tcp,5432,allow,1`]).rows[0].doubt, undefined, source);
  for (const source of ['10.0.1.5', '10.0.1.5 10.0.1.6'])
    assert.equal(byOrder(rows, [`fw,a,${source},10.0.2.4,tcp,5432,allow,1`]).rows[0].doubt?.name, true, source);
});

test('a draft rule is in place despite a deny that cannot block what is open before it', () => {
  const lines = ['fw,a,10.0.1.0/24,10.0.2.4,tcp,5432,allow,1', 'fw,d,GRP,10.0.2.4,tcp,5432,deny,2',
    'fw,b,10.0.1.0/24,10.0.2.4,tcp,5432,allow,3'];
  for (const status of ['draft', 'approved']) assert.equal(byOrder([rule({status})], lines).rows[0].result, 'in place', status);
});

test('both address families denied is all denied', () => {
  const got = byOrder([rule({status: 'to close', source: 'any'})],
    ['fw,d,0.0.0.0/0 ::/0,any,any,any,deny,1', 'fw,a,any,10.0.2.4,tcp,5432,allow,2']);
  assert.equal(got.rows[0].result, 'closed');
  assert.deepEqual(found(got), []);
});

test('denies and allows taken in turn are quick', () => {
  const ip = (net, i) => `10.${net}.${i >> 8}.${i & 255}`;
  const lines = Array.from({length: 8000}, (_, i) => i % 2
    ? `fw,a${i},${ip(3, i)},${ip(4, i)},tcp,443,allow,${i}` : `fw,d${i},${ip(1, i)},${ip(2, i)},tcp,${1000 + i},deny,${i}`);
  const started = Date.now();
  run([...lines, 'fw,all,any,any,any,any,allow,100000']);
  assert.ok(Date.now() - started < 8000, `${Date.now() - started}ms`);
});

test('a pairing no listed rule has under any name is certainly extra', () => {
  const rows = [rule({source: ['10.0.1.5'], port: '22/tcp', destination: ['10.0.2.4', '10.0.9.9']}),
    rule({key: 'w', source: ['web'], destination: ['10.0.2.4']})];
  assert.deepEqual(found(byOrder(rows, ['fw,x,10.0.1.5 web,10.0.9.9 10.0.2.4,tcp,5432,allow,1'])), ['wider than asked']);
  // Under the name it could be one: not certain.
  assert.deepEqual(found(byOrder(rows, ['fw,x,10.0.1.5,10.0.2.4,tcp,5432,allow,1'])), ['cannot tell']);
});

test('a host name with several addresses is not called certainly extra', () => {
  const rows = [rule({destination: ['api.example.com']})];
  for (const cell of ['203.0.113.10 203.0.113.20', '203.0.113.10 203.0.113.11', '203.0.113.10 2001:db8::10'])
    assert.deepEqual(found(check(rows, [`fw,x,10.0.1.0/24,${cell},tcp,5432,allow`])), ['cannot tell'], cell);
});

test('a host name no listed name or address could be is certainly extra', () => {
  const named = [rule({destination: ['api.example.com']})];
  const line = name => `fw,x,10.0.1.0/24,${name},tcp,5432,allow`;
  assert.deepEqual(found(check(named, [line('evil.example.net')])), ['not on the list']);
  // A short name may be the full one.
  assert.deepEqual(found(check(named, [line('api')])), ['cannot tell']);
  // A listed address on that side may be what the name stands for.
  assert.deepEqual(found(check([...named, rule({key: 'p'})], [line('evil.example.net')])), ['cannot tell']);
});

test('many ordered denies and allows against one broad rule are quick', () => {
  const ip = (net, i) => `10.${net}.${i >> 8}.${i & 255}`;
  const rows = [rule({source: ['10.1.0.0/16'], destination: ['10.2.0.0/16'], port: '443/tcp'})];
  const lines = Array.from({length: 8000}, (_, i) => i % 2
    ? `fw,a${i},${ip(1, i)},${ip(2, i)},tcp,443,allow,${i}` : `fw,d${i},GRP,${ip(2, i + 1)},tcp,443,deny,${i}`);
  const started = Date.now();
  byOrder(rows, lines);
  assert.ok(Date.now() - started < 12000, `${Date.now() - started}ms`);
});

test('many allows from different host names against group denies are quick', () => {
  const ip = (net, i) => `10.${net}.${i >> 8}.${i & 255}`;
  const lines = Array.from({length: 8000}, (_, i) => i % 2
    ? `fw,a${i},h${i}.example.com,${ip(2, i)},tcp,443,allow` : `fw,d${i},${ip(9, i)},GRP,tcp,443,deny`);
  const started = Date.now();
  byOrder([rule({status: 'to close', source: 'any', destination: ['10.2.0.0/16'], port: '443/tcp'})], lines.map(l => `${l},`));
  assert.ok(Date.now() - started < 8000, `${Date.now() - started}ms`);
});
