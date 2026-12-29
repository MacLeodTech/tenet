# Architecture-as-Code guide

A practical guide, worked examples and a small enforcement toolkit for
[FINOS CALM](https://github.com/finos/architecture-as-code) (Common Architecture Language Model):
describe a system's architecture in short YAML or CALM JSON, attach security controls to it, then check the code,
infrastructure and design against those controls in CI.

This is an independent guide. It is not part of, or endorsed by, FINOS.

## Start here

| If you want to... | Read |
|---|---|
| Draft a design from existing Terraform | [`docs/15-yaml-and-preview.md`](docs/15-yaml-and-preview.md#draft-a-design-from-terraform) |
| Write a design in YAML and check a deployment against it | [`docs/15-yaml-and-preview.md`](docs/15-yaml-and-preview.md) |
| Try it on a cloud stack | [Azure](examples/azure-web-app/README.md), [Google Cloud](examples/gcp-web-app/README.md), [AWS](examples/aws-web-app/README.md) |
| See it on a large system | [An insurance claims platform](examples/azure-claims-platform/README.md): 23 parts, planted mistakes, and what is missed |
| Understand the idea, at any technical level | [`docs/README.md`](docs/README.md) (16 pages, with reading paths by role) |
| Follow hands-on steps | [`GUIDE.md`](GUIDE.md) |
| Add security controls and enforce them | [`docs/14-control-library-and-templates.md`](docs/14-control-library-and-templates.md) |
| Keep your standards in their own repository | [`docs/16-standards-repository.md`](docs/16-standards-repository.md) |
| Model a large network or cloud design | [`docs/12-network-and-infrastructure.md`](docs/12-network-and-infrastructure.md) |

## What is in the repo

| Path | Contents |
|---|---|
| `docs/` | The explanatory documentation, glossary and images |
| `controls/` | Ten reusable security controls (schema, example, enforcement) and a 19-test suite |
| `templates/` | `init.sh` scaffolds a project with a model, governance files, `check.sh` and a CI workflow |
| `tools/` | `enforce.py` (control checks), `drift.py` (differences from Compose or a Terraform plan), `draft.py` (first design from a plan), `paths.py` (network path policy) |
| `examples/` | Designs, including the same application in Terraform on three clouds |
| `standards/` | An example of an organisation's required controls |
| `models/` | Worked examples: three application models, a governed variant, and a network model |
| `cli/` | Pinned install of the CALM CLI |
| `tenet/` | The `tenet` command: YAML to CALM, checks and an SVG diagram ([how to use it](docs/15-yaml-and-preview.md)) |
| `skills/tenet-scan/` | A Claude Code skill that compares a repository's code with its design |

## Quick start

To check a project of your own against a design written in YAML, you need Node 26.15.1+, Python 3 and PyYAML:

```
git clone https://github.com/MacLeodTech/tenet && cd tenet/tenet
npm install && npm link          # gives you a `tenet` command; npm may warn about an esbuild script tenet does not need
cd /path/to/your/project
tenet check architecture/design.tenet.yaml --compose compose.yaml
```

`tenet doctor` says whether your machine has what `tenet` needs.

### On Windows

Install [Git](https://git-scm.com/download/win), Node 26.15.1 or later and Python 3, then in PowerShell 7:

```powershell
git clone https://github.com/MacLeodTech/tenet; cd tenet\tenet
npm install; npm link
python -m pip install pyyaml
tenet doctor
```

- `tenet` tries `python`, `py` and `python3`. To use another, set `PY` to its full path.
- The starter project's `check.sh` and the control tests need Git Bash.
- For the editor, build the VS Code extension as [page 15](docs/15-yaml-and-preview.md) shows. To use it in a folder
  outside this repository, add to your user settings, with your own path:
  `"tenet.command": ["node", "C:/path/to/tenet/tenet/bin/tenet.mjs", "lsp"]`

[Page 15](docs/15-yaml-and-preview.md) shows how to write the design, and
[`templates/starter/ci/tenet.yml`](templates/starter/ci/tenet.yml) runs the same in CI.

The other route writes CALM JSON by hand, with a scaffold. From the root of this repository:

```
cd cli && npm install            # needs Node 26.15.1+; installs @finos/calm-cli 1.78.1
cd .. && bash controls/tests/run.sh      # expect: 19 passed, 0 failed
templates/init.sh /path/to/your/project
```

Python 3 with PyYAML is needed for the tools (`pip install pyyaml`).

## Status and limits

Tested against CALM CLI 1.78.1 (schema release 1.2). The repository checks are regular-expression tripwires,
and a clean result is not proof of compliance. The Terraform checks have been run on real OpenTofu plans for
Azure, Google Cloud and AWS; none of the examples has been deployed. See
[`docs/10-limits-and-gotchas.md`](docs/10-limits-and-gotchas.md).

The example models in `models/` are illustrations only. `opsdeck` is a made-up name for a private project.
The control URLs (`controls.example.invalid`) are placeholders for a governance repository you own.

## Licence

Apache-2.0, see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). CALM and its CLI are by FINOS (also Apache-2.0) and are installed from npm, not redistributed here.
