// Kubernetes manifests and designs made at random, for enforce.mjs. A manifest is written as
// JSON, which is YAML too, or as YAML by the few lines below, so no YAML library is needed.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {random} from './random.mjs';

/** One document as YAML, in the ways people write it: any scalar style, anchors, merges, comments. */
function yaml(document, next) {
  const pick = list => list[Math.floor(next() * list.length)];
  const anchors = new Map();   // JSON text of what an anchor names -> the anchor
  let named = 0;
  // No redefined anchor and no tab before a comment: the Rust reader takes both, PyYAML neither.
  const comment = () => next() < 0.06 ? pick(['  # note', ' #', ' # a: b']) : '';
  const scalar = (value, indent) => {
    if (value === null) return pick(['null', '~', 'Null', '']);
    if (typeof value === 'boolean') return pick(value ? ['true', 'True', 'yes', 'on'] : ['false', 'FALSE', 'no', 'off']);
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value <= 0 || next() < 0.7) return String(value);
      return pick([`0x${value.toString(16)}`, `0${value.toString(8)}`, `0b${value.toString(2)}`, `+${value}`, `${value}_`]);
    }
    const chance = next();
    if (chance < 0.5 && value && !/[\n\r]/.test(value)) return value;
    if (chance < 0.65) return `'${value.replaceAll("'", "''")}'`;
    if (chance < 0.72 && value && !/[\n\r]|^\s/.test(value)) return `${pick(['|-', '>-'])}\n${' '.repeat(indent + 2)}${value}`;
    return JSON.stringify(value);
  };
  const node = (value, indent) => {
    if (value === null || typeof value !== 'object') {
      const written = scalar(value, indent);
      // A comment after a block scalar would be part of it.
      return ` ${written}${written.includes('\n') ? '' : comment()}`;
    }
    const text = JSON.stringify(value);
    if (anchors.has(text) && next() < 0.7) return ` *${anchors.get(text)}`;
    let anchor = '';
    if (text.length > 2 && next() < 0.15) {
      const name = `a${named++}`;
      anchor = ` &${name}`;
      // Named once it is whole: an alias inside would hold itself.
      const whole = block(value, indent);
      anchors.set(text, name);
      return anchor + whole;
    }
    return anchor + block(value, indent);
  };
  const block = (value, indent) => {
    const entries = Object.entries(value);
    if (!entries.length || next() < 0.1) return ` ${JSON.stringify(value)}`;
    const pad = ' '.repeat(indent);
    // Taken before what is inside is written: a merge stands above it.
    const maps = [...anchors].filter(([held]) => held.startsWith('{'));
    if (Array.isArray(value)) return value.map(item => `\n${pad}-${node(item, indent + 2)}`).join('');
    const lines = entries.map(([key, item]) => `\n${pad}${/^[A-Za-z][\w./-]*$/.test(key) ? key : JSON.stringify(key)}:${node(item, indent + 2)}`);
    // A map given before, taken in again: the keys written here still win.
    if (maps.length && next() < 0.04) lines.unshift(`\n${pad}<<: *${pick(maps)[1]}`);
    return lines.join('');
  };
  return node(document, 0).replace(/^ /, '').replace(/^\n/, '');
}

