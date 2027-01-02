// The designs whose lists and pictures are recorded from today's tool (record_review.mjs). Development only.
const NODES = extra => `nodes:
  user: {type: actor, zone: internet}
  web: {type: service, environment: prod, zone: dmz}
  api: {type: service, environment: prod, zone: app}
  db: {type: database, environment: prod, zone: data}
  partner: {type: system, zone: external}
${extra}`;
const ZONED = `environments: {prod: {name: Production, production: true}, test: {}}
zones: {dmz: {name: DMZ, dmz: true}, app: {name: App}, data: {name: Data}}
`;
const design = ({title = 'Shop', top = '', nodes = '', connects = ''} = {}) => `title: ${JSON.stringify(title)}
${ZONED}${top}${NODES(`  edge: {type: network, guards: [internet, dmz]}
  inner: {type: network, guards: [dmz, app]}
${nodes}`)}connects:
  - user -> web: HTTPS
  - web -> api: HTTPS
  - api -> db: PostgreSQL
  - api -> partner: HTTPS
${connects}`;

const finding = (element, control, message, more = {}) =>
  ({severity: 'error', source: 'enforce', element, control, message, file: null, line: null, ...more});
const ALL = '[SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]';
const ids = {web: 'r-user-web', api: 'r-web-api', db: 'r-api-db', partner: 'r-api-partner'};

export const CASES = [
  {name: 'landing zones', example: 'landing-zones'},
  {name: 'context view', example: 'context-view'},
  {name: 'no zone rule checks it', design: design()},
  {name: 'all rules asked', design: design({top: `controls: ${ALL}\n`}), findings: []},
  {name: 'some rules asked', design: design({top: 'controls: [SEC-ZONE-01]\n'}), findings: []},
  {name: 'failed, to validate and waived', design: design({top: `controls: ${ALL}\n`}), findings: [
    finding(ids.web, 'SEC-ZONE-01', 'no firewall'),
    finding(ids.api, 'SEC-ZONE-02', 'cannot be read', {severity: 'warning', unverified: true}),
    finding(ids.db, 'SEC-ZONE-03', 'open (waived by security until 2999-01-01)', {severity: 'warning'}),
    finding(null, null, 'a | pipe and `ticks` *here* <b>', {severity: 'warning', unverified: true}),
    finding('web', 'b-control', 'second', {severity: 'warning', unverified: true}),
    finding('web', 'B-control', 'third', {severity: 'warning', unverified: true}),
    finding('web', 'a_control', 'fourth   with\n\tspace', {severity: 'warning', unverified: true}),
    finding('web', '', 'a control with no name', {severity: 'warning', unverified: true})]},
  {name: 'checks did not run', design: design({top: `controls: ${ALL}\n`}), findings: [], ran: false},
  {name: 'hostile text, and two parts of one name', design: design({title: 'A <b> | [x](y) ‮ title',
    nodes: '  api2: {type: service, name: api, environment: prod, zone: app}\n', connects: '  - web -> api2: "gRPC | x"\n'})},
  {name: 'an actor with several hops', design: design().replace('  - user -> web: HTTPS\n', '') +
    'relationships:\n  - {unique-id: uses, protocol: HTTPS, relationship-type: {interacts: {actor: user, nodes: [web, api]}}}\n', findings: [
    finding('uses', 'SEC-ZONE-01', 'only [user -> api] is wrong')]},
  {name: 'no firewall', design: design().replace(/  (edge|inner):.*\n/g, '')},
  {name: 'no zones', design: 'nodes:\n  a: {type: service}\n  b: {type: service}\nconnects: [a -> b: HTTPS]\n'},
];

// ---- the zone grid ----------------------------------------------------------------------------------------------------

