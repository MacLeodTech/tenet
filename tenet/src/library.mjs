import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
/** The group names the sample, the starter and their patterns use; other ids take their middle part. */
const DOMAINS = {log: 'audit', tls: 'transport', secret: 'secrets', layer: 'layering', net: 'network', pin: 'supply-chain'};
const domainOf = id => {
  const name = id.toLowerCase().replace('sec-', '').replace(/-[^-]*$/, '');
  return DOMAINS[name] ?? name;
};

export const RULE_WIDTH = 'SEC-FW-01';
/** The control whose findings are about one real firewall rule, which its waiver names. */
export const RULE_EXTRA = 'SEC-FW-02';

/** Each dir holds url-map.json, schemas/ and examples/, as controls/ does. Later dirs win. */
export function loadLibrary(dirs) {
  const controls = new Map();
  const urlMap = {};
  let limits;
  for (const dir of dirs) {
    if (!statSync(dir, {throwIfNoEntry: false})?.isDirectory()) throw new Error(`library ${dir} is not a directory`);
    const mapFile = join(dir, 'url-map.json');
    if (existsSync(mapFile))
      for (const [url, path] of Object.entries(readJson(mapFile))) urlMap[url] = resolve(dir, path);
    const examples = join(dir, 'examples');
    if (!existsSync(examples)) continue;
    for (const name of readdirSync(examples).filter(n => n.endsWith('.control.json')).sort()) {
      const {config, ...rest} = readJson(join(examples, name));
      const id = config['control-id'];
      // Settings for every firewall rule, not a control a part can carry.
      if (id === RULE_WIDTH) { limits = config; continue; }
      if (id === RULE_EXTRA) continue;
      controls.set(id, {requirementUrl: rest['requirement-url'], config, domain: domainOf(id)});
    }
  }
  return {controls, urlMap, limits};
}
