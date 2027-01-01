#!/usr/bin/env node
// Runs `enforce` and `drift` as the Python tools do and as the Rust program does, and prints every
// difference in text, JSON and exit code. Development only, while tenet is being rewritten in Rust.
//   python3 tests/compare/record.py <dir>
//   cargo build --release && node tests/compare/enforce.mjs <dir> [--only <text>] [--show <n>] [--random <n>] [--manifests <n>] [--record]
// --record writes some of the cases to enforce/, with what the Python tools print for each, which
// crates/tenet/tests/recorded_enforce.rs replays without Python.
import {execFile} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {availableParallelism, tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {manifests} from './manifests.mjs';
import {random} from './random.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TENET = join(ROOT, 'target/release/tenet' + (process.platform === 'win32' ? '.exe' : ''));
const VENV = join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PYTHON = existsSync(VENV) ? VENV : 'python3';
const {values, positionals} = parseArgs({allowPositionals: true, options: {only: {type: 'string'},
  show: {type: 'string', default: '5'}, random: {type: 'string', default: '1500'},
  manifests: {type: 'string', default: '4000'},
  plans: {type: 'string', default: '3000'}, seed: {type: 'string', default: '1'}, record: {type: 'boolean'}}});

const work = mkdtempSync(join(tmpdir(), 'tenet-enforce-'));

const run = (command, args, env) => new Promise(done => {
  execFile(command, args, {env: {...process.env, ...env}, timeout: 60000, maxBuffer: 64 << 20},
    (error, out, err) => done({code: error ? error.code ?? 'killed' : 0, out: out.replaceAll('\r\n', '\n'), err}));
});

/** The arguments both programs take, with `--json` or without. */
function argumentsFor(found, arch, repo, json) {
  const {tool, options: o} = found;
  const args = [tool, '--arch', arch];
  if (tool === 'drift' && o.terraform) {
    args.push('--terraform', join(repo, o.terraform));
    if (o.tf_types) args.push('--tf-types', o.tf_types.join(','));
    if (o.tf_dir !== undefined && o.tf_dir !== null) args.push('--tf-dir', resolve(repo, o.tf_dir));
  } else if (tool === 'drift') args.push(...o.kubernetes ? ['--kubernetes', join(repo, o.kubernetes)] : ['--compose', join(repo, o.compose)]);
  else {
    if (o.model_only) args.push('--model-only');
    args.push('--repo', repo);
    if (o.compose) args.push('--compose', o.compose);
    if (o.only) args.push('--only', o.only);
    // A plan and a folder of `.tf` files are named from where the command runs.
    if (o.tfshow) args.push('--tfshow', resolve(repo, o.tfshow));
    if (o.tf_dir !== undefined && o.tf_dir !== null) args.push('--tf-dir', resolve(repo, o.tf_dir));
    if (o.kubernetes) args.push('--kubernetes', resolve(repo, o.kubernetes));
  }
  if (json) args.push('--json');
  return args;
}

const counts = {compared: 0, crashed: 0, lines: 0, refused: 0, names: 0, shapes: 0};
const differences = [];
const kept = [];

async function compare(found) {
  const {name, tool, options, env = {}, arch, repo} = found;
  const file = join(work, `${name}.json`);
  writeFileSync(file, JSON.stringify(arch));
  for (const json of [false, true]) {
    const args = argumentsFor(found, file, repo, json);
    const [old, now] = await Promise.all([
      run(PYTHON, ['-B', join(ROOT, 'tools', `${tool}.py`), ...args.slice(1)], env),
      run(TENET, args, env)]);
    counts.compared++;
    if (old.err.includes('Traceback (most recent call last)')) {
      // The old code fell over. That is no result, and the new one must not make it a pass.
      counts.crashed++;
      if (now.code === 0) differences.push({name, json, why: 'python crashed, rust passes', old, now});
      continue;
    }
    // What is complained of is compared where it is the answer: a file drift cannot compare.
    const same = old.code === now.code && old.out === now.out && (tool !== 'drift' || old.code !== 2 || old.err === now.err);
    // Accepted: where a file of broken YAML breaks off, the two readers name neighbouring lines.
    const unlined = text => text.replaceAll(/(not valid YAML at line )\d+/g, '$1N');
    if (!same && old.code === now.code && unlined(old.out) === unlined(now.out) && unlined(old.err) === unlined(now.err)) counts.lines++;
    // Meant: a character that is not read here fails the run, whatever Python made of the file.
    else if (!same && now.code !== 0 && now.out.includes('which is not read,')) counts.refused++;
    // A name that is not text is printed otherwise; what is found, and where, must agree.
    else if (!same && found.names && old.code === now.code && old.out.split('\n').length === now.out.split('\n').length) counts.names++;
    // Meant: a damaged plan with a block of the wrong kind stops the run, where Python got past it.
    else if (!same && name.startsWith('plan-') && now.code === 1 && /^tenet: .* of the plan is not (a list|a map|text)$/m.test(now.err)) counts.shapes++;
    // Meant: where the shape of a plan's configuration is damaged, one line may answer what Python got through.
    else if (!same && name.startsWith('shape-') && now.code === 1 && !now.out && /^tenet: [^\n]*\n$/.test(now.err)) counts.shapes++;
    else if (!same) differences.push({name, json, old, now, args});
    else if (values.record) kept.push({found, json, old});
  }
}

function recorded(folder) {
  return readdirSync(folder).sort().map(name => ({name: `recorded-${name}`, repo: join(folder, name, 'repo'),
    ...JSON.parse(readFileSync(join(folder, name, 'case.json'), 'utf8'))}));
}

function examples() {
  const found = [];
  const look = dir => {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) look(path);
      else if (entry.name.endsWith('.architecture.json')) {
        const arch = JSON.parse(readFileSync(path, 'utf8'));
        const name = `example-${relative(ROOT, path).replaceAll(/[\\/.]/g, '-')}`;
        const repo = dirname(path);
        found.push({name, tool: 'enforce', options: {}, arch, repo});
        found.push({name: `${name}-model`, tool: 'enforce', options: {model_only: true}, arch, repo});
        for (const plan of readdirSync(repo).filter(f => /^plan.*\.json$/.test(f))) {
          found.push({name: `${name}-${plan.replaceAll('.', '-')}`, tool: 'enforce', options: {tfshow: plan}, arch, repo});
        }
        if (existsSync(join(repo, 'k8s'))) {
          found.push({name: `${name}-manifests`, tool: 'enforce', options: {kubernetes: 'k8s'}, arch, repo});
          found.push({name: `${name}-drift`, tool: 'drift', options: {kubernetes: 'k8s'}, arch, repo});
        }
      }
    }
  };
  look(join(ROOT, 'examples'));
  return found;
}

