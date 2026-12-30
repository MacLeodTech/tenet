// The zoned design the zone tests share.
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const SHOP = `title: Shop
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
  data: {cloud: azure}
  fraud: {cloud: aws}
nodes:
  customer: {type: actor, zone: internet}
  payments: {type: service, zone: external, runtime: {external: true}}
  edge: {type: network, guards: [internet, dmz]}
  inner: {type: network, guards: [dmz, app]}
  datafw: {type: network, guards: [app, data]}
  waf: {type: network, zone: dmz, environment: prod}
  fraud: {type: service, zone: fraud, environment: prod}
  shop-staging: {use: shop, environment: staging}
  shop-prod: {use: shop, environment: prod}
connects:
  - customer -> waf: HTTPS
  - waf -> shop-prod: HTTPS
  - shop-prod.api -> fraud: HTTPS
  - shop-prod.api -> payments: HTTPS
  - shop-staging.api -> shop-prod.db: TLS
`;

/** A folder holding the block and the design; returns the design's path. */
export function write({replace, extra = ''} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'zones-'));
  mkdirSync(join(dir, 'blocks'));
  writeFileSync(join(dir, 'blocks', 'shop.yaml'), SHOP);
  let design = DESIGN;
  if (replace) {
    if (!design.includes(replace[0])) throw new Error(`the fixture has no '${replace[0]}'`);
    design = design.replace(replace[0], replace[1]);
  }
  const file = join(dir, 'design.tenet.yaml');
  writeFileSync(file, design + extra);
  return file;
}
