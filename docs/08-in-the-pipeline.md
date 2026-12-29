# 8. In the pipeline: enforcement and drift

*Audience: security architects, platform engineers, and delivery leads. Reading time: 15 minutes.*
*A walk-through of the JSON route is in [`../GUIDE.md`](../GUIDE.md) sections 5 to 7. The commands are in [page 15](15-yaml-and-preview.md).*

## Two different checks

```mermaid
flowchart LR
    subgraph design["Design time: CALM does this"]
        arch["Architecture<br/>(the document)"] -->|"calm validate -p pattern"| conf{"Conforms to<br/>patterns and controls?"}
    end
    subgraph deploy["Deployment time: you add this"]
        arch2["Architecture<br/>(the document)"] --> dr{"drift check"}
        real["compose.yaml or<br/>terraform show -json"] --> dr
    end
    subgraph run["Run time: other tools"]
        policy["Azure Policy, Defender, Checkov, OPA,<br/>runtime scanners"]
    end
    conf -.-> dr
    dr -.-> policy
```

| Layer | Question | Provided by |
|---|---|---|
| **Conformance** | Does the documented design satisfy our rules? | `calm validate -p ... -a ...` **(tested)** |
| **Drift** | Does the deployment definition still match the documented design? | `tenet compare` ([page 15](15-yaml-and-preview.md#compare-with-a-deployment)), which runs `tools/drift.py` and marks the diagram. Compose files and Terraform plans **(tested)** |
| **Compliance of live configuration** | Is the running cloud actually configured securely? | Dedicated policy tools **(not tested here)**; CALM names the controls they should evidence |

Be honest with stakeholders: **"CALM validated" means "the architecture document is compliant", not "production is compliant".**

## Conformance gate

```sh
calm validate -p governance/secure.pattern.json -a architecture/opsdeck.json -u governance/url-map.json --strict
```
Fail the build on a non-zero exit code. Surface the error `path` to the developer. Output with `-f junit -o report.xml` for CI test reports.

Where to keep the governance files so projects cannot weaken them: in a separate repository owned by security architecture. CI checks it out (or fetches the URL) at a pinned version, rather than reading a copy from the project.

## Drift check: how it works **(tested)**

Each node that has a real counterpart says what it is deployed as, with `runtime`. In YAML:

```yaml
nodes:
  guard: {type: service, runtime: {compose-service: opsdeck-guard, mounts-docker-socket: true}}
  db:    {type: database, runtime: {terraform-address: aws_db_instance.orders, publicly_accessible: false}}
```

In CALM JSON the same entry sits under the node's `metadata`. Then:

```sh
node tenet/bin/tenet.mjs compare design.tenet.yaml --compose compose.yaml
node tenet/bin/tenet.mjs compare design.tenet.yaml --tfshow plan.json
```

| Finding | Meaning |
|---|---|
| Missing | A declared resource is not deployed |
| Unmodelled | Something is deployed that the design does not mention |
| Drift | A property differs: the dashboard now mounts the Docker socket, the design says it does not |
| Unreachable | Compose: the design says A talks to B, but they share no network |
| Undocumented path | Compose: A and B share an internal network with no connection in the design. Terraform: a grant or network rule lets one part reach another, and the design has no connection that way |

The checks of the design's controls that read the same file run too. What cannot be judged is said so, so silence is
not read as a pass. The severities and limits are in [page 15](15-yaml-and-preview.md#compare-with-a-deployment).

On 2026-12-11 the first version reported one gap in our opsdeck model (a missing worker to ntfy arrow), then caught all
four faults we planted in a copy of `compose.yaml`:

```
DRIFT       node 'dashboard': mounts-docker-socket is True in deployment, model says False
MISSING     node 'egress' maps to 'opsdeck-egress', not deployed
UNMODELLED  debug-shell is deployed but not in the architecture
UNDOCUMENTED PATH  'guard' and 'dashboard' share a network but the model has no relationship
```

It compares structure and the properties you list. It does not read application code, and a property you do not
list cannot drift-alert.

## The enforcement layer: controls that check the repository **(tested)**

CALM validates the *document*. To make the document's controls bite on **code during development**, each control carries
an `enforcement` list: machine-runnable checks that are bound to the control, live in the architecture file, and run against the repo.

```mermaid
flowchart LR
    sec["Security architect owns the<br/>requirement schema"] -->|"pins mandatory checks"| ctrl
    team["Project team writes the config<br/>incl. enforcement bindings"] --> ctrl["Control in the<br/>architecture document"]
    ctrl -->|"calm validate"| doc{"Document valid and<br/>mandatory checks present?"}
    ctrl -->|"enforce.py --repo ."| code{"Repository obeys<br/>the checks?"}
    doc --> gate["PR gate"]
    code --> gate
```

The check types are listed in [page 14](14-control-library-and-templates.md#the-check-types); `tools/enforce.py`
implements them. These three carry the opsdeck example:

| Check | Meaning | Example from opsdeck |
|---|---|---|
| `forbid-pattern` | No file matching `paths` (minus `exclude`) may contain `regex`; with `code-extensions`, nor any source file | Dashboard must not `import worker`. Only `guard.py` may name `/var/run/docker.sock`. |
| `require-pattern` | At least one matching file must contain `regex`; with no matching file it is "not verified" | Writes must go through the worker client |
| `compose-socket-holders` | Only services whose node is modelled with `mounts-docker-socket` may mount the socket | Dashboard mounting `docker.sock` is refused |

The binding sits inside the control config, so it is part of the architecture document:

```json
"config": { "control-id": "SEC-RO-01", "name": "Read-only user interface", "description": "...",
  "enforcement": [
    { "check": "forbid-pattern", "paths": ["dashboard/**/*.py"], "regex": "^\\s*(from|import)\\s+worker\\b",
      "message": "Dashboard must not import worker code" } ] }
```

**Results on the project's real repository:**

| Run | Result |
|---|---|
| Real repo, 5 checks across 2 controls | `All 5 enforcement checks pass`, exit 0 |
| Scratch copy with 4 planted violations | All 4 caught, each with control ID, file and line, exit 1 |
| Typo in a check name (`forbid-patern`) | Rejected by `calm validate`, because the requirement schema defines the allowed check shapes |
| Team weakens a mandatory regex to `^never-matches$` | Rejected by `calm validate`, because the security-owned requirement schema uses `contains` to pin the mandatory check |

The planted violations were: the dashboard importing worker code, the dashboard making a POST to Docker, the worker naming the socket directly, and the dashboard mounting `docker.sock`.

**Why this split matters:** the security architect writes the requirement schema, including which checks are mandatory.
The team can add extra checks, but cannot remove or weaken the mandatory ones without failing `calm validate`. The message
when that happens is noisy (`must be equal to constant`, repeated), so tell developers to read the `path`, not the text.

**What an enforcement check is and is not.** These are pattern checks over source text and compose files. They are good for
architectural invariants (layer boundaries, forbidden imports, who may hold a privilege). They do not understand code
semantics. For deeper rules, bind the control to a real analyser instead: a Semgrep rule, an ArchUnit or import-linter test, a
Conftest policy on Terraform. The binding in the document would name the tool and rule ID, and the runner would call it. **(design suggestion, not tested)**

## Terraform plans and live systems

CALM does not read either. This repository reads **plans**: the output of `tofu show -json` or `terraform show -json`,
of a plan or of state, on Azure, Google Cloud and AWS.

| You want | Use |
|---|---|
| Parts missing, extra or set differently; access the design does not have | `tenet compare --tfshow` |
| Controls on the plan: private and encrypted data stores, TLS, what is exposed, open database and admin ports | `tenet check --tfshow` |
| A first design for a project that has only Terraform | `tenet draft` ([page 15](15-yaml-and-preview.md#draft-a-design-from-terraform)) |

These were run on real OpenTofu plans of small examples (`examples/`), none of which was applied. Nothing reads a live
subscription or account. Keep Azure Policy, Defender for Cloud, Checkov or OPA as the enforcers of running configuration,
and use `control-id` to connect their findings to parts of the design. **(general knowledge, not tested here)**

**A plan file holds passwords in clear text.** Make it in the CI job, and do not commit or upload it.

## A pipeline

For a YAML design, copy [`templates/starter/ci/tenet.yml`](../templates/starter/ci/tenet.yml): it runs `tenet check`, then
`tenet compare` against a Compose file or a plan if you name one. **(the job has not been run; the commands have)**

For a CALM JSON project, `templates/init.sh` adds `check.sh` and a workflow that runs `calm validate` and then
`tools/enforce.py` ([page 14](14-control-library-and-templates.md#starter-templates)).

Make the job a **required status check** so that a change to `compose.yaml` without a design update cannot merge.

## Rollout advice

| Stage | Mode | Why |
|---|---|---|
| Month 1 | Report only (job does not block) | Learn what fails and why, fix the patterns and false positives |
| Month 2 | Block on `validate` | Rules are stable, teams know the model |
| Month 3 | Block on drift | Teams trust the checker |

## Where this stops

- It cannot see application behaviour or authorisation logic. Keep unit and integration tests for those. In opsdeck, the guard's allowed and refused tests remain the real enforcement of its invariants.
- A model can be wrong in a way the drift check cannot see, if the checked properties are too few. Add properties when an incident reveals one.
- A team that wants to cheat can edit both the model and the deployment. Protect the governance repository, and review changes to `runtime` metadata.
