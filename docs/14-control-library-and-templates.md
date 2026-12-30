# 14. Control library and starter templates

**Audience:** security architects (who own the controls) and project teams (who adopt them).
**Where the files live:** `controls/` (the library), `templates/` (the starter), `tools/` (the runners).

## The idea in one paragraph

A **control** here is more than a sentence in a document. It is three things bound together:
a *requirement schema* the security team owns, a *config* the project team fills in on the node
it applies to, and an *enforcement* list that says how a repository proves it complies. The
schema pins the checks that must exist, so a team can tighten a control but cannot quietly
weaken it. `calm validate` checks the design; `tools/enforce.py` checks the code.

An organisation's own copy of this library, with rules for which parts need which control, is a
standards repository: see [page 15](15-yaml-and-preview.md#organisation-standards).

## The controls

| ID | Says | Enforced by | Pinned by the schema (cannot be removed or weakened) |
|---|---|---|---|
| SEC-TLS-01 | Encryption in transit; minimum TLS 1.2 | `forbid-pattern` on disabled TLS or certificate checks in source and config files; `tf-tls` on the Terraform plan | that regex, and every `tf-tls` rule |
| SEC-DATA-01 | Data store has no public network access | `tf-settings` on the Terraform plan, or `compose-not-published` | Listed Azure, Google Cloud and AWS data stores are private; a Compose database publishes no port; `tf-encrypted`: encrypted at rest |
| SEC-AUTHN-01 | Callers must authenticate | `require-pattern` for the auth decorator | at least one `require-pattern` |
| SEC-SECRET-01 | No secrets in source | `forbid-pattern` (private keys, AWS access keys, the keys in Azure storage and Service Bus connection strings) and `forbid-file` (`.env`, `*.pem`) | the key regex and the `**/.env` rule |
| SEC-LOG-01 | Audit logging; retention at least 90 days | `require-pattern` for the audit call | `retention-days >= 90`, at least one check |
| SEC-NET-01 | Internet paths cross an inspection point (for example a WAF) | `paths-must-traverse` over the model graph | at least one required hop type |
| SEC-LAYER-01 | A layer must not depend on another | `forbid-pattern` on imports | at least one `forbid-pattern` |
| SEC-EXPOSE-01 | Only parts that actors connect to are reachable from the internet | `tf-exposure` on the Terraform plan | every listed Azure and Google Cloud app type and AWS public switch |
| SEC-PIN-01 | Images are pinned (tag, or digest) | `compose-images-pinned` | the check itself |
| SEC-PORT-01 | No firewall rule opens a database or admin port to the internet | `tf-ports` on the Terraform plan | the check itself |
| SEC-ZONE-01 | Non-production never reaches production | `zone-rule` on the design's environments and zones | the rule itself |
| SEC-ZONE-02 | The internet enters only a DMZ | `zone-rule` | the rule itself |
| SEC-ZONE-03 | A border crossing passes a firewall | `zone-rule` | the rule itself |
| SEC-ZONE-04 | A border crossing is encrypted | `zone-rule` | the rule itself |

Each control has a tested example config in `controls/examples/`. Eight are used in the sample system at
`controls/tests/fixture/repo/architecture/sample.architecture.json`; SEC-EXPOSE-01 and SEC-PORT-01 are used by the
[cloud examples](../examples/azure-web-app/README.md). The four SEC-ZONE controls judge a zoned design and are used in
the [landing zones example](../examples/landing-zones/README.md).

## The check types

| Check | What it asserts |
|---|---|
| `forbid-pattern` | No file matching `paths` contains the regex. With `code-extensions`, also no source file with one of them, anywhere outside hidden, vendored, build and test folders |
| `require-pattern` | At least one file matching `paths` contains the regex; with no file to read, "not verified" |
| `forbid-file` | No file matches these globs |
| `compose-socket-holders` | Only modelled nodes may mount `docker.sock` |
| `compose-images-pinned` | Every image in the Compose file, or in Kubernetes manifests given with `--kubernetes`, has a version tag (not `latest`) or a digest |
| `tf-attribute` | Every resource of a type in the `tofu show -json` plan has an attribute with the expected value |
| `compose-not-published` | The part's Compose service publishes no port beyond loopback |
| `tf-encrypted` | As `tf-settings`, for encryption at rest; with nothing to judge it says "not verified" |
| `tf-tls` | As `tf-encrypted`, for encryption in transit; on a connection, its destination is judged |
| `tf-exposure` | Apps that no actor connects to have public access off, or deny by default |
| `tf-settings` | The same for a list of resource types: each one in the plan is set as listed, and the plan holds at least one |
| `tf-ports` | No rule in the plan lets the whole internet reach a database or admin port |
| `paths-must-traverse` | Every path between two nodes in the model crosses the required hop types or ids |

Add a check type by adding a branch in `tools/enforce.py` and a shape in
`controls/schemas/enforcement.defs.json`. Nothing else changes.

## What was tested

`controls/tests/run.sh` runs 19 tests, all passing:

- the sample validates against all eight requirement schemas, and all 12 enforcement checks pass;
- **twelve repository violations**, each planted in a scratch copy and caught under the right control
  (TLS verification off, database accepting plain text, database public in the plan, database port published, auth decorator removed, `.env` committed, cloud
  key committed, audit calls removed, UI importing the data layer, `:latest` image, a route that
  bypasses the WAF, SSH open to the internet in the plan);
- **five document protections**, each rejected by `calm validate` (retention of 30 days, TLS minimum
  1.0, a mandatory check weakened, a control's enforcement emptied, a typo in a check name).

## Starter templates

`templates/init.sh <project-dir>` adds the scaffold to an existing project. It refuses to
overwrite anything. It creates:

| Path | Purpose |
|---|---|
| `architecture/architecture.json` | A system with a user, API and database; edit the `CHANGE ME` fields |
| `governance/` | Baseline pattern, requirement schemas, URL map, example configs |
| `tools/` | A copy of this repository's `tools/`: the enforcement runner, `add_control.py`, and the drift and path checks |
| `check.sh` | One command: validate, then enforce. Same command locally and in CI |
| `.github/workflows/architecture.yml` | The CI gate (move to `.forgejo/workflows` for Forgejo) |

Tested end to end on a scratch project (again on 2026-12-27, after a fix: the copy of `tools/` had been incomplete): the scaffold passes as generated; adding controls with
`add_control.py` and leaving the code non-compliant fails the gate with the control ID; fixing
the code passes it; planting a cloud key fails it again with file and line.

```
templates/init.sh ~/projects/myapp
cd ~/projects/myapp
python3 tools/add_control.py --arch architecture/architecture.json \
    --element api --control SEC-AUTHN-01 --examples governance/examples
./check.sh
```

## Honest limits

- **Regex checks are tripwires, not proof.** `forbid-pattern` catches the common mistake. It will
  not catch an obfuscated one. For real assurance, bind a control to a proper analyser (Semgrep,
  Conftest) behind the same `enforcement` list. That is the next hardening step.
- **The control URLs are placeholders** (`controls.example.invalid`). In an organisation they should
  point at a governance repository that only the security team can merge to. That ownership is the
  real protection against weakening.
- **`add_control.py` copies a default config.** Paths such as `src/api/**/*.py` assume a layout, so
  edit them for the project.
- **Unit tests for plan checks use hand-written plans** in the `terraform show -json` shape. The checks have
  also been run on real OpenTofu plans for Azure, Google Cloud and AWS (see the examples).
- **Offline `docify` logs loader errors** for control URLs; validation is unaffected.