/** What the review of stage 3a found the random cases could not make: long lines with the
 *  library's own patterns, characters that only YAML 1.1 ends a line at, names that are not
 *  UTF-8 and repeats that give nothing back. */
function hard() {
  const library = id => JSON.parse(readFileSync(join(ROOT, 'controls/examples', `${id}.control.json`), 'utf8'));
  const on = control => ({nodes: [{'unique-id': 'api', 'node-type': 'service', name: 'api', description: 'api',
    controls: {c: {requirements: [control]}}}], relationships: []});
  const check = one => on({config: {'control-id': 'SEC-R', enforcement: [{message: 'm', ...one}]}});
  const found = [];
  const add = (arch, files, more = {}) => {
    const name = `hard-${found.length}`;
    const repo = join(work, name);
    mkdirSync(repo);
    // A file's name is bytes: each character here is one of them.
    for (const [file, text] of files) writeFileSync(Buffer.concat([Buffer.from(`${repo}/`), Buffer.from(file, 'latin1')]), text);
    found.push({name, repo, arch, tool: 'enforce', options: {}, ...more});
  };
  const long = 'a=1;'.repeat(400000);
  add(on(library('sec-tls-01')), [['app.min.js', `${long}\nconst o={rejectUnauthorized: false}\n`]]);
  add(on(library('sec-secret-01')), [['app.min.js', `${long}${long}\nkey = "AKIAABCDEFGHIJKLMNOP"\n`]]);
  for (const end of ['\u2028', '\u2029', '\u0085', '\u0007', '\u007f']) {
    add(check({check: 'compose-images-pinned'}), [['compose.yaml', `services:\n  api:\n    image: a:1\n    # note${end}    image: a\n`]]);
  }
  if (process.platform === 'linux') {
    add(check({check: 'forbid-pattern', paths: ['*.py'], regex: 'SECRET'}), [['a\xfe.py', 'ok'], ['a\xff.py', 'SECRET']], {names: true});
  }
  for (const regex of ['(?:k*[ab]{1,2}){2}+c', '(?!(?:k*[ab]{1,2}){2}+c)abc', '(?:a|ab){1,2}+c', 'a{3}+b']) {
    add(check({check: 'forbid-pattern', paths: ['*.txt'], regex}), [['a.txt', 'abc\naaab\nabbc']]);
  }
  return found;
}

