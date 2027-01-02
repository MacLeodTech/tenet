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