export function manifests(count, work, root, seed) {
  const next = random(seed);
  // Apart from `next`, so that what is made does not depend on how it is written.
  const style = random(seed + 1000003);
  const pick = list => list[Math.floor(next() * list.length)];
  const some = (list, most) => Array.from({length: Math.floor(next() * (most + 1))}, () => pick(list));
  const often = (chance, value) => next() < chance ? value() : undefined;
  const names = ['api', 'db', 'web', 'job'];
  const spaces = [undefined, undefined, 'a', 'b'];
  const labels = () => pick([{app: pick(names)}, {app: pick(names), tier: pick(['front', 'back'])}, {app: pick(names)}, {}]);
  const ports = [22, 80, 443, 5432, 6379, 8080, 9000, 27017, 0, 65535];
  const images = ['nginx', 'nginx:1.2', 'a:latest', 'a:${TAG}', 'r.io:5000/a', 'a@sha256:00', 'a b:1', '', 'a:{{x}}'];
  const cidrs = ['0.0.0.0/0', '::/0', '10.0.0.0/8', '10.40.1.0/24', '10.40.1.7', '10.40.0.0/23', '0.0.0.0/1', '128.0.0.0/1',
    '10.1.2.3/8', '1.2.3.4/255.0.0.0', 'fd00::/8', 'office', '', '0.0.0.0/0.0.0.0', '10.0.0.0/33'];
  const other = [null, true, false, 0, 1, -1, 22, 5432, 1.5, 5432.0, '', '22', '5432', 'true', 'TCP', 'None', 'api', [], {},
    [null], [true], ['api'], {app: 'api'}, 'é', 'a/b', '0.0.0.0/0', 'Service', 'Pod', 1e40];
  const containerPort = () => ({containerPort: pick(ports), name: often(0.3, () => pick(['pg', 'http', 'x'])),
    hostPort: often(0.25, () => pick(ports)), hostIP: often(0.1, () => pick(['127.0.0.1', '::1', '0.0.0.0', '']))});
  const container = () => ({name: 'c', image: often(0.9, () => pick(images)),
    securityContext: often(0.15, () => ({privileged: pick([true, false])})),
    ports: often(0.5, () => [containerPort(), ...some([containerPort()], 2)])});
  const pod = () => ({containers: [container(), ...some([container()], 1)],
    initContainers: often(0.15, () => [container()]), ephemeralContainers: often(0.05, () => [container()]),
    hostNetwork: often(0.12, () => pick([true, false])),
    volumes: often(0.12, () => [{name: 'v', hostPath: {path: pick(['/', '/var/run/', '//', '/run/../run', '/var/log', 'var/run', '/var/run/docker.sock', './x'])}}])});
  const meta = (name, extra = {}) => ({name, namespace: pick(spaces), ...extra});
  const workload = () => {
    const name = pick(names);
    const kind = pick(['Deployment', 'Deployment', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod', 'ReplicaSet', 'Rollout']);
    const template = {metadata: {labels: often(0.9, () => next() < 0.7 ? {app: name} : labels())}, spec: pod()};
    if (kind === 'Pod') return {apiVersion: 'v1', kind, metadata: meta(name, {labels: {app: name}}), spec: pod()};
    const spec = kind === 'CronJob' ? {jobTemplate: {spec: {template}}} : {template};
    return {apiVersion: 'apps/v1', kind, metadata: meta(name, {ownerReferences: often(0.08, () => [{kind: 'Deployment'}])}), spec};
  };
  const annotation = () => pick([
    ['service.beta.kubernetes.io/azure-load-balancer-internal', pick(['true', 'TRUE', 'false', true])],
    ['networking.gke.io/load-balancer-type', pick(['Internal', 'External'])],
    ['service.beta.kubernetes.io/aws-load-balancer-scheme', pick(['internal', 'internet-facing'])],
    ['service.beta.kubernetes.io/load-balancer-source-ranges', some(cidrs, 3).join(pick([',', ', ', ' , ']))]]);
  const service = () => ({apiVersion: 'v1', kind: 'Service', metadata: meta(pick(names), {
    annotations: often(0.3, () => Object.fromEntries([annotation(), ...some([annotation()], 1)]))}),
    spec: {type: pick(['ClusterIP', 'NodePort', 'LoadBalancer', 'LoadBalancer', undefined]), selector: often(0.9, () => next() < 0.8 ? {app: pick(names)} : labels()),
      externalIPs: often(0.08, () => ['203.0.113.7']), loadBalancerSourceRanges: often(0.2, () => some(cidrs, 3)),
      ports: often(0.85, () => [0, ...some([0], 2)].map(() => ({port: pick(ports), targetPort: often(0.4, () => pick([...ports, 'pg', 'http', '5432', 'gone'])),
        protocol: often(0.2, () => pick(['TCP', 'udp', 'SCTP', '']))})))}});
  const ingress = () => ({apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: meta('in'), spec: {
    defaultBackend: often(0.2, () => pick([{serviceName: pick(names)}, {service: {name: pick(names)}}])),
    rules: [{http: {paths: some([{backend: {service: {name: pick(names)}}}, {backend: {service: {name: 'gone'}}}], 2)}}]}});
  const route = () => ({apiVersion: 'gateway.networking.k8s.io/v1', kind: pick(['HTTPRoute', 'TCPRoute', 'TLSRoute', 'UDPRoute', 'GRPCRoute']),
    metadata: meta('r'), spec: {parentRefs: often(0.75, () => [{name: pick(['gw', 'gone']), kind: often(0.2, () => pick(['Gateway', 'Service', 'Mesh'])),
      sectionName: often(0.15, () => pick(['l', 'm'])), port: often(0.15, () => pick(ports)), namespace: often(0.1, () => pick(['a', 'b']))}]),
      rules: [{backendRefs: [{name: pick([...names, 'gone']), port: often(0.85, () => pick(ports)), namespace: often(0.1, () => pick(['a', 'b'])),
        kind: often(0.1, () => pick(['Service', 'ServiceImport']))}]}]}});
  const gateway = () => ({apiVersion: 'gateway.networking.k8s.io/v1', kind: 'Gateway', metadata: meta('gw'),
    spec: {listeners: [{name: 'l', protocol: pick(['TCP', 'TLS', 'UDP', 'HTTP', 'tcp', undefined]), port: pick(ports)}]}});
  const selector = () => pick([{}, {matchLabels: {app: pick(names)}}, {matchLabels: {app: pick(names)}},
    {matchLabels: {tier: pick(['front', 'back'])}}, {matchExpressions: [{key: pick(['app', 'tier', 'kubernetes.io/metadata.name']),
      operator: pick(['In', 'NotIn', 'Exists', 'DoesNotExist', 'Other']), values: some([...names, 'a'], 2)}]},
    {matchLabels: {'kubernetes.io/metadata.name': pick(['a', 'b'])}}, {matchLabels: {team: 'x'}}]);
  const peer = () => pick([{podSelector: selector()}, {namespaceSelector: selector()}, {podSelector: selector(), namespaceSelector: selector()},
    {ipBlock: {cidr: pick(cidrs), except: often(0.3, () => some(cidrs, 2))}}]);
  const rule = side => ({[side]: often(0.85, () => some([peer(), peer(), peer()], 2)),
    ports: often(0.35, () => some([{port: pick(ports)}, {port: 'pg'}, {port: 5432, protocol: 'UDP'}, {port: 1, endPort: 9}, {protocol: 'TCP'}], 2))});
  const policy = () => ({apiVersion: pick(['networking.k8s.io/v1', 'networking.k8s.io/v1', 'extensions/v1beta1', 'other/v1']), kind: 'NetworkPolicy',
    metadata: meta(pick(['p', 'q', 'r'])), spec: {podSelector: selector(), policyTypes: often(0.25, () => pick([['Ingress'], ['Egress'], ['Ingress', 'Egress']])),
      ingress: often(0.75, () => some([rule('from'), rule('from'), rule('from')], 3)), egress: often(0.35, () => some([rule('to'), rule('to')], 2))}});
  const odd = () => pick([
    {apiVersion: 'v1', kind: 'Namespace', metadata: {name: pick(['a', 'b']), labels: often(0.8, () => ({team: pick(['x', 'y'])}))}},
    {apiVersion: 'cilium.io/v2', kind: 'CiliumNetworkPolicy', metadata: {name: 'c'}},
    {apiVersion: 'traefik.io/v1alpha1', kind: pick(['IngressRoute', 'VirtualService', 'Route']), metadata: {generateName: 't-'}},
    {apiVersion: 'v1', kind: 'Secret', metadata: {name: 's'}, stringData: {p: 'hunter2'}}, null, 5, {kind: 'Pod'}]);

  /** Every place in a tree: what holds it, and its key. */
  const places = (tree, found = []) => {
    for (const key of Object.keys(tree ?? {})) {
      found.push([tree, key]);
      if (tree[key] && typeof tree[key] === 'object') places(tree[key], found);
    }
    return found;
  };
  const text = (objects, asYaml) => {
    const files = [[], []];
    for (const object of objects) files[next() < 0.85 ? 0 : 1].push(object);
    return files.map((held, i) => {
      // Only the first file: the other is named .json.
      if (asYaml && i === 0) {
        const all = held.length > 1 && style() < 0.15 ? [{apiVersion: 'v1', kind: 'List', items: held}] : held;
        return all.map(o => yaml(o, style)).join('\n---\n');
      }
      if (held.length > 1 && next() < 0.15) return JSON.stringify({apiVersion: 'v1', kind: 'List', items: held});
      return held.map(o => JSON.stringify(o, null, next() < 0.2 ? 1 : 0)).join('\n---\n');
    });
  };

  const control = id => JSON.parse(readFileSync(join(root, 'controls/examples', `${id}.control.json`), 'utf8'));
  const pins = control('sec-pin-01'), open = control('sec-port-01');
  const design = () => {
    const ids = [...names, 'shop'];
    const nodes = ids.map(id => {
      const runtime = {};
      const set = (chance, key, value) => { if (next() < chance) runtime[key] = value(); };
      set(0.2, 'kubernetes-workload', () => pick([...names, 'a/api', 'b/db', ['api', 'job'], [], 'gone', 5]));
      set(0.08, 'privileged', () => pick([true, false, 1, 'yes']));
      set(0.08, 'host-network', () => pick([true, false, 0]));
      set(0.05, 'mounts-docker-socket', () => pick([true, false]));
      set(0.25, 'allowed-sources', () => pick([['10.40.1.0/24'], '10.0.0.0/8', ['10.40.1.0/25', '10.40.1.128/25'], ['0.0.0.0/0'], [], ['office'], 5, ['fd00::/8']]));
      set(0.05, 'external', () => pick([true, false]));
      set(0.05, 'compose-service', () => 'x');
      set(0.06, 'terraform-address', () => 'x.y');
      const node = {'unique-id': id, 'node-type': pick(['service', 'service', 'database', 'system', 'network']), name: id, description: id};
      if (Object.keys(runtime).length) node.metadata = [{runtime}];
      return node;
    });
    nodes.push({'unique-id': 'user', 'node-type': 'actor', name: 'user', description: 'user'});
    const relationships = Array.from({length: Math.floor(next() * 5)}, (_, i) => ({'unique-id': `r${i}`,
      'relationship-type': pick([
        {connects: {source: {node: pick([...ids, 'user'])}, destination: {node: pick(ids)}}},
        {connects: {source: {node: pick(ids)}, destination: {node: pick(ids)}}},
        {interacts: {actor: 'user', nodes: some(ids, 2)}},
        {'composed-of': {container: 'shop', nodes: some(names, 3)}},
        {'deployed-in': {container: pick(ids), nodes: some(names, 2)}}])}));
    const arch = {nodes, relationships};
    for (const one of some([pins, open, pins], 3)) {
      const holder = next() < 0.5 ? arch : pick([...nodes, ...relationships]);
      (holder.controls ??= {})[one.config['control-id']] = {requirements: [one]};
    }
    return arch;
  };

  const found = [];
  for (let i = 0; i < count; i++) {
    const repo = join(work, `manifest-${i}`);
    mkdirSync(join(repo, 'k8s'), {recursive: true});
    const objects = JSON.parse(JSON.stringify([workload(), ...some([workload(), workload()], 2), ...some([service(), service(), service()], 3),
      ...some([ingress(), route(), route(), gateway()], 2), ...some([policy(), policy(), policy()], 3), ...some([odd()], 2)]));
    // One time in three, values are swapped for ones of another kind, or taken out.
    if (next() < 0.33) {
      for (let change = 1 + Math.floor(next() * 3); change > 0; change--) {
        const inside = places(pick(objects));
        if (!inside.length) continue;
        const [of, key] = pick(inside);
        if (next() < 0.25) delete of[key];
        else of[key] = structuredClone(pick(other));
      }
    }
    const [one, two] = text(objects, style() < 0.5);
    writeFileSync(join(repo, 'k8s', 'a.yaml'), next() < 0.02 ? one.slice(0, Math.floor(next() * one.length)) : one);
    if (two) writeFileSync(join(repo, 'k8s', 'b.json'), two);
    const tool = i % 2 ? 'drift' : 'enforce';
    const options = {kubernetes: next() < 0.2 ? 'k8s/a.yaml' : 'k8s'};
    if (tool === 'enforce' && next() < 0.5) options.only = 'kubernetes';
    if (tool === 'enforce' && next() < 0.1) writeFileSync(join(repo, 'compose.yaml'), 'services:\n  x:\n    image: a\n');
    found.push({name: `manifest-${i}`, repo, arch: design(), tool, options});
  }
  return found;
}
