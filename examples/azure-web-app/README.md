# A web application on Azure

A generic application in Terraform (`main.tf`) and its approved design (`design.tenet.yaml`).

```
customer --HTTPS--> web app --HTTPS--> API app --TLS--> database (private)
                                       |--HTTPS--> file storage (private) <--HTTPS-- worker (function)
                                       |--HTTPS--> worker
                                       |--HTTPS--> notifier (container app, internal)
```

| Part | Azure resource | Protected by |
|---|---|---|
| Web frontend | Linux web app | HTTPS only, TLS 1.2 |
| API backend | Linux web app | HTTPS only, TLS 1.2, reachable only from the web frontend's subnet |
| Database | PostgreSQL flexible server | Private subnet, no public access, TLS required |
| File storage | Storage account | Private endpoints, no public access, no shared keys, HTTPS only |
| Upload processor | Linux function app | HTTPS only, TLS 1.2, reachable only from the API's subnet |
| Notification sender | Container app | Internal environment (virtual network only), plain HTTP refused |

The design says only what an actor connects to (the web frontend) may be reachable from the internet
(`SEC-EXPOSE-01`). The API and the worker pass with a "not verified" note: who their allow rules let in is not
checked.

The configuration has been planned, **never applied**, and the small test apps in `apps/` have **never run**.
`GET /check` on the web frontend is meant to try every connection in the drawing and say how each went; nothing
in Terraform deploys them. The container runs a placeholder image.

Reading it for a deployment (2026-12-28) found faults a plan accepts, now fixed but not proven by a deploy: two
subnets overlapped, the API had no identity for the file storage, its calls did not leave from its subnet so the
worker would refuse them, and the container app could be called only from inside its own environment, whose name
the network could not resolve.

## Before an apply

Never tried; from Azure's documentation and reading the code.

- The subscription needs these resource providers registered, because the plan registers none: `Microsoft.Web`,
  `Microsoft.DBforPostgreSQL`, `Microsoft.App`, `Microsoft.ContainerService`, `Microsoft.Network` and
  `Microsoft.Storage`.
- Whoever applies it must be able to create role assignments (Owner, or Contributor with User Access
  Administrator).
- To deploy a test app, run `npm install --omit=dev` in its folder and zip the folder with `node_modules`
  (`az webapp deploy` for web and API, `az functionapp deployment source config-zip` for the worker).
- `/check` is open to anyone and does real work on each request: destroy the stack when you are done with it.
- The allow rules cover each app's own site, not its deployment (SCM) site, which asks for a sign-in.

## Check it against the design

You need [OpenTofu](https://opentofu.org) (or Terraform, with the same commands) and `az login`. A plan creates
nothing and registers nothing on the subscription. From this folder:

```bash
export ARM_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
tofu init
tofu plan -out=tfplan
tofu show -json tfplan > plan.json
node ../../tenet/bin/tenet.mjs compare design.tenet.yaml --tfshow plan.json
```

`tfplan` and `plan.json` can hold passwords and account details in clear text. Git ignores them here; delete
them when you are done.

Run against a real Azure plan on 2026-12-26 (OpenTofu 1.13.13, azurerm 5) and again after the fixes on
2026-12-28: the stack as written has no errors. On the first of those, a copy with public access and plain HTTP on the storage account, HTTPS off on the function and plain
HTTP allowed on the container app was reported for each, against the part concerned. azurerm 5 itself refuses
a TLS version below 1.2 on a storage account. The SEC-EXPOSE-01 rows below were also reported on a real
plan, the container environment one on 2026-12-28.

## Break it on purpose

Change one line, plan again and compare. Each should be an error:

| Change in `main.tf` | Reported by |
|---|---|
| `https_only = false` on either web app or the function | the design, and SEC-TLS-01 |
| `value = "off"` for `require_secure_transport` | SEC-TLS-01 |
| `minimum_tls_version = "1.0"` on either web app | SEC-TLS-01 |
| `https_traffic_only_enabled = false` on the storage account | SEC-TLS-01 |
| `public_network_access = "Enabled"` on the storage account | the design, and SEC-DATA-01 |
| `allow_insecure_connections = true` on the container app | SEC-TLS-01 |
| `ip_restriction_default_action = "Allow"` on the API | SEC-EXPOSE-01 |
| an allow rule for `0.0.0.0/0` on the worker | SEC-EXPOSE-01 |
| let the worker allow `azurerm_subnet.web` too | undocumented path: web -> worker |
| add a database firewall rule from `0.0.0.0` to `255.255.255.255` | SEC-PORT-01 (2026-12-27) |
| `internal_load_balancer_enabled = false` on the container app's environment | SEC-EXPOSE-01 |
| `public_network_access_enabled = true` on the database | the design, and SEC-DATA-01 (Azure itself would refuse this with a delegated subnet) |

The stack has no firewall rules, so SEC-PORT-01 says it had nothing to read.

## What is not checked

Most of the network (DNS, private endpoints, routing), how the password is stored, and whether the parts really
talk to each other. A plan says what is allowed: `compare` reports access between parts that the design lacks, which
is why the web frontend has a subnet to itself.
