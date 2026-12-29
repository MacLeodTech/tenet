// Realistic mistakes, each planted in a throwaway copy of this example, to see what tenet says about it.
//   node mistakes.mjs                 list them
//   node mistakes.mjs public-database run one and print tenet's report
// The committed example is never changed. Terraform mistakes edit the committed plan, so nothing signs in to Azure.
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const TENET = resolve(HERE, '../../tenet/bin/tenet.mjs');

const TFSHOW = ['compare', 'design.tenet.yaml', '--tfshow', 'plan.json'];
const KUBE = ['compare', 'design.tenet.yaml', '--kubernetes', 'k8s'];
const CHECK = ['check', 'design.tenet.yaml', '--tfshow', 'plan.json', '--kubernetes', 'k8s'];

const edit = (dir, file, from, to) => {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  if (!text.includes(from)) throw new Error(`${file} no longer has: ${from}`);
  writeFileSync(path, text.replace(from, () => to));
};

/** Change one resource of the committed plan, both as planned and as a change. */
const plan = (dir, change) => {
  const path = join(dir, 'plan.json');
  const json = JSON.parse(readFileSync(path, 'utf8'));
  change({
    set(address, values) {
      const planned = json.planned_values.root_module.resources.find(r => r.address === address);
      const changed = json.resource_changes.find(r => r.address === address);
      if (!planned || !changed) throw new Error(`the plan no longer has ${address}`);
      Object.assign(planned.values, values);
      Object.assign(changed.change.after, values);
    },
    get: address => json.planned_values.root_module.resources.find(r => r.address === address)?.values,
    /** A new resource, written like the one at `like`; `refers` are the addresses its arguments name. */
    add(like, name, values, refers) {
      const source = json.planned_values.root_module.resources.find(r => r.address === like);
      const address = `${source.type}.${name}`;
      const made = {...structuredClone(source), address, name, values: {...source.values, ...values}};
      delete made.index;
      json.planned_values.root_module.resources.push(made);
      json.resource_changes.push({address, mode: 'managed', type: source.type, name,
        provider_name: source.provider_name, change: {actions: ['create'], before: null, after: made.values, after_unknown: {}}});
      json.configuration.root_module.resources.push({address, mode: 'managed', type: source.type, name,
        expressions: Object.fromEntries(Object.entries(refers).map(([key, to]) => [key, {references: to}]))});
    },
  });
  writeFileSync(path, JSON.stringify(json));
};

const route = "const {auditLog} = require('../../shared/audit');\nmodule.exports = app => app.delete('/claims/:id', (q, r) => auditLog(q.user, 'claims.delete', q.params.id));\n";