/** Compose projects, patterns and paths made at random. */
function generated(count) {
  const next = random(20261231);
  const pick = list => list[Math.floor(next() * list.length)];
  const some = (list, most) => Array.from({length: Math.floor(next() * (most + 1))}, () => pick(list));
  const example = id => JSON.parse(readFileSync(join(ROOT, 'controls/examples', `${id}.control.json`), 'utf8'));
  const library = readdirSync(join(ROOT, 'controls/examples')).map(f => example(f.split('.')[0]));
  const ids = ['api', 'db', 'web', 'waf'];
  const port = ['"5432:5432"', '"127.0.0.1:5432:5432"', '5432', '22:22', '"[::1]:80:80"', '"${P}:80"', '{target: 80, published: 80}',
    '{target: 80, host_ip: 127.0.0.1}', '{target: 80, host_ip: "0.0.0.0"}', '"::1:80:80"', '"127.1:80:80"', '8_000', '1:30'];
  const image = ['nginx', 'nginx:1.2', 'a:latest', '"a:${TAG}"', 'r.io:5000/a', 'a@sha256:00', '"a b:1"', 'a:1@x'];
  const volume = ['/var/run/docker.sock:/var/run/docker.sock', './a:/a', '{type: bind, source: /var/run/docker.sock, target: /s}', 'docker.sock'];
  const mode = ['host', 'none', 'bridge', 'service:web', 'service:api', 'service:nope', 'container:x', '"${M}"'];
  const network = ['front', 'back', 'default', 'other', 'gone'];
  const definition = ['', '{internal: true}', '{external: true}', '{driver: macvlan}', '{driver: host}', '{external: {name: x}}', '{internal: yes}'];
  const compose = () => {
    let text = next() < 0.1 ? 'x-a: &a {image: "n:1", ports: ["1:1"]}\n' : '';
    text += 'services:\n';
    for (const id of new Set(some(ids, 4).concat('api'))) {
      const keys = [];
      if (next() < 0.8) keys.push(`image: ${pick(image)}`);
      if (next() < 0.4) keys.push(`ports: [${some(port, 3).join(', ')}]`);
      if (next() < 0.3) keys.push(`volumes: [${some(volume, 2).join(', ')}]`);
      if (next() < 0.25) keys.push(`network_mode: ${pick(mode)}`);
      if (next() < 0.4) keys.push(next() < 0.5 ? `networks: [${[...new Set(some(network, 3))].join(', ')}]`
        : `networks: {${[...new Set(some(network, 3))].map(n => `${n}: `).join(', ')}}`);
      if (next() < 0.1) keys.push('build: .');
      if (text.startsWith('x-a') && next() < 0.3) keys.push('<<: *a');
      if (next() < 0.05) keys.push(pick(['on: off', 'environment: {A: s3cr3t}', 'deploy: {replicas: 0x2}']));
      text += `  ${id}: {${keys.join(', ')}}\n`;
    }
    const defined = new Set(some(network, 3));
    if (defined.size) text += `networks:\n${[...defined].map(n => `  ${n}: ${pick(definition)}\n`).join('')}`;
    if (next() < 0.03) text = text.slice(0, Math.floor(next() * text.length));
    return next() < 0.1 ? text.replaceAll('\n', '\r\n') : text;
  };
  const runtime = () => {
    const found = {};
    if (next() < 0.2) found['compose-service'] = pick([...ids, 'nope']);
    if (next() < 0.1) found['mounts-docker-socket'] = pick([true, false, 'yes', 0]);
    if (next() < 0.1) found['reaches-external-network'] = pick([true, false, 0, 1]);
    if (next() < 0.1) found['internal-networks'] = pick([[], ['back'], ['back', 'front'], 'back']);
    if (next() < 0.1) found.networks = pick([['default'], ['back', 'front'], 'front', null]);
    if (next() < 0.05) found.external = pick([true, false]);
    if (next() < 0.05) found.typo = 1;
    return found;
  };
  const design = controls => {
    const nodes = ids.map(id => {
      const node = {'unique-id': id, 'node-type': pick(['service', 'database', 'network', 'actor']), name: id, description: id};
      const held = runtime();
      if (Object.keys(held).length) node.metadata = next() < 0.5 ? [{runtime: held}] : {runtime: held};
      return node;
    });
    for (const control of controls) (pick(nodes).controls ??= {})[control.config['control-id']] = {requirements: [control]};
    const relationships = Array.from({length: Math.floor(next() * 5)}, (_, i) => ({'unique-id': `r${i}`,
      'relationship-type': {connects: {source: {node: pick(ids)}, destination: {node: pick(ids)}}}}));
    return {nodes, relationships};
  };
  const patterns = ['require_auth', '(?i)password\\s*=', '^\\s*import\\s+(os|sys)\\b', 'a.b', '\\d{3,}', '[^\\w\\s]{2}', 'x$', '(?m)^x$',
    '\\bfoo\\b', '(?s)a.*b', 'é+', '[[:alpha:]]', 'a{,3}b', '\\Z', '(?P<q>["\'])x(?P=q)', 'TODO(?!:)', '(?<=key )\\w+', '\\.env', '.'];
  const words = ['require_auth', 'PASSWORD = 1', 'import os', '  import sys', 'a\nb', '1234', '!!', 'x', 'xy', 'foo bar', 'éé', 'alpha]',
    'b', 'aaab', "'x'", 'TODO: y', 'TODO y', 'key abc', '.env', '\u0085', '\f', '١٢٣', 'K', 'ſ'];
  const globs = ['**/*.py', '*.py', 'src/**', 'src/**/*.py', '**', 'a?.py', '[ab]*.py', '[!a]*', '**/tests/**', 'src/*/x.py', '.*', '**/*'];
  const names = ['a.py', 'b.py', 'src/x.py', 'src/a/x.py', 'src/a/b/ab.py', 'tests/t.py', 'x_test.py', '.env', '.hidden/h.py', 'node_modules/n.py',
    'target/t.rs', 'A.PY', 'src/é.py', 'build/b.py', 'a.txt', 'docs/a.md'];
  const code = {check: ['forbid-pattern', 'require-pattern', 'forbid-file'], paths: () => [...new Set(some(globs, 2).concat(pick(globs)))]};
  const checks = () => {
    const kind = pick(code.check);
    const check = {check: kind, message: `m ${kind}`, paths: code.paths()};
    if (kind !== 'forbid-file') check.regex = pick(patterns);
    if (next() < 0.3) check.exclude = [pick(globs)];
    return {config: {'control-id': 'SEC-R', enforcement: [check]}};
  };
  const found = [];
  for (let i = 0; i < count; i++) {
    const repo = join(work, `random-${i}`);
    const write = (file, text) => { mkdirSync(dirname(join(repo, file)), {recursive: true}); writeFileSync(join(repo, file), text); };
    mkdirSync(repo);
    const kind = i % 3;
    let arch;
    if (kind === 2) {
      for (const file of new Set(some(names, 6))) {
        const text = some(words, 4).join(pick(['\n', ' ', '\r\n', '\r', '']));
        write(file, next() < 0.05 ? Buffer.from(`\ufeff${text}`, 'utf16le') : next() < 0.05 ? Buffer.from([0xff, 0x61, 0xc3]) : text);
      }
      const control = checks();
      // Half as a part that says where its code is.
      if (next() < 0.5) {
        control.config['control-id'] = 'SEC-AUTHN-01';
        if (next() < 0.7) control.config.code = pick(['src', '.', ['src', 'docs'], 'tests', 'nowhere']);
        if (next() < 0.7) control.config.marker = pick(['require_auth', 'x', '@app', 'é']);
        if (next() < 0.4) control.config.handlers = pick(['**/*.py', '*.py', ['a.py', 'src/**'], 'src/**', 'nope/*']);
        if (next() < 0.3) control.config.routes = pick(['import', ['x', 'xy'], '@app.get(', 'b']);
      }
      arch = design([control]);
    } else {
      write('compose.yaml', compose());
      arch = design(kind === 0 ? [...new Set(some(library, 4).concat(pick(library)))] : []);
      if (kind === 0 && next() < 0.7) {
        for (const id of ['sec-net-01', 'sec-pin-01', 'sec-expose-01', 'sec-data-01']) {
          if (next() < 0.4) (pick(arch.nodes).controls ??= {})[id] = {requirements: [example(id)]};
        }
      }
    }
    found.push({name: `random-${i}`, repo, arch, tool: kind === 1 ? 'drift' : 'enforce',
      options: kind === 1 ? {compose: 'compose.yaml'} : next() < 0.1 ? {only: 'compose'} : {}});
  }
  return found;
}