const block = (title, expose, nodes, connects) => `title: ${title}\nexpose: ${expose}\nnodes:\n${nodes.map(n => `  ${n}\n`).join('')}${connects.length ? 'connects:\n' : ''}${connects.map(c => `  - ${c}\n`).join('')}`;
const svc = (id, zone, more = '') => `${id}: {type: service, zone: ${zone}${more}}`;
const BLOCKS = {
  'blocks/shop.yaml': block('Shop', 'web', [svc('web', 'dmz'), svc('api', 'app'), svc('db', 'data')], ['web -> api: HTTPS', 'api -> db: TLS']),
  'blocks/team/shop.yaml': block('Team shop', 'web', [svc('web', 'app')], []),
  'blocks/team-shop.yaml': block('Other team shop', 'web', [svc('web', 'app')], []),
};
const used = (uses, more = '') => `title: Blocks\nblocks: {source: ./blocks}\n${ZONED}controls: ${ALL}\nnodes:\n  user: {type: actor, zone: internet}\n` +
  `  shared: {type: service, environment: prod, zone: app}\n  after: {type: service, environment: prod, zone: data}\n${uses}connects:\n${more}`;
const LONG = 'A third party with a very long name indeed';
const walls = (list, zones) => `environments: {prod: {}, test: {}}\nzones: ${zones}\nnodes:\n${list}`;

CASES.push(
  {name: 'one block used once', files: BLOCKS, design: used('  one: {use: shop, environment: prod}\n',
    '  - user -> one: HTTPS\n  - one.api -> shared: gRPC\n  - shared -> after: TLS\n')},
  {name: 'one block twice and shared parts', files: BLOCKS, design: used('  one: {use: shop, environment: prod}\n  two: {use: shop, environment: test}\n  three: {use: team-shop, environment: prod}\n',
    '  - user -> one: HTTPS\n  - user -> two: HTTP\n  - one.api -> shared: gRPC\n  - two.api -> shared: REST\n  - shared -> after: TLS\n  - three -> after: TLS\n  - after -> three: back\n')},
  {name: 'blocks whose names make one file name', files: BLOCKS, design: used('  one: {use: team/shop, environment: prod}\n  two: {use: team-shop, environment: prod}\n',
    '  - user -> one: HTTPS\n  - one -> two: HTTPS\n')},
  {name: 'third parties wider than the grid', design: design({nodes: Array.from({length: 6}, (_, i) =>
    `  far${i}: {type: system, name: "${LONG} ${i}", zone: external}\n`).join(''), connects: '  - web -> far0: HTTPS\n  - far5 -> user: x\n'})},
  {name: 'two clouds, stacked firewalls and one environment', design: walls(`  a: {type: service, environment: prod, zone: dmz}
  b: {type: service, environment: prod, zone: data}
  c: {type: service, environment: test, zone: dmz}
  d: {type: service, environment: test, zone: other}
  w1: {type: network, guards: [dmz, data]}
  w2: {type: network, guards: [dmz, data]}
  w3: {type: network, guards: [azure, aws], environment: prod}
  w4: {type: network, guards: [prod, test]}
  w5: {type: network, guards: [data, dmz], environment: test}
connects: [a -> b: x, b -> a: y, c -> d: z, a -> c: w, d -> a: v]
`, '{dmz: {cloud: azure}, data: {cloud: aws}, other: {cloud: azure}}')},
  {name: 'lines side by side, across and climbing', design: walls(`  a: {type: service, environment: prod, zone: z1}
  b: {type: service, environment: prod, zone: z1}
  c: {type: service, environment: prod, zone: z1}
  d: {type: service, environment: prod, zone: z4}
  e: {type: service, environment: test, zone: z2}
  f: {type: service, environment: test, zone: z4}
connects: [a -> b: one, b -> a: two, a -> c: three, c -> d: four, d -> a: five, a -> f: six, f -> a: seven, e -> d: eight, b -> f: nine, e -> e: self, d -> d: ""]
`, '{z1: {}, z2: {}, z3: {}, z4: {}}')},
);

// ---- the context view -------------------------------------------------------------------------------------------------

const context = (nodes, connects, more = '') => `title: "Orders"\ncontext: {}\n${more}nodes:\n${nodes.map(n => `  ${n}\n`).join('')}` +
  `connects:\n${connects.map(c => `  - ${c}\n`).join('')}`;