export const MISTAKES = {
  'public-database': {
    what: 'The claims database is opened to the internet.',
    plant: dir => plan(dir, p => p.set('azurerm_postgresql_flexible_server.db["claims"]', {public_network_access_enabled: true})),
    run: TFSHOW,
  },
  'no-tls': {
    what: 'The ledger database stops requiring TLS.',
    plant: dir => plan(dir, p => p.set('azurerm_postgresql_flexible_server_configuration.require_tls["ledger"]', {value: 'off'})),
    run: [...TFSHOW, '--tf-dir', 'infra'],
  },
  'extra-grant': {
    what: 'The claims service is given the document store itself, instead of asking the document service.',
    plant: dir => plan(dir, p => p.add('azurerm_role_assignment.documents', 'shortcut', {role_definition_name: 'Storage Blob Data Reader'}, {
      scope: ['azurerm_storage_account.documents.id', 'azurerm_storage_account.documents'],
      principal_id: ['azurerm_user_assigned_identity.service["claims-api"].principal_id',
        'azurerm_user_assigned_identity.service["claims-api"]', 'azurerm_user_assigned_identity.service'],
    })),
    run: TFSHOW,
  },
  'owner-on-the-resource-group': {
    what: 'The notification worker is made Owner of the whole resource group.',
    plant: dir => plan(dir, p => p.add('azurerm_role_assignment.documents', 'owner', {role_definition_name: 'Owner'}, {
      scope: ['azurerm_resource_group.claims.id', 'azurerm_resource_group.claims'],
      principal_id: ['azurerm_user_assigned_identity.service["notifier"].principal_id',
        'azurerm_user_assigned_identity.service["notifier"]', 'azurerm_user_assigned_identity.service'],
    })),
    run: TFSHOW,
  },
  'open-database-port': {
    what: 'Someone debugging lets the internet reach port 5432 on the gateway subnet\'s security group.',
    plant: dir => plan(dir, p => {
      const rules = p.get('azurerm_network_security_group.gateway').security_rule;
      p.set('azurerm_network_security_group.gateway', {security_rule: [...rules,
        {...rules[0], name: 'debug', priority: 120, destination_port_range: '5432'}]});
    }),
    run: TFSHOW,
  },
  'public-api-management': {
    what: 'API Management is taken out of the virtual network.',
    plant: dir => plan(dir, p => p.set('azurerm_api_management.apim', {virtual_network_type: 'None'})),
    run: TFSHOW,
  },
  'no-login-check': {
    what: 'A new payment handler is added without requireAuth.',
    plant: dir => writeFileSync(join(dir, 'services/payment-api/routes/refunds.js'),
      "const {auditLog} = require('../../shared/audit');\nmodule.exports = app => app.post('/refunds', (q, r) => auditLog(q.user, 'refund', q.body));\n"),
    run: CHECK,
  },
  'committed-key': {
    what: 'A cloud access key is committed.',
    // Put together here so that this file does not itself hold something that looks like a key.
    plant: dir => writeFileSync(join(dir, 'services/shared/config.js'), `exports.key = '${'AKIA'}${'EXAMPLE0'.repeat(2)}';\n`),
    run: CHECK,
  },
  'extra-network-access': {
    what: 'A network policy lets the fraud service call the document service.',
    plant: dir => edit(dir, 'k8s/document-api.yaml', '        - podSelector: {matchLabels: {app: claims-api}}\n',
      '        - podSelector: {matchLabels: {app: claims-api}}\n        - podSelector: {matchLabels: {app: fraud-api}}\n'),
    run: KUBE,
  },
  'public-service': {
    what: 'The claims service loses the annotation that keeps its load balancer internal.',
    plant: dir => edit(dir, 'k8s/claims-api.yaml', 'service.beta.kubernetes.io/azure-load-balancer-internal: "true"', 'team: claims'),
    run: KUBE,
  },
  'privileged-pod': {
    what: 'The notification worker is made privileged.',
    plant: dir => edit(dir, 'k8s/notifier.yaml', 'image: claimsregistry.azurecr.io/notifier:1.4.2',
      'image: claimsregistry.azurecr.io/notifier:1.4.2\n          securityContext: {privileged: true}'),
    run: KUBE,
  },
  'undesigned-service': {
    what: 'A service nobody designed is deployed.',
    plant: dir => writeFileSync(join(dir, 'k8s/export.yaml'), readFileSync(join(dir, 'k8s/notifier.yaml'), 'utf8')
      .replaceAll('notifier', 'data-export')),
    run: KUBE,
  },
  'latest-image': {
    what: 'A manifest deploys the image tagged latest.',
    plant: dir => edit(dir, 'k8s/fraud-api.yaml', 'fraud-api:1.4.2', 'fraud-api:latest'),
    run: KUBE,
  },
  'every-pod-allowed': {
    what: 'A network policy lets every pod call the claims service.',
    plant: dir => edit(dir, 'k8s/claims-api.yaml', '        - ipBlock: {cidr: 10.40.1.0/24}\n',
      '        - ipBlock: {cidr: 10.40.1.0/24}\n        - podSelector: {}\n'),
    run: KUBE,
  },
  'wider-address-range': {
    what: 'A network policy lets the whole virtual network call the claims service.',
    plant: dir => edit(dir, 'k8s/claims-api.yaml', 'cidr: 10.40.1.0/24', 'cidr: 10.40.0.0/16'),
    run: KUBE,
  },
  'ssh-node-port': {
    what: 'Someone debugging opens SSH on the claims service with a NodePort.',
    plant: dir => writeFileSync(join(dir, 'k8s/debug.yaml'), ['apiVersion: v1', 'kind: Service',
      'metadata: {name: claims-debug, namespace: claims-platform}',
      'spec: {type: NodePort, selector: {app: claims-api}, ports: [{port: 22}]}', ''].join('\n')),
    run: KUBE,
  },
  'public-key-vault': {
    what: 'The key vault is opened to the internet.',
    plant: dir => plan(dir, p => p.set('azurerm_key_vault.vault', {public_network_access_enabled: true})),
    run: TFSHOW,
  },
  'public-service-bus': {
    what: 'Service Bus is opened to the internet.',
    plant: dir => plan(dir, p => p.set('azurerm_servicebus_namespace.bus', {public_network_access_enabled: true})),
    run: TFSHOW,
  },
  'plain-http-to-the-portal': {
    what: 'The gateway talks to the portal over plain HTTP.',
    plant: dir => plan(dir, p => {
      const settings = p.get('azurerm_application_gateway.edge').backend_http_settings;
      p.set('azurerm_application_gateway.edge', {backend_http_settings: settings.map(s => ({...s, protocol: 'Http', port: 80}))});
    }),
    run: TFSHOW,
  },
  'storage-key-in-code': {
    what: 'An Azure storage connection string is committed.',
    plant: dir => writeFileSync(join(dir, 'services/shared/config.js'),
      `exports.storage = 'AccountName=claims;${'AccountKey'}=${'bWFkZXVw'.repeat(11).slice(0, 86)}==';\n`),
    run: CHECK,
  },
  'unguarded-route-in-a-file': {
    what: 'A route with no login check is added to a file that already has one.',
    plant: dir => writeFileSync(join(dir, 'services/claims-api/routes/claims.js'),
      readFileSync(join(dir, 'services/claims-api/routes/claims.js'), 'utf8') + route.split('\n')[1] + '\n'),
    run: CHECK,
  },
  'handler-in-a-subfolder': {
    what: 'A handler with no login check is added in routes/admin/, which the pattern routes/*.js does not match.',
    plant: dir => {
      mkdirSync(join(dir, 'services/claims-api/routes/admin'));
      writeFileSync(join(dir, 'services/claims-api/routes/admin/purge.js'), route.replace('../../', '../../../'));
    },
    run: CHECK,
  },
};