const planOf = options => options.tfshow ?? options.terraform;

/** Recorded checks of a plan, and the examples' plans, compared by `drift --terraform` too. */
function drifted(cases) {
  return cases.flatMap(c => c.tool === 'enforce' && c.options.tfshow ? [{...c, name: `${c.name}-tfdrift`, tool: 'drift',
    options: {terraform: c.options.tfshow, ...c.options.tf_dir ? {tf_dir: c.options.tf_dir} : {}}}] : []);
}

/** Recorded calls that take a plan, each with its plan changed at random: values gone, not known
 *  until apply or of another kind, addresses and ports rewritten, references dropped. */
function mutated(from, count) {
  const usable = from.flatMap(c => {
    if (!planOf(c.options)) return [];
    try { return [{...c, plan: JSON.parse(readFileSync(resolve(c.repo, planOf(c.options)), 'utf8'))}]; } catch { return []; }
  });
  const next = random(Number(values.seed));
  const pick = list => list[Math.floor(next() * list.length)];
  const other = [null, true, false, 0, 1, -1, 22, 5432, 1.5, '', '1', '1.2', 'true', 'on', 'off', 'TLS1_2', 'TLS1_0', 'Allow', 'Deny',
    '*', 'Internet', 'AzureCloud.canadaeast', '0.0.0.0', '0.0.0.0/0', '::/0', '0.0.0.0/1', '128.0.0.0/1', '10.1.2.3/8', '1.2.3.4/255.0.0.0',
    '0.0.0.0-255.255.255.255', '1.0.0.0 - 1.0.0.1', '22,3389', '1-65535', '80', 'x-y', 'http', 'HTTPS', 'Tcp', [], {}, [null], [true],
    ['0.0.0.0/0'], [{}], {a: 1}, 'é', 'a["b.c"]', 'EXTERNAL', 'internal', 'all', '-1', 'tcp'];
  // Every place in a tree: what holds it, and its key.
  const places = (tree, found = []) => {
    for (const key of Object.keys(tree ?? {})) {
      found.push([tree, key]);
      if (tree[key] && typeof tree[key] === 'object') places(tree[key], found);
    }
    return found;
  };
  const resources = (module, found = []) => {
    found.push(...(module?.resources ?? []));
    for (const child of module?.child_modules ?? []) resources(child, found);
    return found;
  };
  const found = [];
  for (let i = 0; usable.length && i < count; i++) {
    const base = pick(usable);
    const plan = structuredClone(base.plan);
    const arch = structuredClone(base.arch);
    const held = resources((plan.planned_values ?? plan.values)?.root_module);
    for (let change = 1 + Math.floor(next() * 3); change > 0; change--) {
      const r = held.length ? pick(held) : undefined;
      const inside = places(r?.values);
      const kind = Math.floor(next() * 8);
      if (kind === 0 && inside.length) { const [of, key] = pick(inside); delete of[key]; }
      else if (kind === 1 && inside.length) { const [of, key] = pick(inside); of[key] = structuredClone(pick(other)); }
      else if (kind === 2 && r) {
        const names = Object.keys(r.values ?? {});
        plan.resource_changes ??= [];
        let entry = plan.resource_changes.find(c => c.address === r.address);
        if (!entry) plan.resource_changes.push(entry = {address: r.address, change: {after_unknown: {}}});
        entry.change.after_unknown ??= {};
        if (names.length) {
          const name = pick(names);
          entry.change.after_unknown[name] = next() < 0.6 || !Array.isArray(r.values[name]) ? true
            : r.values[name].map(v => v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).map(k => [k, next() < 0.4])) : next() < 0.4);
          if (next() < 0.5) delete r.values[name];
        }
      } else if (kind === 3 && r) {
        // Another instance of it, under a key.
        const copy = structuredClone(r);
        copy.address = `${r.address.replace(/\[[^\]]*\]$/, '')}${pick(['[0]', '[1]', '["a"]', '["a.b"]', '["x[0]"]'])}`;
        (plan.planned_values ?? plan.values).root_module.resources ??= [];
        (plan.planned_values ?? plan.values).root_module.resources.push(copy);
      } else if (kind === 4) {
        const written = places(plan.configuration).filter(([of, key]) => ['expressions', 'references', 'outputs', 'count_expression', 'for_each_expression'].includes(key)
          || Array.isArray(of));
        if (written.length) {
          const [of, key] = pick(written);
          if (Array.isArray(of) && typeof of[key] === 'string') of[key] = pick(['var.x', 'local.y', 'each.key', 'count.index', 'each.value.id', 'module.m.id', of[key].replace(/\.[^.]*$/, ''), `data.${of[key]}`]);
          else delete of[key];
        }
      } else if (kind === 5) {
        const parts = arch.nodes?.filter(n => n['node-type'] !== 'actor') ?? [];
        if (parts.length && held.length) {
          pick(parts).metadata = next() < 0.8 ? [{runtime: {'terraform-address': pick([pick(held).address, pick(held).address.replace(/\[.*$/, ''), [pick(held).address, pick(held).address], 'aws_x.none'])}}]
            : [{runtime: {'compose-service': 'api'}}];
        }
      } else if (kind === 6 && held.length) {
        const module = (plan.planned_values ?? plan.values).root_module;
        if (module.resources?.length) module.resources.splice(Math.floor(next() * module.resources.length), 1);
      } else if (inside.length) {
        const [of, key] = pick(inside);
        const given = places(pick(held).values);
        if (given.length) { const [from, at] = pick(given); of[key] = structuredClone(from[at]); }
      }
    }
    const repo = join(work, `plan-${i}`);
    cpSync(base.repo, repo, {recursive: true, verbatimSymlinks: true});
    writeFileSync(resolve(repo, planOf(base.options)), JSON.stringify(plan));
    found.push({name: `plan-${i}`, repo, arch, tool: base.tool, options: base.options, env: base.env});
  }
  return found;
}

