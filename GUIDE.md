# Architecture-as-Code with CALM: a working guide

Everything marked **(tested)** was run on 2026-12-11 with `@finos/calm-cli` 1.74.4 against Topiary and a private project called opsdeck here, unless a
date is given. Those projects have changed since, so the same commands may now report differently.
Everything marked **(not tested)** is described from the upstream docs or from general knowledge. Read those parts as
design guidance and check them before you rely on them.

This guide takes the CALM JSON route, and its commands run from `models/`. **For a new design, start with the shorter
YAML and the `tenet` command instead:**

```sh
npm install --prefix tenet                       # Node 24+, Python 3 with PyYAML
node tenet/bin/tenet.mjs render examples/order-system.tenet.yaml
node tenet/bin/tenet.mjs compare examples/terraform/design.tenet.yaml --tfshow examples/terraform/plan.json
```

[`docs/15-yaml-and-preview.md`](docs/15-yaml-and-preview.md) covers it.

---

## 1. The mental model

| CALM concept | What it is | Where it is in the opsdeck example |
|---|---|---|
| **Node** | A thing: service, database, network, actor, system. Needs `unique-id`, `node-type`, `name`, `description`. | `opsdeck.architecture.json` |
| **Relationship** | `connects` (A talks to B), `interacts` (actor uses node), `deployed-in` and `composed-of` (containment, drawn as boundaries). | same file |
| **Interface** | A named endpoint on a node (URL, host and port, image). | upstream examples |
| **Control** | A security or compliance requirement attached to a node, relationship or the whole architecture. | `opsdeck.governed.architecture.json` (guard node) |
| **Requirement schema** | A JSON Schema that says what a control's `config` must contain. This is what makes a control checkable. | `governance/docker-guard.requirement.json` |
| **Pattern** | A JSON Schema for a whole architecture: which nodes, relationships and controls must exist. | `governance/secure.pattern.json` |
| **Flow** | An ordered business flow across relationships. | upstream examples |
| **Decorator** | Extra data attached to elements from the outside (deployment status, threat-model data). | upstream docs |
| **Metadata** | Free-form data on a node. We use it to map a node to its deployed resource (section 6). | `metadata[].runtime` |

The one idea to hold on to: **CALM is JSON plus JSON Schema.** Anything you can say as a schema constraint, you can enforce.
CALM never looks at running systems. Upstream states this directly: "`calm validate` does not check the running system"
(see section 7).

---

## 2. Set-up (tested)

```sh
cd cli && npm install                               # needs Node 26.15.1+; installs @finos/calm-cli 1.78.1
./node_modules/.bin/calm --version                  # 1.78.1
```

For image export of diagrams you need a Chromium-based browser. The Playwright one in `~/.cache/ms-playwright/` works:

```sh
B=~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome
```

The VS Code extension ("CALM Tools", publisher FINOS, id `FINOS.calm-vscode-plugin`) gives live preview, schema validation
as you type, and a model-element tree. It is the easiest way for architects to author. **(not tested)**

---

## 3. Authoring an architecture, step by step (tested)

1. **List the boxes.** One node per deployable thing or external actor. Pick a stable kebab-case `unique-id`. Treat it as a
   public name, because patterns, controls and the drift checker all refer to it.
2. **Pick `node-type`** from `actor`, `service`, `database`, `webclient`, `network`, `system` and so on.
3. **Add relationships.** Use `connects` for traffic, and give each one a `protocol`.
   - `protocol` is a **closed list**: HTTP, HTTPS, FTP, SFTP, JDBC, WebSocket, SocketIO, LDAP, AMQP, TLS, mTLS, TCP.
     `SQLite` and `Syslog` were rejected. Use `TCP` and say the rest in `description`.
4. **Draw boundaries** with `composed-of` (a system contains services) or `deployed-in`. A node can have **one** container, so a
   container that sits on several networks cannot be drawn as several boundaries. opsdeck is drawn flat for that reason.
5. **Validate**:
   ```sh
   calm validate -a opsdeck.architecture.json            # exit 0 = valid, 1 = errors
   calm validate -a opsdeck.architecture.json --strict   # warnings also fail
   calm validate -a x.json -f pretty                    # human output; -f junit for CI test reports
   ```
   It catches missing required fields and relationships that point to a node that does not exist, with the exact path.