const many = (count, prefix, spec) => Array.from({length: count}, (_, i) => `${prefix}${i}: ${spec}`);

CASES.push(
  {name: 'every area and status', design: context([
    'user: {type: actor, name: Customer}',
    'web: {type: service, status: new, notes: ["A first note that is long enough to be wrapped onto a second row of the box", Second]}',
    'api: {type: service, status: retiring}', 'db: {type: database, status: retained}', 'legacy: {type: system, status: out-of-scope}',
    'bank: {type: system, runtime: {external: true}, status: planned}', 'feed: {type: system, runtime: {external: true}}',
    'logs: {type: service, area: supporting, status: transitional}',
  ], ['user -> web: HTTPS', 'web -> api: {protocol: HTTPS, says: "Sends the order, with everything it needs to be priced and held"}',
    'api -> db: SQL', 'api -> bank: {protocol: HTTPS, status: new}', 'feed -> api: SFTP', 'web -> logs: x', 'legacy -> db: y'])},
  {name: 'many outside parts and many lines on one box', design: context([
    'hub: {type: service}', ...many(8, 'in', '{type: system, runtime: {external: true}}'), ...many(14, 'out', '{type: system, runtime: {external: true}}'),
    ...many(3, 'people', '{type: actor}'),
  ], [...Array.from({length: 8}, (_, i) => `in${i} -> hub: x`), ...Array.from({length: 14}, (_, i) => `hub -> out${i}: y`),
    ...Array.from({length: 3}, (_, i) => `people${i} -> hub: z`)])},
  {name: 'a part connected to itself, and several uses of one line', design: context(['a: {type: service}', 'b: {type: service}', 'c: {type: service}', 'd: {type: service}', 'e: {type: service}'],
    ['a -> a: poll', 'a -> b: one', 'b -> a: two', 'a -> e: three', 'e -> c: four', 'c -> a: five', 'd -> b: six'])},
  {name: 'groups, with other statuses inside', design: context([
    'user: {type: actor}', 'app: {type: system, name: App, contains: [web, api]}', 'web: {type: service, status: new}', 'api: {type: service, status: retiring}',
    'other: {type: system, name: Other, contains: [store]}', 'store: {type: database}',
  ], ['user -> web: HTTPS', 'web -> api: {protocol: HTTPS, status: planned}', 'api -> store: SQL'])},
  {name: 'two uses of a block in two environments', files: BLOCKS, design:
    `title: Blocks\ncontext: {}\nblocks: {source: ./blocks}\n${ZONED}nodes:\n  user: {type: actor, zone: internet}\n` +
    '  one: {use: shop, environment: prod}\n  two: {use: shop, environment: test}\nconnects:\n  - user -> one: HTTPS\n  - user -> two: HTTP\n'},
  {name: 'two uses of a block in one environment', files: BLOCKS, design:
    `title: Blocks\ncontext: {banner: "A banner that is long enough to take more than one row at the top right of the page, which it does"}\nblocks: {source: ./blocks}\n${ZONED}nodes:\n  user: {type: actor, zone: internet}\n` +
    '  one: {use: shop, environment: prod}\n  two: {use: shop, environment: prod}\nconnects:\n  - user -> one: HTTPS\n  - user -> two: HTTP\n',
    findings: [finding('one.api', 'SEC-LOG-01', 'missing'), finding(null, null, 'unsure', {severity: 'warning', unverified: true})], repoChecks: true},
  {name: 'a long title, unchecked', design: context(['a: {type: service}'], ['a -> a: x']).replace('"Orders"', JSON.stringify('A very long title '.repeat(8))), ran: false, findings: []},
);

// ---- journeys ---------------------------------------------------------------------------------------------------------

const journeys = (style, list) => `flow-style: ${style}\nflows:\n${list.map(([id, steps, name]) =>
  `  ${id}:\n${name ? `    name: ${name}\n` : ''}    steps:\n${steps.map(s => `      - ${s}\n`).join('')}`).join('')}`;
