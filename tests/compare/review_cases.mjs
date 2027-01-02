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
