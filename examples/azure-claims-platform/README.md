# An insurance claims platform on Azure

A larger worked example: 23 parts in nine groups, on AKS with PostgreSQL, Blob Storage, Service Bus and Key Vault,
behind an Application Gateway and API Management. One approved design, [`design.tenet.yaml`](design.tenet.yaml), is
checked against the organisation's standards, a Terraform plan, the Kubernetes manifests and the code. Below it are
twenty-two planted mistakes, with what `tenet` says about each, all of them reported. Read
[what it misses](#what-it-misses) before relying on a clean run.

It is fictional, has been planned with OpenTofu but **never applied**, and its service code is stubs that have
**never run**. It [would not work as deployed without more](#before-it-could-run).

![Overview: each group as one box](design.overview.svg)

## The pictures

One design file gives all of them (`render --views`): [the whole system](design.svg), [the overview](design.overview.svg),
and one per group, such as [claims](design.view-claims.svg), [payments](design.view-payments.svg) and
[the edge](design.view-edge.svg).

## What is here

| Path | What it is |
|---|---|
| `design.tenet.yaml` | The design: parts, connections, controls, one waiver |
| `standards/` | What the security team requires: TLS on every connection, protected databases, login and audit logging in every service |
| `infra/main.tf` | The Azure resources |
| `plan.json` | A saved `tofu show -json` plan of them, with the tenant id replaced, so nothing needs an Azure sign-in |
| `k8s/` | The workloads, their load balancers and network policies |
| `services/` | Stubs showing where each request is signed in and recorded |
| `mistakes.mjs` | The planted mistakes |

## Run it

From this folder:

```bash
node ../../tenet/bin/tenet.mjs render design.tenet.yaml --views
node ../../tenet/bin/tenet.mjs check design.tenet.yaml --tfshow plan.json --kubernetes k8s
node ../../tenet/bin/tenet.mjs compare design.tenet.yaml --tfshow plan.json
node ../../tenet/bin/tenet.mjs compare design.tenet.yaml --kubernetes k8s
```

All four pass with no errors. A pass is not the same as everything being proven: `check` also reports

- 13 lines of `SEC-TLS-01` **not verified**: `tenet` cannot tell from the plan how a connection to a service in the
  cluster, to the payment provider, to Key Vault or to Log Analytics is encrypted;
- 5 lines of `SEC-DATA-01` **not verified** for want of a Compose file, which this system does not have;
- one warning for the waived login check on the notification worker, which takes no requests.

Read those. `--strict` fails on them.

## What it catches

Each command plants one mistake in a throwaway copy and runs `tenet` on it. The output is checked by a test, so it
cannot fall behind the tool.

### In the Azure plan

#### A database opened to the internet

Both the difference from the design and the broken control are reported, on the database.

```bash
node mistakes.mjs public-database
```

```text
ERROR   claims-db  node 'claims-db': public_network_access_enabled is True deployed, model says False
ERROR   claims-db  SEC-DATA-01  Database must not allow public network access [azurerm_postgresql_flexible_server.db["claims"]: public_network_access_enabled = True]
(exit 1; notes and "not verified" lines are left out)
```

#### A database port opened to the internet

A security group gains a rule for 5432. It is the gateway's group, so no database is exposed by it, but the control forbids the rule anywhere.

```bash
node mistakes.mjs open-database-port
```

```text
ERROR   SEC-PORT-01  No database or admin port may be open to the whole internet [azurerm_network_security_group.gateway: lets the whole internet (Internet) reach port 5432]
(exit 1; notes and "not verified" lines are left out)
```

#### API Management made public

Apps, gateways, load balancers, API Management, Key Vault and Service Bus are judged for this.

```bash
node mistakes.mjs public-api-management
```

```text
ERROR   apim  node 'apim': virtual_network_type is 'None' deployed, model says 'Internal'
ERROR   SEC-EXPOSE-01  Only parts that outside actors connect to may be reachable from the internet [azurerm_api_management.apim: reachable from the internet: virtual_network_type is not 'Internal' and public_network_access_enabled is not false; if outside actors use it, connect an actor to that part itself and name it in the part's runtime.terraform-address]
(exit 1; notes and "not verified" lines are left out)
```

#### Key Vault opened to the internet

The vault is not switched off from public networks, and no network rule denies by default.

```bash
node mistakes.mjs public-key-vault
```

```text
ERROR   SEC-EXPOSE-01  Only parts that outside actors connect to may be reachable from the internet [azurerm_key_vault.vault: reachable from the internet: public_network_access_enabled is not false and network_acls does not deny by default; if outside actors use it, connect an actor to that part itself and name it in the part's runtime.terraform-address]
(exit 1; notes and "not verified" lines are left out)
```

#### Service Bus opened to the internet

The same, for the message namespace.

```bash
node mistakes.mjs public-service-bus
```

```text
ERROR   SEC-EXPOSE-01  Only parts that outside actors connect to may be reachable from the internet [azurerm_servicebus_namespace.bus: reachable from the internet: public_network_access_enabled is not false and network_rule_set does not deny by default; if outside actors use it, connect an actor to that part itself and name it in the part's runtime.terraform-address]
(exit 1; notes and "not verified" lines are left out)
```

#### The gateway forwarding over plain HTTP

The listeners stay HTTPS; only what the gateway sends on to the portal and back office changes.

```bash
node mistakes.mjs plain-http-to-the-portal
```

```text
ERROR   r-customer-gateway  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_application_gateway.edge: it forwards over plain HTTP (backend_http_settings 'https')]
ERROR   r-claims-handler-gateway  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_application_gateway.edge: it forwards over plain HTTP (backend_http_settings 'https')]
ERROR   r-fraud-analyst-gateway  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_application_gateway.edge: it forwards over plain HTTP (backend_http_settings 'https')]
ERROR   r-gateway-portal  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_application_gateway.edge: it forwards over plain HTTP (backend_http_settings 'https')]
ERROR   r-gateway-backoffice  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_application_gateway.edge: it forwards over plain HTTP (backend_http_settings 'https')]
ERROR   r-payment-api-payment-provider  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_application_gateway.edge: it forwards over plain HTTP (backend_http_settings 'https')]
(exit 1; notes and "not verified" lines are left out)
```

#### A database that stops requiring TLS

The four database servers come from one `for_each`. With `--tf-dir infra` the `.tf` files show which server each setting is for, so only the connection to that database is reported (this needs `python-hcl2`). Without it a plan cannot show that, and every connection to a database is reported.

```bash
node mistakes.mjs no-tls
```

```text
ERROR   r-payment-api-ledger-db  SEC-TLS-01  TLS 1.2 or higher must be enforced [azurerm_postgresql_flexible_server_configuration.require_tls["ledger"]: require_secure_transport = 'off']
(exit 1; notes and "not verified" lines are left out)
```

#### A role grant the design does not have

A service is given a data store directly.

```bash
node mistakes.mjs extra-grant
```

```text
ERROR   claims-api  'claims-api' is given access to 'document-store' (azurerm_role_assignment.shortcut), but the design has no connection claims-api -> document-store
(exit 1; notes and "not verified" lines are left out)
```

#### Owner of the whole resource group

A worker that only reads a queue can now do anything to everything else in the group. One grant is reported once for each part it reaches that the design does not connect.

```bash
node mistakes.mjs owner-on-the-resource-group
```

```text
ERROR   notifier  'notifier' is given access to 'aks' (azurerm_role_assignment.owner), but the design has no connection notifier -> aks
ERROR   notifier  'notifier' is given access to 'claims-db' (azurerm_role_assignment.owner), but the design has no connection notifier -> claims-db
ERROR   notifier  'notifier' is given access to 'document-store' (azurerm_role_assignment.owner), but the design has no connection notifier -> document-store
ERROR   notifier  'notifier' is given access to 'fraud-db' (azurerm_role_assignment.owner), but the design has no connection notifier -> fraud-db
ERROR   notifier  'notifier' is given access to 'ledger-db' (azurerm_role_assignment.owner), but the design has no connection notifier -> ledger-db
ERROR   notifier  'notifier' is given access to 'policy-db' (azurerm_role_assignment.owner), but the design has no connection notifier -> policy-db
ERROR   notifier  'notifier' is given access to 'vault' (azurerm_role_assignment.owner), but the design has no connection notifier -> vault
(exit 1; notes and "not verified" lines are left out)
```

### In the Kubernetes manifests

#### A network policy that names a caller too many

Only a rule that names particular pods or namespaces is compared.

```bash
node mistakes.mjs extra-network-access
```

```text
ERROR   fraud-api  'fraud-api' can reach 'document-api' (NetworkPolicy to-document-api), but the model has no connection fraud-api -> document-api
(exit 1; notes and "not verified" lines are left out)
```

#### SSH opened with a NodePort

`SEC-PORT-01` reads the manifests too, so a database or admin port opened from outside the cluster is reported.

```bash
node mistakes.mjs ssh-node-port
```

```text
ERROR   claims-api  'claims-api' is reachable from outside the cluster (Service claims-debug is a NodePort), but no actor connects to it
ERROR   claims-api  SEC-PORT-01  No database or admin port may be open to the whole internet [Deployment claims-platform/claims-api: port 22 is open: Service claims-debug is a NodePort]
(exit 1; notes and "not verified" lines are left out)
```

#### A load balancer that becomes public

One annotation removed.

```bash
node mistakes.mjs public-service
```

```text
ERROR   claims-api  'claims-api' is reachable from outside the cluster (Service claims-api is a LoadBalancer), but no actor connects to it
(exit 1; notes and "not verified" lines are left out)
```

#### A network policy that lets every pod in

The policy still names API Management's subnet; the extra rule makes that meaningless.

```bash
node mistakes.mjs every-pod-allowed
```

```text
ERROR   claims-api  'claims-api' names who may call it, and NetworkPolicy to-claims-api also lets any pod in its namespace in
(exit 1; notes and "not verified" lines are left out)
```

#### A network policy with a wider range

Each part lists the ranges it expects in `runtime.allowed-sources`.

```bash
node mistakes.mjs wider-address-range
```

```text
ERROR   claims-api  'claims-api' admits 10.40.0.0/16 (NetworkPolicy to-claims-api), which its runtime.allowed-sources does not cover
(exit 1; notes and "not verified" lines are left out)
```

#### A privileged container

Reported unless the design says it is meant.

```bash
node mistakes.mjs privileged-pod
```

```text
ERROR   notifier  Deployment claims-platform/notifier runs a privileged container; if that is meant, set runtime.privileged: true on its part
(exit 1; notes and "not verified" lines are left out)
```

#### A service nobody designed

A warning, so it does not fail the build.

```bash
node mistakes.mjs undesigned-service
```

```text
WARNING Deployment claims-platform/data-export is deployed but not in the architecture
(exit 0; notes and "not verified" lines are left out)
```

#### An image tagged `latest` in a manifest

`SEC-PIN-01`, on the whole design, judges every image the manifests run.

```bash
node mistakes.mjs latest-image
```

```text
ERROR   SEC-PIN-01  Image must have a version tag (not latest) or a digest [Deployment claims-platform/fraud-api image 'claimsregistry.azurecr.io/fraud-api:latest']
(exit 1; notes and "not verified" lines are left out)
```

### In the code

#### A new handler file with no login check

Every route in a file matching `routes/*.js` must hold the marker.

```bash
node mistakes.mjs no-login-check
```

```text
ERROR   payment-api  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' for app.post( in services/payment-api/routes/refunds.js:2]
WARNING notifier  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' in services/notifier/routes/queue.js] (waived by security team until 2099-01-01: takes no requests, it reads a queue)
(exit 1; notes and "not verified" lines are left out)
```

#### An unguarded route beside a guarded one

The login and audit controls name the text that starts a route (`routes`), so each route must hold the marker, not only its file.

```bash
node mistakes.mjs unguarded-route-in-a-file
```

```text
ERROR   claims-api  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' for app.delete( in services/claims-api/routes/claims.js:11]
WARNING notifier  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' in services/notifier/routes/queue.js] (waived by security team until 2099-01-01: takes no requests, it reads a queue)
(exit 1; notes and "not verified" lines are left out)
```

#### A handler in a folder the pattern does not name

The pattern is `routes/*.js`, but any file in the service's code with a route is judged.

```bash
node mistakes.mjs handler-in-a-subfolder
```

```text
ERROR   claims-api  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' for app.delete( in services/claims-api/routes/admin/purge.js:2]
WARNING notifier  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' in services/notifier/routes/queue.js] (waived by security team until 2099-01-01: takes no requests, it reads a queue)
(exit 1; notes and "not verified" lines are left out)
```

#### A committed access key

AWS-style access keys and private key headers are looked for, and the Azure keys below. This one is made up.

```bash
node mistakes.mjs committed-key
```

```text
ERROR   SEC-SECRET-01  Private key or cloud access key committed [services/shared/config.js:1]
WARNING notifier  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' in services/notifier/routes/queue.js] (waived by security team until 2099-01-01: takes no requests, it reads a queue)
(exit 1; notes and "not verified" lines are left out)
```

#### A storage key in the code

The keys in Azure storage, Service Bus and Event Hubs connection strings are looked for; a SAS URL or a key on its own is not. This one is made up.

```bash
node mistakes.mjs storage-key-in-code
```

```text
ERROR   SEC-SECRET-01  Private key or cloud access key committed [services/shared/config.js:1]
WARNING notifier  SEC-AUTHN-01  API handlers must use requireAuth( [no 'requireAuth(' in services/notifier/routes/queue.js] (waived by security team until 2099-01-01: takes no requests, it reads a queue)
(exit 1; notes and "not verified" lines are left out)
```

## What it misses

### What `routes` does not see

It reads text, not code. A helper written between two routes that holds the marker hides a gap. A login check applied
to a whole app (`app.use(requireAuth())`) does not count, and a route written in a way the list does not name, such
as `router.get(`, is not seen. The notification worker takes no requests, so it names no routes.

## Before it could run

Nothing here has been applied, so expect faults that only a deployment shows. Already known to be missing: the
gateway's certificate (you supply it), images in the registry and real service code, each service account's
`azure.workload.identity/client-id` annotation (the id is only known after an apply), the database roles inside
each server, and API Management's operations and token validation.

## Also not checked

Whether the parts can really reach each other; DNS, private endpoints and routing; the settings inside API
Management and the Application Gateway's web application firewall; TLS inside the cluster; and anything made
outside the plan and the manifests. [Page 15](../../docs/15-yaml-and-preview.md#limits) lists the limits.

## Plan it yourself

Needs [OpenTofu](https://opentofu.org) and `az login`. A plan creates nothing. From this folder:

```bash
export ARM_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
export TF_VAR_tenant_id="$(az account show --query tenantId -o tsv)"
export TF_VAR_certificate_secret_id="https://your-vault.vault.azure.net/secrets/gateway-cert"
tofu -chdir=infra init
tofu -chdir=infra plan -out=tfplan
tofu -chdir=infra show -json tfplan > my-plan.json
node ../../tenet/bin/tenet.mjs compare design.tenet.yaml --tfshow my-plan.json
```

A plan file holds your account identifiers; do not commit it. Do not apply this: it is not proven to work and
would cost money.