const ALL_STYLES = '[context, steps, zones]';
const STEPS = ['user -> web: Opens the shop', 'web -> api: Sends the basket', 'api -> db: Records the order', 'api -> partner: Books a delivery',
  'partner -> api: Says it is booked', 'api -> web: Confirms', 'web -> user: Shows the receipt'];
const shop = (style, list = [['order', STEPS, 'A shopper buys']], more = '') => design({connects: '  - api -> api: poll\n', top: more}) + journeys(style, list);
const flowed = (id, ...steps) => [id, steps];

CASES.push(
  {name: 'a journey in each style', design: shop(ALL_STYLES), findings: []},
  {name: 'failed, unsure and waived on the way', design: shop(ALL_STYLES, undefined, `controls: ${ALL}\n`), repoChecks: true, findings: [
    finding(ids.web, 'SEC-ZONE-01', 'no firewall'), finding(ids.api, 'SEC-ZONE-02', 'cannot be read', {severity: 'warning', unverified: true}),
    finding(ids.db, 'SEC-ZONE-03', 'open (waived by security until 2999-01-01)', {severity: 'warning'}),
    finding('order', 'SEC-FLOW-01', 'the journey fails'), finding('order', null, 'and is unsure', {severity: 'warning', unverified: true}),
    finding('edge', 'SEC-X', 'elsewhere')]},
  {name: 'a step to itself and a long range, not checked', design: shop(ALL_STYLES, [
    flowed('polls', 'api -> api: Polls', 'web -> api: one', 'web -> api: two', 'web -> api: three', 'web -> api: four', 'api -> web: five',
      'web -> api: six', 'api -> db: seven', 'web -> api: eight', 'web -> api: nine', 'web -> api: ten', 'web -> api: eleven', 'web -> api: twelve')]),
  ran: false, findings: []},
  {name: 'journeys on a design without zones', design: 'nodes:\n  a: {type: actor, name: Same}\n  b: {type: service, name: Same}\n  c: {type: database}\n  d: {type: system, runtime: {external: true}}\n' +
    'connects:\n  - a -> b: HTTPS\n  - b -> c: SQL\n  - d -> b: SFTP\n' +
    journeys('[context, steps]', [flowed('one', 'a -> b: Starts | <here>', 'b -> c: Stores', 'd -> b: Sends a long description of what this step does, long enough to be wrapped more than once on the page it is drawn on')])},
  {name: 'journey names that make awkward file names', design: shop('steps', [flowed('a.b', 'user -> web: x'), flowed('A-1', 'user -> web: x'),
    flowed(`${'long'.repeat(25)}`, 'user -> web: x'), flowed('ünïcode', 'user -> web: x')])},
  {name: 'journeys written as CALM writes them', design: shop('[steps, context]', [flowed('order', 'user -> web: x')]).replace(/flows:\n[\s\S]*$/, '') +
    `flows:\n  - unique-id: "../../etc"\n    name: Hostile\n    transitions:\n      - {relationship-unique-id: ${ids.api}, sequence-number: 2, description: second}\n` +
    `      - {relationship-unique-id: ${ids.web}, sequence-number: 1.5, description: first, direction: destination-to-source}\n` +
    '      - {relationship-unique-id: nothing, description: lost}\n      - {relationship-unique-id: nothing, sequence-number: 2}\n' +
    '  - {unique-id: "...", name: Dots, transitions: []}\n  - {unique-id: DOTS, transitions: []}\n  - {unique-id: dots, transitions: []}\n'},
  {name: 'the same connection in another environment', files: BLOCKS, design: used('  one: {use: shop, environment: prod}\n  two: {use: shop, environment: test}\n',
    '  - user -> one: HTTPS\n  - user -> two: HTTP\n') + journeys('[steps]', [flowed('order', 'user -> one: x', 'one.web -> one.api: y')])},
  {name: 'an actor step with several ends', design: design().replace('  - user -> web: HTTPS\n', '') +
    'relationships:\n  - {unique-id: uses, protocol: HTTPS, relationship-type: {interacts: {actor: user, nodes: [web, api]}}}\n' +
    'flow-style: [context, zones]\nflows:\n  - {unique-id: a, transitions: [{relationship-unique-id: uses, description: x}]}\n'},
);