/** `drift --terraform` cases with a part of the configuration, or of what is to change, of another kind. */
function reshaped(cases, count) {
  const usable = cases.flatMap(c => {
    if (c.tool !== 'drift' || !c.options.terraform) return [];
    try { return [{...c, plan: JSON.parse(readFileSync(resolve(c.repo, c.options.terraform), 'utf8'))}]; } catch { return []; }
  }).filter(c => c.plan?.configuration);
  const next = random(Number(values.seed) + 7);
  const pick = list => list[Math.floor(next() * list.length)];
  const other = [null, true, false, 0, 5, 1.5, '', 'x', 'var.x', [], {}, [null], ['x'], [5], [{}], [[]], {a: 1},
    {references: 'abc'}, {references: ['var.x']}, {references: ['x']}, {references: [5]}, {constant_value: ['a']}];
  const places = (tree, found = []) => {
    for (const key of Object.keys(tree ?? {})) {
      found.push([tree, key]);
      if (tree[key] && typeof tree[key] === 'object') places(tree[key], found);
    }
    return found;
  };
  const found = [];
  for (let i = 0; usable.length && i < count; i++) {
    const base = pick(usable);
    const plan = structuredClone(base.plan);
    plan.resource_changes ??= [{address: 'aws_x.y', change: {actions: ['create']}}];
    for (let change = 1 + Math.floor(next() * 2); change > 0; change--) {
      const inside = places({configuration: plan.configuration, resource_changes: plan.resource_changes});
      const [of, key] = pick(inside);
      if (next() < 0.1 && !Array.isArray(of)) delete of[key];
      else of[key] = structuredClone(pick(other));
    }
    const repo = join(work, `shape-${i}`);
    cpSync(base.repo, repo, {recursive: true, verbatimSymlinks: true});
    writeFileSync(resolve(repo, base.options.terraform), JSON.stringify(plan));
    found.push({name: `shape-${i}`, repo, arch: base.arch, tool: 'drift', options: base.options, env: base.env});
  }
  return found;
}