6. **Render**:
   ```sh
   calm docify -a opsdeck.architecture.json -o out/opsdeck --clear-output-directory \
        --export-diagrams svg --browser-path "$B"
   ```
   This produces a Docusaurus site (`out/opsdeck/docs/`): an index diagram, one page per node and per relationship, and one SVG
   per diagram. `--export-diagrams png` also works. To keep the Mermaid text only, leave the flag off.
7. **Turn the SVG into a PNG for a README or slide**:
   `"$B" --headless --no-sandbox --screenshot=out.png --window-size=1300,1000 file://$PWD/out/opsdeck/docs/_diagrams/index-1.svg`

### Generating a starting point from a pattern
`calm generate -p pattern.json -o architecture.json` writes a skeleton with `[[ PLACEHOLDER ]]` values that the project team
fills in. This is how an architecture team hands a compliant starting point to a project. **(not tested)**

---

## 4. Colours and appearance (tested)

You control colour through the **`block-architecture` widget** in a template. A template is a `.md` or `.hbs` file:

```handlebars
{{block-architecture this highlight-nodes="guard,egress" theme-colors='{
  "boundary":  {"fill":"#e3f2fd","stroke":"#1976d2"},
  "node":      {"fill":"#fff3e0","stroke":"#f57c00"},
  "iface":     {"fill":"#f3e5f5","stroke":"#7b1fa2"},
  "highlight": {"fill":"#ffcdd2","stroke":"#c62828","strokeWidth":"3px"}}'}}
```

```sh
calm docify -a opsdeck.architecture.json -t templates/themed.md -o out/themed --export-diagrams svg --browser-path "$B"
```

What you can and cannot do:

| You can | How |
|---|---|
| Use a preset | `theme="light" \| "dark" \| "high-contrast-light" \| "high-contrast-dark"` |
| Recolour the four roles | `theme-colors` with `boundary`, `node`, `iface`, `highlight`, each with `fill` and `stroke`. Optional: `strokeDasharray`, `strokeWidth`, `fontSize`. If you give a full set it replaces the preset. If you give only some with a `theme`, they merge into it. |
| Mark specific nodes | `highlight-nodes="id1,id2"`. This is the lever for trust boundaries: highlight every node that holds a secret or touches the internet. |
| Cut a view down | `focus-nodes`, `focus-flows`, `focus-controls`, `focus-relationships`, `focus-interfaces` |
| Show interfaces | `render-interfaces=true` |

**Not supported:** colouring by `node-type` (databases blue, actors green) or by control status. There are only the four roles. If
you need type-based colours, you have three options:

1. Use `highlight-nodes` with a different view per concern (a "secrets" view, an "internet-facing" view). This is the supported route.
2. Write your own Handlebars template that emits Mermaid `classDef`/`class` lines directly. Output is plain Mermaid, so anything
   Mermaid can do works. **(not tested)**
3. Use the VS Code extension or CALM Hub's visualiser. They have their own styling and C4 lens. **(not tested)**

The default `docify` template calls `{{block-architecture _architecture}}` with the light theme (read in the source, and visible in the output). To change
it site-wide, copy the templates with `--scaffold`, edit the widget call, and render with `-d <dir>`. **(not tested)**

---

## 5. How an architect prescribes security requirements

The mechanism has three layers. Each is a file that the architecture team owns and project teams consume. All three are tested.

### 5.1 Write the control as a requirement schema
`governance/docker-guard.requirement.json` turns a policy sentence into machine-checkable parameters:

```json
{
  "$id": "https://controls.example.invalid/security/docker-guard.requirement.json",
  "allOf": [{ "$ref": "https://calm.finos.org/release/1.2/meta/control-requirement.json" }],
  "properties": {
    "control-id": { "const": "SEC-DOCKER-01" },
    "inspects-request-body": { "const": true },
    "max-request-body-bytes": { "type": "integer", "maximum": 1048576 }
  },
  "required": ["control-id", "name", "description", "inspects-request-body", "max-request-body-bytes"]
}
```