CASES.push(
  {name: 'a long step under the journey grid', design: shop('zones', [flowed('order', 'user -> web:   The customer opens the shop and puts several things into the basket before deciding which of them to pay for today and which to keep  ')]), findings: []},
  {name: 'protocols that end in what only one side calls a space', design: design({connects: '  - web -> db: "odd\\u0085"\n  - user -> api: "bom\\uFEFF"\n'}), findings: []},
);

// ---- views ------------------------------------------------------------------------------------------------------------

const grouped = (nodes, connects) => `title: "Estate"\nnodes:\n${nodes.map(n => `  ${n}\n`).join('')}connects:\n${connects.map(c => `  - ${c}\n`).join('')}`;
const ESTATE = [
  'user: {type: actor, name: Customer}', 'shop: {type: system, name: Shop, contains: [web, api, jobs]}', 'web: {type: service}', 'api: {type: service}',
  'jobs: {type: system, name: Jobs, contains: [mailer]}', 'mailer: {type: service}', 'data: {type: system, name: Data, contains: [db, store]}',
  'db: {type: database}', 'store: {type: database}', 'gate: {type: service}', 'partner: {type: system, runtime: {external: true}}',
];
const LINKS = ['user -> gate: HTTPS', 'gate -> web: {protocol: HTTPS, controls: [SEC-ZONE-01]}', 'gate -> api: {protocol: gRPC}',
  'gate -> db: SQL', 'gate -> partner: HTTPS', 'web -> api: HTTPS', 'api -> db: {protocol: SQL, controls: [SEC-ZONE-02]}',
  'web -> store: {protocol: SQL, controls: [SEC-ZONE-02]}', 'mailer -> partner: SMTP', 'db -> api: {protocol: TLS}'];

CASES.push(
  {name: 'views with a front door', design: grouped(ESTATE, LINKS), views: true, findings: [
    finding('mailer', 'SEC-LOG-01', 'no logs'), finding('r-web-store', 'SEC-ZONE-02', 'in the clear'), finding('store', 'X', 'a warning', {severity: 'warning'})]},
  {name: 'views with no front door, failing between boxes', design: grouped(ESTATE.filter(n => !n.startsWith('gate') && !n.startsWith('user')),
    LINKS.filter(l => !l.includes('gate') && !l.includes('user'))), views: true, findings: [finding('r-api-db', 'SEC-ZONE-02', 'in the clear'),
    finding(null, null, 'about the whole design')]},
  {name: 'views of many groups in rows', design: grouped(
    [...Array.from({length: 14}, (_, i) => `g${i}: {type: system, name: "A group with quite a long name ${i}", contains: [p${i}]}`),
      ...Array.from({length: 14}, (_, i) => `p${i}: {type: service}`)],
    [...Array.from({length: 13}, (_, i) => `p0 -> p${i + 1}: HTTPS`), 'p13 -> p0: back', 'p12 -> p1: "a protocol with a long name"', 'p5 -> p6: x', 'p9 -> p2: y']),
  views: true, ran: false, findings: []},
  {name: 'no views without groups', design: grouped(['a: {type: service}', 'b: {type: service}'], ['a -> b: x']), views: true},
  {name: 'groups that contain each other', design: grouped(['a: {type: system, contains: [b]}', 'b: {type: system, contains: [a]}', 'c: {type: service}'], ['c -> a: x']), views: true},
  {name: 'two groups with one view name', design: grouped(['Data: {type: system, contains: [a]}', 'data: {type: system, contains: [b]}', 'a: {type: service}', 'b: {type: service}'], ['a -> b: x']), views: true},
  {name: 'views of the context example', example: 'context-view', views: true},
  {name: 'views of the landing zones', example: 'landing-zones', views: true},
);