const given = positionals[0] ? recorded(positionals[0]) : [];
const checked = [...given, ...examples()];
const changed = mutated(given, Number(values.plans));
const all = [...checked, ...drifted(checked), ...hard(), ...generated(Number(values.random)), ...changed, ...drifted(changed),
  ...reshaped([...given, ...drifted(checked)], Number(values.plans)),
  ...manifests(Number(values.manifests), work, ROOT, Number(values.seed))]
  .filter(c => !values.only || c.name.includes(values.only));
let at = 0;
await Promise.all(Array.from({length: availableParallelism()}, async () => {
  while (at < all.length) await compare(all[at++]);
}));

if (values.record) {
  // For each tool and each exit code, the recorded cases that say the most different things.
  const out = join(ROOT, 'tests/compare/enforce');
  rmSync(out, {recursive: true, force: true});
  const said = new Set();
  const chosen = [];
  const most = {plan: 150, manifests: 150, terraform: 100, other: 160};
  const taken = {plan: 0, manifests: 0, terraform: 0, other: 0};
  const size = ({repo}) => readdirSync(repo, {recursive: true, withFileTypes: true}).reduce((sum, e) =>
    sum + (e.isFile() ? statSync(join(e.parentPath, e.name)).size : e.isSymbolicLink() || e.name === '.git' ? 1e9 : 0), 0);
  for (const {found, json, old} of kept.sort((a, b) => a.found.name.localeCompare(b.found.name) || a.json - b.json)) {
    if (json || Object.keys(found.env ?? {}).length || /^(example|hard|plan)-/.test(found.name) || old.out.includes(work) || positionals[0] && old.out.includes(positionals[0])) continue;
    const planned = planOf(found.options) !== undefined && planOf(found.options) !== null;
    // What a plan's findings say is inside the brackets, so those cases are told apart by all of it.
    const group = found.options.kubernetes ? 'manifests' : found.options.terraform ? 'terraform' : planned ? 'plan' : 'other';
    const plain = group === 'manifests' ? /\d+/g : /'[^']*'|\[[^\]]*\]|\/\S*|\S*\.\S+|\d+/g;
    const shape = `${found.tool} ${old.code} ${planned ? old.out : old.out.replaceAll(plain, '~')}`;
    if (said.has(shape) || taken[group] >= most[group] || size(found) > (group === 'other' ? 4000 : 12000)) continue;
    said.add(shape);
    taken[group]++;
    const files = {};
    for (const entry of readdirSync(found.repo, {recursive: true, withFileTypes: true})) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      files[relative(found.repo, path).replaceAll('\\', '/')] = readFileSync(path).toString('base64');
    }
    chosen.push({name: found.name, tool: found.tool, options: found.options, arch: found.arch, files, code: old.code, out: old.out});
  }
  mkdirSync(out);
  writeFileSync(join(out, 'cases.json'), `[\n${chosen.map(c => JSON.stringify(c)).join(',\n')}\n]\n`);
  console.log(`${chosen.length} cases recorded`);
}

differences.sort((a, b) => a.name.localeCompare(b.name));
for (const d of differences.slice(0, Number(values.show))) {
  console.log(`--- ${d.name}${d.json ? ' --json' : ''} ${d.why ?? ''}`);
  for (const [who, r] of [['python', d.old], ['rust', d.now]]) console.log(`${who}: exit ${r.code}\n${r.out.slice(0, 1500)}${r.err.slice(-600)}`);
}
const names = [...new Set(differences.map(d => d.name))];
console.log(`${counts.compared} compared (${counts.crashed} where the Python tools crashed), ${differences.length} differ in ${names.length} cases; ${counts.lines} differ only in the line of broken YAML; ${counts.refused} refused for a character, as meant; ${counts.names} differ in how a name that is not text is printed; ${counts.shapes} refused for a plan of the wrong shape, as meant`);
if (names.length) console.log(names.slice(0, 80).join(' '));
// What differed is left in this run's own folder, to be run again.
if (differences.length) console.log(`the cases are in ${work}`);
else rmSync(work, {recursive: true, force: true});