/** Plant one mistake in a copy of the example and run tenet on it. */
export function reproduce(name) {
  const mistake = MISTAKES[name];
  if (!mistake) throw new Error(`no mistake called ${name}; there are ${Object.keys(MISTAKES).join(', ')}`);
  const dir = mkdtempSync(join(tmpdir(), 'tenet-claims-'));
  try {
    cpSync(HERE, dir, {recursive: true});
    // The standards name the control library of this repository, which the copy is no longer inside.
    edit(dir, 'standards/standards.yaml', '../../../controls', resolve(HERE, '../../controls'));
    mistake.plant(dir);
    const r = spawnSync(process.execPath, [TENET, ...mistake.run, '--format', 'json'], {cwd: dir, encoding: 'utf8'});
    if (!r.stdout.trim().startsWith('[')) throw new Error(r.stdout + r.stderr);
    return {status: r.status, findings: JSON.parse(r.stdout)};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** What the command line prints for one mistake; the README quotes it. */
export function report(name) {
  const {status, findings} = reproduce(name);
  const lines = findings.filter(f => f.severity !== 'info' && !f.unverified)
    .map(f => `${f.severity.toUpperCase().padEnd(8)}${[f.element, f.control, f.message].filter(Boolean).join('  ')}`);
  return [...lines, `(exit ${status}; notes and "not verified" lines are left out)`].join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name] = process.argv.slice(2);
  if (!name) {
    for (const [id, {what}] of Object.entries(MISTAKES)) console.log(`${id.padEnd(28)}${what}`);
  } else {
    console.log(`${(MISTAKES[name])?.what ?? ''}\n${report(name)}`);
  }
}
