// The zoned design the change tests vary.
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const BLOCK = `title: Shop
expose: web
nodes:
  web: {type: webclient, zone: app}
  api: {type: service, zone: app}
  db:  {type: database, zone: data}
connects:
  - web -> api: HTTPS
  - api -> db: TLS
`;
export const DESIGN = `title: Zoned shop
blocks: {source: ./blocks}
environments:
  staging: {}
  prod: {name: Production, production: true}
zones:
  dmz: {cloud: azure}
  app: {cloud: azure}
  data: {cloud: aws}
controls: [SEC-ZONE-01, SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04]
nodes:
  customer: {type: actor, zone: internet}
  edge: {type: network, guards: [internet, dmz]}
  inner: {type: network, guards: [dmz, app]}
  datafw: {type: network, guards: [app, data]}
  waf: {type: network, zone: dmz, environment: prod}
  shop-staging: {use: shop, environment: staging}
  shop-prod: {use: shop, environment: prod}
connects:
  - customer -> waf: HTTPS
  - waf -> shop-prod: HTTPS
`;

/** `edit` is text to text, or a [from, to] pair that must be found. Returns the design's path. */
export function design(edit = text => text, {block = text => text, files = {}} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'changes-'));
  const apply = (change, text) => {
    if (typeof change === 'function') return change(text);
    if (!text.includes(change[0])) throw new Error(`the fixture has no '${change[0]}'`);
    return text.replace(change[0], change[1]);
  };
  mkdirSync(join(dir, 'blocks'));
  writeFileSync(join(dir, 'blocks', 'shop.yaml'), apply(block, BLOCK));
  writeFileSync(join(dir, 'design.tenet.yaml'), apply(edit, DESIGN));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), {recursive: true});
    writeFileSync(join(dir, name), text);
  }
  return join(dir, 'design.tenet.yaml');
}