Rules of thumb: `const` for identity and for anything that must be a fixed value, `enum`/`minimum`/`maximum`/`pattern` for
ranges, `required` for what every system must state. Never edit a published control in place. Give a changed control a new URL
so that old architectures keep their meaning. (Upstream's "Converting Your Controls to CALM" tutorial maps a catalogue to this format.)

### 5.2 Write a pattern that requires the control
`governance/secure.pattern.json` says "any architecture of this kind must have a `worker`, a `guard` and a `docker-engine`; the worker
connects to the guard and the guard to the engine; and the guard must cite SEC-DOCKER-01".

### 5.3 The project team states how it meets the control
In their architecture, the guard node carries the control with its `config`:

```json
"controls": { "body-inspection": { "description": "...", "requirements": [{
   "requirement-url": "https://controls.example.invalid/security/docker-guard.requirement.json",
   "config": { "control-id": "SEC-DOCKER-01", "name": "Mediated container-engine access", "description": "...",
               "inspects-request-body": true, "max-request-body-bytes": 1048576 } }]}}
```

### 5.4 Check it
```sh
calm validate -p governance/secure.pattern.json -a opsdeck.governed.architecture.json -u governance/url-map.json
```

Results from the run:

| Architecture | Result |
|---|---|
| `opsdeck.governed.architecture.json` | exit 0 |
| `opsdeck.bad-control.json` (config says `inspects-request-body: false`) | exit 1, `must be equal to constant` at `/nodes/guard/controls/body-inspection/requirements/0/config/inspects-request-body` |
| `opsdeck.no-guard.json` (guard node removed) | exit 1, 9 errors including `must be equal to constant (expected "guard")` |

Gotchas found:
- **The URL map (`-u`) resolves paths relative to the map file**, not the working directory. My first run failed on `governance/governance/...`.
- **Patterns with `prefixItems` are positional.** Node 0 must be the `worker`, node 1 the `guard`, and so on. Order matters, which makes
  patterns brittle. Prefer fewer fixed positions and rely on `unique-id` constants, and keep optional extras in `items`.
- **A pattern says what must be present, not what must be absent.** I could not express "the worker must have no direct route to
  the Docker engine" as a pattern rule. That check belongs in the drift script or a custom rule (section 6).
- Controls on a node are checked at that node. A pattern can demand that a control is cited, and the requirement schema then
  checks its parameters.

### 5.5 Governance model for an organisation
| Role | Owns | Files |
|---|---|---|
| Security architecture | Control catalogue, requirement schemas, security patterns | `governance/` repo (or CALM Hub, section 8) |
| Solution architect | The architecture model per project | `architecture/*.json` in the project repo |
| Project team | Keeping model and code in step, fixing validation failures | the project repo, CI |
| Risk and audit | Reading the output (`junit`, docify site), picking up exceptions | CI artefacts |

Exceptions: do not weaken the schema. With the `tenet` command, record a waiver with a reason, an approver and an expiry
date ([page 15](docs/15-yaml-and-preview.md#waivers)).

---

## 6. Detecting drift against the code and deployment

Two different checks are needed, and CALM only does the first:

| Check | Question | Tool |
|---|---|---|
| **Conformance** | Does the *documented* architecture satisfy our patterns and controls? | `calm validate -p ... -a ...` (tested) |
| **Drift** | Does the *deployed* system still match the documented architecture? | **Not provided by CALM.** `tenet compare` does it for Compose files and Terraform plans, with `tools/drift.py` (tested). |

### 6.1 Link model to reality
Add a `runtime` entry to each node's `metadata`. It names the real resource and the properties that matter:

```json
"metadata": [{ "runtime": { "compose-service": "opsdeck-guard", "mounts-docker-socket": true, "reaches-external-network": false } }]
```

### 6.2 Run the checker (tested against the project's real `compose.yaml`)
```sh
python3 drift/drift.py --arch opsdeck.governed.architecture.json --compose <path to the project>/compose.yaml
```
Clean file: `No drift: deployment matches the architecture`, exit 0. The first run actually found a gap in my own model (the worker
talks to ntfy and I had not drawn it), so the checker works in both directions.

I then injected four faults into a copy of the compose file. All four were caught, exit 1:

```
DRIFT       node 'dashboard': mounts-docker-socket is True in deployment, model says False
MISSING     node 'egress' maps to 'opsdeck-egress', not deployed
UNMODELLED  debug-shell is deployed but not in the architecture
UNDOCUMENTED PATH  'guard' and 'dashboard' share a network but the model has no relationship
```

What the checker does with Compose: missing and unmodelled services, property mismatches, a modelled connection with no shared network, and
two services on a shared *internal* network with no modelled relationship (an undocumented path). Shared external networks are
ignored, otherwise everything touching `internet` would be flagged.

With a Terraform plan it also reports access the plan allows that the design does not have. The full list is in
[page 15](docs/15-yaml-and-preview.md#compare-with-a-deployment).

### 6.3 What this does not catch
Code-level behaviour (the dashboard calling a write API directly), application-layer authorisation, and anything outside the
properties you list. It compares structure, not intent. For code you would add a second adapter (for example, imports or route
tables), and opsdeck's own tests (guard allowed and refused cases) remain the real enforcement of its invariants.

### 6.4 Pipeline (GitHub Actions) **(workflow not run; `validate` with a pattern, `drift.py` and `docify` were run locally, but `--strict`, `-f junit -o` and the artifact upload were not)**

```yaml
name: architecture
on: [pull_request]
jobs:
  calm:
    runs-on: ${{ fromJSON(vars.RUNNER || '"ubuntu-latest"') }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce  # v7.2.0
        with: { node-version: 26, check-latest: true }
      - run: npm install -g @finos/calm-cli@1.78.1          # pin the version: the CLI moves weekly
      - name: Structure and controls
        run: calm validate -p governance/secure.pattern.json -a architecture/opsdeck.json -u governance/url-map.json --strict -f junit -o calm-report.xml
      - name: Drift against deployment definition
        run: python3 drift/drift.py --arch architecture/opsdeck.json --compose compose.yaml
      - name: Render diagrams
        if: always()
        run: calm docify -a architecture/opsdeck.json -o site --export-diagrams svg
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9  # v7.0.2
        if: always()
        with: { name: architecture, path: "calm-report.xml\nsite/" }
```

Make it a **required check** on `main` so a PR that changes `compose.yaml` without updating the model fails. Use `calm diff -a old.json -b new.json -f summary`
to post "what changed in the architecture" as a PR comment for reviewers. **(`diff` help text read, not run)**

---

## 7. Can it scan production, Azure or Terraform?

**CALM cannot.** Upstream says so in its own control docs: `calm validate` checks what the architecture *documents*, "not the running
system. Collect runtime evidence with your usual tools, and use the `control-id` to link that evidence to the control."

This repository fills part of the gap (2026-12-27):

| Source | What reads it | State |
|---|---|---|
| Terraform plan or state (Azure, Google Cloud, AWS) | `tenet check`, `tenet compare`, `tenet draft` | Tried on real OpenTofu plans of small examples; none applied |
| Compose file | `tenet check`, `tenet compare` | Tried on real projects |
| Repository code | the `tenet-scan` skill, advisory only | Repeated runs agree on small projects, not on a large one (2026-12-29, [details](docs/15-yaml-and-preview.md)) |
| Running cloud, Kubernetes, network devices | nothing | Use policy tools (Azure Policy, Defender for Cloud, Checkov, OPA) and link their results by `control-id` |

So you get **design-time governance** and **checks of what you are about to deploy**. Nothing here closes the loop on
production.

## 8. Scaling it up (organisation level)

- **CALM Hub** stores architectures, patterns, standards, controls, flows and ADRs with versions, namespaces and entitlements, so
  security architects publish `SEC-DOCKER-01` once and every team cites it by URL. Self-hostable (MongoDB or standalone NitriteDB).
  The Hub is pre-1.0 (0.10.x). It ships with the FINOS SDLC and AI-governance control sets. **(not tested)**
- **Pin everything**: CLI version, schema release (`calm.finos.org/release/1.2/...`) and requirement URLs. Releases are frequent.
- **Start small**: one pattern, three controls, one pilot team, CI validate as advisory for a month, then required.
- **Keep models short**: generate large parts from source of truth (compose, Terraform, OpenAPI). A hand-written 300-line JSON model
  will go stale.

## 9. Suggested next steps for a project

1. Draft a design from its Terraform (`tenet draft`), or write one in YAML, and correct it with the people who know the system.
2. Add the controls reviewers check by hand today, and map each deployed part with `runtime`.
3. Run `tenet check` and `tenet compare` in CI without blocking, fix what they find, then make the job required.

## 10. Ready-made controls, templates and the network model

- **Starter and control library:** `docs/14-control-library-and-templates.md` (`templates/init.sh`, `controls/`, `tools/`). Ten controls with enforcement, 19 passing tests.
- **Large, non-code designs (network, cloud, data centre):** `docs/12-network-and-infrastructure.md`.
- **Pipeline enforcement in detail:** `docs/08-in-the-pipeline.md`.
