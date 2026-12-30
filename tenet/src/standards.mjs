import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {join, relative, resolve, sep} from 'node:path';
import {parse} from 'yaml';
import {loadLibrary, RULE_EXTRA, RULE_WIDTH} from './library.mjs';
import {KINDS} from './pipelines/classify.mjs';

export const MANIFEST = 'standards.yaml';
const RELATIONSHIPS = ['connects', 'interacts', 'composed-of', 'deployed-in'];

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (value, keys) => isObject(value) && Object.keys(value).every(k => keys.includes(k));
const LEVELS = ['error', 'warn', 'show'];
const names = v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && x.trim() !== '');
const describeTarget = on => on['node-type'] ? `node-type ${on['node-type']}` : `${on.relationship} relationships`;

/**
 * Read a standards directory. Anything that would quietly require nothing is rejected.
 * `contained` keeps every path inside the directory, for a fetched repository.
 */
export function loadStandards(dir, {contained = false} = {}) {
  const fail = message => { throw new Error(`${MANIFEST}: ${message}`); };
  const manifest = parse(readFileSync(join(dir, MANIFEST), 'utf8'));
  const local = (path, what) => {
    if (typeof path !== 'string') fail(`${what} must be a path`);
    const full = resolve(dir, path);
    if (!existsSync(full)) fail(`${what} ${path} does not exist`);
    if (contained && relative(realpathSync(dir), realpathSync(full)).split(sep)[0] === '..')
      fail(`${what} ${path} is outside the standards repository`);
    return full;
  };
  if (!onlyKeys(manifest, ['library', 'sets'])) fail('it has two keys, "library" and "sets"');
  const library = local(manifest.library, 'library');
  const {controls, urlMap} = loadLibrary([library]);
  for (const [url, path] of Object.entries(urlMap)) local(path, `url-map.json entry for ${url}:`);
  for (const [id, control] of controls)
    if (!urlMap[control.requirementUrl]) fail(`url-map.json has no schema for ${id}`);

  if (!isObject(manifest.sets) || !Object.keys(manifest.sets).length) fail('"sets" must name at least one set');
  const sets = new Map(Object.entries(manifest.sets).map(([name, rules]) => {
    if (!Array.isArray(rules) || !rules.length) fail(`set '${name}' must be a list of rules`);
    return [name, rules.map(rule => {
      if (onlyKeys(rule, ['pattern'])) return {pattern: local(rule.pattern, `pattern of set '${name}'`)};
      if (isObject(rule) && 'pipeline' in rule) {
        const bad = what => fail(`set '${name}': ${what} in ${JSON.stringify(rule)}`);
        if (!onlyKeys(rule, ['pipeline', 'before', 'level', 'also', 'environments']))
          bad('a pipeline rule is {pipeline, before, level, also?, environments?}; unknown key');
        if (!KINDS.includes(rule.pipeline) || rule.pipeline === 'deploy')
          bad(`"pipeline" is one of ${KINDS.filter(k => k !== 'deploy').join(', ')}`);
        if (rule.before !== 'production') bad('"before" can only be production');
        if (!LEVELS.includes(rule.level)) bad(`"level" is one of ${LEVELS.join(', ')}`);
        for (const key of ['also', 'environments'])
          if (key in rule && !names(rule[key])) bad(`"${key}" is a list of names`);
        return rule;
      }
      if (!onlyKeys(rule, ['control', 'on'])) fail(`set '${name}': a rule is {control, on}, {pattern} or {pipeline, before, level}, not ${JSON.stringify(rule)}`);
      if (rule.control === RULE_EXTRA) fail(`set '${name}': ${RULE_EXTRA} is judged by tenet rules, so no set requires it`);
      if (rule.control === RULE_WIDTH) fail(`set '${name}': ${RULE_WIDTH} limits every rule, so no set requires it`);
      if (!controls.has(rule.control)) fail(`set '${name}' names a control the library does not have: ${rule.control}`);
      const {on} = rule;
      if (!onlyKeys(on, ['node-type', 'relationship']) || Object.keys(on).length !== 1)
        fail(`set '${name}': "on" is {node-type: x} or {relationship: y}, not ${JSON.stringify(on)}`);
      if (on.relationship !== undefined && !RELATIONSHIPS.includes(on.relationship))
        fail(`set '${name}': unknown relationship ${on.relationship}`);
      return rule;
    })];
  }));
  return {library, sets};
}

function rulesOf(standards, name) {
  const rules = standards.sets.get(name);
  if (!rules) throw new Error(`the standards have no set '${name}'; they have ${[...standards.sets.keys()].join(', ')}`);
  return rules;
}

const hasControl = (element, id) => Object.values(element.controls ?? {})
  .some(domain => [domain.requirements ?? []].flat().some(r => r.config?.['control-id'] === id));

/** Which required controls the design does not declare. Pattern rules are checked by CALM instead. */
export function evaluate(arch, standards, setNames) {
  const findings = new Map();
  for (const name of setNames) {
    for (const {control, on} of rulesOf(standards, name).filter(rule => rule.control)) {
      const elements = on['node-type'] ? arch.nodes.filter(n => n['node-type'] === on['node-type'])
        : arch.relationships.filter(r => r['relationship-type']?.[on.relationship]);
      const add = (severity, element, message) => {
        const key = JSON.stringify([element, control]);
        if (!findings.has(key))
          findings.set(key, {severity, source: 'standards', element, control, message, file: null, line: null});
      };
      if (!elements.length) add('warning', null, `set '${name}' requires it on ${describeTarget(on)}, but the design has none`);
      for (const element of elements.filter(e => !hasControl(e, control)))
        add('error', element['unique-id'], `missing, required by set '${name}'`);
    }
  }
  return [...findings.values()];
}

export function patternsFor(standards, setNames) {
  return [...new Set(setNames.flatMap(name => rulesOf(standards, name).filter(r => r.pattern).map(r => r.pattern)))];
}
