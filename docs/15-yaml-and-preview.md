# 15. Write it in YAML: the `tenet` command

**Audience:** architects who want to write a design and see it, without hand-editing CALM JSON.

`tenet` reads a short YAML file, turns it into CALM JSON, checks it and draws it as an SVG.

## Install

Needs Node 24 or later, Python 3 and PyYAML.

```
cd tenet && npm install
```

Commands below are run from the repository root. To use `tenet` on another project, run `npm link` in `tenet/` once and
call `tenet` from that project, or call `node <this repository>/tenet/bin/tenet.mjs`. `check` and `compare` read the folder
you are in unless `--repo` names another.

In your project, commit the design (and `tenet.lock`, if it names standards from Git). The `.svg` and `.architecture.json`
files are generated from it; commit the picture if you want it in reviews. The secrets check does not search for keys in files under
`architecture/` or `governance/` (a `.env` or `.pem` file there is still reported), so a design is at home in
`architecture/`. A connection needs no `protocol`: leave
it out where none of CALM's fits, such as for a file the service writes (`- api -> store`).

## Commands

| Command | What it does |
|---|---|
| `node tenet/bin/tenet.mjs render <file.yaml>` | Checks the design and writes `<name>.svg` and `<name>.architecture.json` beside it |
| `node tenet/bin/tenet.mjs watch <file.yaml>` | The same on every save, until Ctrl+C |
| `node tenet/bin/tenet.mjs render <file.yaml> --views` | Also [an overview and a picture of each group](#views-of-a-large-design); works with `watch` too |
| `node tenet/bin/tenet.mjs check <file.yaml>` | The same, plus checks against a repository, Compose file and Terraform plan |
| `node tenet/bin/tenet.mjs compare <file.yaml>` | How a deployment differs from the design, drawn in `<name>.compare.svg` |
| `node tenet/bin/tenet.mjs diff <approved.yaml> <as-built.yaml>` | What changed and who must see it, in `<as-built>.changes.md`; with one file, against the approval it names |
| `node tenet/bin/tenet.mjs pipeline [<file.yaml>]` | [Checks the CI/CD pipelines](#check-the-pipelines) of a repository and draws them |
| `node tenet/bin/tenet.mjs draft --tfshow <plan.json>` | [Drafts a design](#draft-a-design-from-terraform) from a Terraform plan, in `draft.tenet.yaml` or `--out` |
| `node tenet/bin/tenet.mjs scan-context`, `scan-verify` | Used by the [repository scan](#scan-a-repository) |

Options: `--format text|json|markdown`, `--library <dir>` (your own controls), `--update-standards`
(see below), and for `check` and `compare`:
`--repo <dir>`, `--compose <file>`, `--tfshow <file>`, `--kubernetes <path>`.

Exit code: 0 clean, 1 a check failed or the file is wrong, 2 bad usage or a check could not run.

With `--strict`, `check`, `compare` and `pipeline` also exit 1 when a control's check, or a [pipeline rule](#check-the-pipelines), is reported as not verified. Without it
that is a warning, so renaming a folder a check reads would pass CI. Only control checks count: the other lines of a
comparison that say "not verified" or "not compared" do not fail, nor does `compare --compose` for having no plan. A [waiver](#waivers) covers a not-verified finding
too; write `only: not-verified` in it, or it also turns that control's violations into warnings. `enforce.py`, which
the starter's `check.sh` runs, has `--strict` but no waivers. The starter turns it on when `STRICT` is `1`.

A code check whose `paths` match no file is reported as **not verified** (a warning), not as a pass.

A check of the whole repository (a path starting `**/`, as the secrets check's) leaves out folders Git ignores as a
whole by a rule, such as `target/` or `node_modules/`, and names them. Tracked files in them, and ignored single files such as
`.env`, are still read.
It can still be satisfied by paths that match the wrong files, so review any `enforcement` override.

## The YAML

`examples/order-system.tenet.yaml`:

```yaml
title: Order system
nodes:
  shop: {type: system, name: Order system, contains: [web, api, db], controls: [SEC-SECRET-01]}
  customer: {type: actor, name: Customer}
  web: {type: webclient, name: Web app}
  api: {type: service, name: Orders API, controls: [SEC-AUTHN-01, {SEC-LOG-01: {retention-days: 365}}]}
  db: {type: database, name: Orders database, controls: [SEC-DATA-01]}
connects:
  - customer -> web: HTTPS
  - web -> api: {protocol: HTTPS, controls: [SEC-TLS-01]}
  - api -> db: JDBC
```

- The key under `nodes` is the CALM `unique-id`. `name` and `description` default from it.
- `contains` draws a part inside another (CALM `composed-of`).
- A connection is `a -> b`, with a protocol, or a map with `protocol` and `controls`.
- Each list entry has one name, with its settings indented under it. Anything else is an error.
- A control name uses the library's tested settings. `{ID: {setting: value}}` replaces a setting
  for that part only. A list such as `enforcement` is replaced whole, not merged.
- A setting weaker than the requirement allows fails validation.
- `pattern: <file>` also validates the design against a CALM pattern.
- Any other CALM field (`flows`, `metadata`, `relationships`, extra node keys) is passed through.

Check the defaults of each control in `controls/examples/` before relying on them. They assume a layout
(`src/api/**/*.py`), a cloud (`azurerm` for SEC-DATA-01) or particular ids (SEC-NET-01 runs from `user`
to `db`). Override them where your project differs.

For `SEC-AUTHN-01` and `SEC-LOG-01`, a part can say where its code is and what shows it is protected, in any
language:

```yaml
api: {type: service, controls: [{SEC-AUTHN-01: {code: crates/api, marker: require_auth}}]}
```

Without `handlers` the marker only has to be somewhere in the folder. To require it in every file that handles
requests, name them, as patterns from the code folder (or from the top of the repository without `code`):

```yaml
api: {type: service, controls: [{SEC-AUTHN-01: {code: crates/api/src, handlers: "routes/**/*.rs", marker: require_auth}}]}
```

Each file without it is reported by name. Only source files count. "Not verified" says where the search was not
complete: a pattern that matches nothing, a folder that cannot be read or is a link, and a matched file without
the marker in a test, build or hidden place, or named `test_*.py` (a route folder called `build` or `test` is one of
these, so rename it or check it yourself). Files that can only be tests (`x_test`, `x.test`, `x.spec`, `tests/`, `__tests__/`,
`testdata`) are only named in a note. Installed packages are not looked at.

Even then a file passes if the marker is anywhere in it. To require it of each route, name the text that starts one,
as `routes` (a text or a list):

```yaml
api: {type: service, controls: [{SEC-AUTHN-01: {code: services/api, handlers: "routes/*.js", marker: "requireAuth(", routes: ["app.get(", "app.post("]}}]}
```

A route runs to the next one, and the lines of decorators alone directly above it are part of it, so decorators on either side count.
The error names the file and line. With `code`, every source file in that folder that holds a route is judged, whether
or not `handlers` names it; a file `handlers` names that holds no route must still hold the marker. Without `handlers`,
only files with routes are judged. A code folder where no route is found is "not verified".

This reads text, not code. A helper between two routes that holds the marker hides a gap; middleware for a whole app
(`app.use(requireAuth())`) does not count; a route written another way than the list says is not seen; a commented-out
route is judged; and a decorator spread over several lines above the route is not joined to it.

`code` is a folder, or a list of folders that each need the marker; `marker` is plain text. Whichever you leave out
stays as the control has it (`src/api/**/*.py`, `@require_auth`). Test files, test and build folders and documents
do not count, and cannot be named. These settings apply to these two controls only. Without `handlers` the check asks only that the text is somewhere in the folder, so it does not show that
every handler has it. Either way a comment counts. A note in the report says what was looked for, so a reviewer can judge it: an
organisation's required control can be pointed at any folder and text.

Your own control is a requirement schema, an example config and a `url-map.json` entry, laid out as
`controls/` is, passed with `--library`.

## Reusable blocks

A block is a file holding parts and connections that several designs, or one design twice, need
([example](../examples/reusable-blocks/)):

```yaml
# blocks/private-postgres.yaml
title: Private PostgreSQL
expose: server          # where a connection to the block lands
nodes:
  server: {type: database, controls: [SEC-TLS-01]}
  endpoint: {type: network}
connects:
  - endpoint -> server: TLS
```

```yaml
# the design
blocks: {source: ./blocks}          # or {source: <Git address>, version: v1}
nodes:
  orders-db:
    use: private-postgres
    parts:                          # for this use only
      server: {runtime: {terraform-address: module.orders.server}}
  billing-db: {use: private-postgres}
  api: {type: service}
connects:
  - api -> orders-db: TLS           # lands on orders-db.server
  - api -> billing-db.endpoint: TLS
```

Each use becomes a container named by the node (`type: system`, the block's title) holding the parts as
`orders-db.server` and `orders-db.endpoint`. A path rule in a block (`from`, `to`, `must-pass-id`) speaks of that use's
parts. Checks, standards, waivers (`element: orders-db.server`), `compare`, the
CALM JSON and the drawing see ordinary parts. A use may set `name`, `description`, `controls` (on the container) and,
under `parts`, a part's `name`, `description`, `controls` and the `runtime` keys that say where it is deployed
(`compose-service`, `terraform-address`, `kubernetes-workload`). It can add to a block and cannot change what the
block says: controls are added to the block's, a setting the block gives is refused, and so is anything that would
relax a check, such as `runtime.external`. In a block, write `runtime` on the part, not under `metadata`.

A folder is read as it is (write it with `./` or `../`, from the design; a link may not lead out of it). A block from Git needs `version`, a tag, and is pinned in `tenet.lock`
like standards. A finding on a part from a block points at the line that uses it and names the block.

`tenet watch` and the editor run again when the design changes, not when a block file does.

Not supported: a block inside a block, values filled into a block's text, more than one source, and completion of the
ids inside a block.

## Environments and zones

A design can say where each part is: which environment (staging, production) and which zone (DMZ, application, data),
and which firewall guards each border. `tenet` then draws the design as a grid, checks the border rules and lists
every crossing for review. Nothing is placed by hand ([example](../examples/landing-zones/)).

```yaml
environments:                       # the columns, in this order
  staging: {name: Staging}
  prod: {name: Production, production: true}
zones:                              # the rows, outermost first
  dmz: {cloud: azure}
  app: {cloud: azure}
  fraud: {cloud: aws}
nodes:
  customer: {type: actor, zone: internet}
  waf: {type: network, zone: dmz, environment: prod}
  api: {type: service, zone: app, environment: prod}
  edge: {type: network, name: Edge firewall, guards: [internet, dmz]}
connects:
  - customer -> waf: HTTPS
  - waf -> api: HTTPS
```

- A design with `zones` has `environments` too. A design with neither is checked and drawn as before.
- Every part has a `zone`. `internet` and `external` are built in, stand outside every environment and need no
  `environment`; every other part needs one. A container has neither: its parts say where they are.
- An environment may be `production: true`, or `shared: true` for a hub that serves the others.
- A zone called `dmz`, or with `dmz: true`, is where the internet may come in. `cloud` names the cloud it is in.
- `guards` makes a part a firewall on the border between two zones, two clouds or two environments. It has no zone and
  takes no connections: a connection goes from part to part, and the borders it crosses follow from where they are.
  With `environment`, it guards that environment only.
- A block is used in an environment with `{use: shop, environment: prod}`; its parts name their own zones.

### The border rules

Four controls, required like any other, under `controls:` for the whole design or by a standard
([page 16](16-standards-repository.md)). Nothing is judged unless one asks for it.

| Control | A connection breaks it when |
|---|---|
| SEC-ZONE-01 | it goes from a non-production environment, other than a shared one, to a production one |
| SEC-ZONE-02 | it comes from the internet to a part outside a DMZ |
| SEC-ZONE-03 | it crosses a border and no firewall guards it. Between two environments, only a firewall on that pair counts |
| SEC-ZONE-04 | it crosses a border in clear text (HTTP, FTP, AMQP and the like). A protocol that does not say, such as JDBC, or none, is not verified |

### What it writes

Beside the design, `render`, `check` and `watch` write:

- `<name>.zones.svg`, the grid: environments across, zones down, firewalls as bars. A dot marks where a connection
  passes a firewall, and a line hops over one it only crosses. Opened in a browser, a line under the pointer
  thickens and says where it goes. Red with `✖` breaks a rule; amber, dashed, with `?` is for a person to validate.
  With two or more blocks, it is a summary with one box for each block in each place, and each block also gets
  `<name>.zones-<block>.svg`, showing its parts, what they connect to, and the path on through parts that belong to no block, such as a shared
  gateway.
- `<name>.crossings.md`: each connection that crosses a border with its protocol, firewall and result, then what each
  firewall is designed to let through, then everything left to validate, by control. Give this to the security team.

In `<name>.svg` a firewall stands alone, because nothing connects to it.

`compare --environment prod` compares only that environment's parts with a deployment, for when each environment has
its own Terraform plan. The design is still checked whole.

### What this does not prove

A crossing is "met" only when all four rules are asked of it; with fewer, it is "to validate" and says which are
missing. Each connection is judged by itself, not a chain: staging to a shared hub and on to production passes
SEC-ZONE-01, so review what goes through a hub.

The rules judge the design. No firewall's own rules are read, so the crossing list marks every real firewall "to
validate", also where the design rules are met. Route tables, network peering and service mesh policy are not read.

## The context view

The one page a review board reads first: who uses the solution, what it talks to, and what is new or going away.
A design asks for it with `context` ([example](../examples/context-view/)), and `render`, `check` and `watch` then
write `<name>.context.svg`.

```yaml
context:                          # asks for the picture; {} is enough
  banner: Proposed, not approved
nodes:
  support:    {type: actor, name: Support staff}
  orders:     {type: system, name: Order system, notes: [Web shop, Order service]}
  warehouse:  {type: system, name: Old warehouse, status: retiring, runtime: {external: true}}
  monitoring: {type: system, name: Monitoring, area: supporting}
connects:
  - orders -> warehouse: {protocol: HTTPS, says: Sends pick lists}
```

| Key | On | Values |
|---|---|---|
| `status` | part, connection | `new`, `retained`, `retiring`, `planned`, `transitional`, `out-of-scope` |
| `area` | part | `people`, `inbound`, `solution`, `outbound`, `supporting` |
| `notes` | part | Short lines inside the box |
| `says` | connection | What the key under the picture says of it |

**Boxes.** There is one for each part no other holds. Copies of one block that each name a different environment are
one box; parts you write by hand are never merged. Firewalls are not drawn.

**Places.** People are on top. The solution is in the middle. An outside system (`runtime.external`, or zone
`internet` or `external`) is on the left when it calls the solution, else on the right. `supporting` goes along the
bottom, and only when you write it. `area` overrides the others. An outside system's first call into the solution
moves it from right to left.

**Status.** Each has its own outline and its word, so it reads without colour; red only ever means a failed check. A
box says what is inside it, such as "inside: 1 new, 1 retiring". A line with no status of its own takes `retiring`,
`planned`, `transitional` or `new` from either end.

**Lines.** The connections between two boxes are one numbered line, numbered in the order written, and the key gives
each one's `says` or protocol.

Boxes that would share a name are told apart by their ids. A key that looks like one of these four but is not, such as
`Status`, is warned about, so that a slip does not leave something off the page.

The page outlines a box with a failed check, counts the errors and the items still to validate, and names the zone
picture. In `tenet diff`, a changed `status` needs the board; `says`, `notes`, `area` and `context` are only noted.

## Journeys

For each thing someone does with the solution: what happens in what order, between which parts, and what on the way
is met, broken or still to validate. A design writes them under `flows`
([example](../examples/context-view/)), and `render`, `check` and `watch` then draw them.

```yaml
flow-style: context               # or steps, zones; or a list, such as [context, steps]
flows:
  order:
    name: A shopper buys a book
    steps:
      - shopper -> web: Chooses a book
      - web -> api: {says: Sends the basket, protocol: HTTPS}
      - api -> web: Confirms the order
```

A step is written by the names of parts. It uses a connection the design already has between those two, and against
that connection it is the reply; with no connection it is an error. Two connections between the same parts need
`protocol`. A use of a block stands for its exposed part. `description` and `controls` are allowed, as CALM has them.
A design that writes `flows` as CALM's own list is drawn only when it also has `flow-style`.

| Style | The picture, `<name>.…` |
|---|---|
| `context` (the default) | `.flow.<id>.svg`: the parts where the context view puts them, each step's number on its line, and a key |
| `steps` | `.flow-steps.<id>.svg`: parts across the top by zone, a thick line where a firewall stands, and one arrow per step, read downwards |
| `zones` | `.flow-zones.<id>.svg`: the zone grid with only this journey's parts, numbered. It needs `environments` and `zones` |

Each step has one result. **✖ failed:** a rule or control on that connection fails. **? to validate:** something on
it could not be checked. **✔ met:** a rule or control applies, was checked and passed. **No mark:** nothing checks
it; silence is never shown as met.

`<name>.flows.md` lists every journey as a table, with why a step is not met, and then the **connections no journey
explains**. A connection inside one environment counts as explained when a journey has the same one, from the same
block, in another.

In `tenet diff`, a journey added or removed, or a step changed, its words included, needs the board. A journey's
`name` and `description`, and `flow-style`, are only noted.

## Compare with the approved design

When a review board approves a design, later changes can be named and sent back to it.

```yaml
approved:
  source: git@example.invalid:board/approved.git   # the board's repository
  version: order-system-2027-01                     # the tag it made for this approval
  design: order-system/design.tenet.yaml
```

```sh
tenet diff design.tenet.yaml                        # against the approval the design names
tenet diff approved.tenet.yaml design.tenet.yaml    # against a file
```

**To approve**, the board copies the design into its repository, with any `blocks` and standards folders it uses and
its `tenet.lock` when it takes either from Git, commits and tags. The tag is pinned in the project's `tenet.lock` as
standards are, so a tag that is later moved is an error. `tenet` writes nothing into the approved design.
A folder also works as a `source`, for trying it out; the result and the job's output say it is not pinned.
`--library` cannot be used with a named approval: the project's own controls would change what was approved.

Every difference goes in one of three groups:

| Group | What is in it |
|---|---|
| **Security controls removed or weakened** | A firewall removed or moved, and each connection that no longer passes one; a control removed or its settings changed; a waiver or accepted finding added, extended or widened; an environment no longer production or newly shared; a zone newly a DMZ or in another cloud; standards or a pattern changed or removed; `runtime.external` or `allowed-sources`; a deployment setting removed, or an address emptied or given fewer resources; a connection given a weaker protocol (mTLS is stronger than HTTPS, TLS and SFTP, which are stronger than any other or none) |
| **Other changes that need the board** | Parts, connections, environments, zones and firewalls added or removed; a type, zone or environment changed, or a protocol changed for one no weaker; a deployment address added, or given more resources; **and anything not in the other two groups** |
| **Noted only** | Names, descriptions, titles, icons, decision records; a control, set or `production` mark added; a waiver removed or shortened; a deployment address renamed; a connection or relationship id changed |

What `tenet` reads is compared, after blocks and standards, not the text: a change inside a block is found, and
reordering a file is not a change. A part whose id changes reads as one removed and one added.

A renamed deployment address and a changed id pass, but either can point something elsewhere, so they are printed as
warnings and listed under **Noted, but worth a look**. The job's output ends with what it compared and a count of each
group.

| Exit | Means |
|---|---|
| 0 | No change needs the board |
| 1 | Something needs the board |
| 2 | The two could not be compared. Never a pass |

It writes `<design>.changes.md`, to take to the board, and a picture: for a zoned design
`<design>.changes.zones.svg`, the grid with added, removed, moved and changed things marked (and one for each app that
changed, when there are several); otherwise `<design>.diff.svg`.

**What it does not stop.** A team can point `approved` at another tag or repository, or take the job out of its
pipeline. Both show in a pull request, so require review of the design and pipeline files. Renaming a deployment
address is only noted, so a reviewer should look at one that points somewhere unexpected. The comparison is of
designs: whether the running firewalls match is not checked.

## The firewall rules to request

`tenet rules design.tenet.yaml` lists the rules a zoned design needs: one for each firewall each connection passes,
tied to no vendor. Addresses and ports are written beside the design, in `design.addresses.yaml` for
`design.tenet.yaml`:

```yaml
parts:
  shop-prod.web: {address: 10.30.2.4, ports: {HTTPS: 443}}   # ports are what the part listens on, by protocol
  shop-prod.api: {address: [10.30.2.5, 10.30.2.6], sends-from: 10.30.8.0/24}
  payments: {address: api.payments.example.invalid, ports: {HTTPS: 443}}
```

`address` is where a part is reached. Where it sends from a different place, such as an app that sends from its subnet
and is reached at a private endpoint, write that as `sends-from`; without it `address` serves both.

An address is an IP address, a CIDR range or a host name. A port is a number or a range, with `/udp` for UDP. `any`,
`0.0.0.0/0`, wildcard host names, a range with bits set past its prefix and a part the design does not have are
errors, as is an IPv6 range that reaches IPv4. A part in the `internet` zone reads "any (internet)" as a source unless an address is written. A value that
is not written reads "address needed" or "port needed"; it is never guessed.

The rules come from the **approved** design and the address file in the board's folder:

| Status | Means |
|---|---|
| approved | The same now |
| changed | The address or port differs now. The approved value is the one to request |
| to close | Approved, and no longer designed |
| not approved | Designed now and not approved. Listed apart, and not requested |

It writes `design.firewall.md`, a table for each firewall, and `design.firewall.csv`, which holds only the rules that
can be requested: approved, with nothing needed, and within the limits. A design that names no approval gets a draft
list and no CSV. No firewall is read, so nothing in the list is known to be in place.

**Width limits.** A rule wider than these is marked, kept out of the CSV and fails the job:

| Limit | Default | Key |
|---|---|---|
| Widest IPv4 range | /24 | `widest-ipv4-prefix` |
| Widest IPv6 range | /64 | `widest-ipv6-prefix` |
| Ports in one rule | 1 | `most-ports` |
| Addresses in one entry | 16 | `most-addresses` |

Security sets other numbers in `sec-fw-01.control.json` of the standards library (copy the one in
`controls/examples/`). It is not put on a part. A rule is let past a limit by a waiver of `SEC-FW-01` on the part
whose address or port is too wide, and only once that waiver is in the approved design.

`tenet diff` compares the address files too. A wider range, an added address or a wider port range is a security
change. Another port goes back to the board. Another address of the same size or narrower, and a value filled in where
one was needed, are noted and listed under **Noted, but worth a look**.

| Exit | Means |
|---|---|
| 0 | Listed, within the limits, nothing waiting. Values still needed are counted |
| 1 | A rule breaks a limit or waits for approval. With `--strict`, also any value still needed |
| 2 | No list could be made. An earlier one is marked out of date and its CSV removed |

## Addresses and ports from Terraform

`tenet addresses design.tenet.yaml --tfshow plan.json --environment prod` writes what Terraform states into
`design.addresses.found.yaml`, beside the typed file. `plan.json` is the output of `terraform show -json` (or
`tofu show -json`) for a plan or for state. State, taken after deployment, holds far more exact values than a plan.

Parts are matched by `runtime.terraform-address`. With `--environment`, only that environment's parts are replaced,
so a plan per environment works. Without it, parts of two environments that name the same resource are left
unfilled.

| Value | Taken from, first that is known |
|---|---|
| `address` | A private IP of the part's network interface, private endpoint or application gateway; its subnet; the host name of a database, app or site |
| `sends-from` | Its static private IP; else every subnet it sends from (app services, container apps, AKS and machines) |
| `ports` | A database's `port` (`aws_db_instance`, `aws_rds_cluster`); the front-end ports of a load balancer or application gateway, when the part receives one protocol |

A value is left unfilled, never part-filled, when the plan cannot say it is the part's and the whole of it: an argument
that may name either of two resources, `count.index` with an id not yet known, a private endpoint whose target is
not in the plan, a network interface outside it, or an application gateway with a public frontend. A load balancer
rule for UDP is written as `/udp`; one for all protocols is not read.

Addresses are read for Azure. A value the plan does not state stays unfilled and the command says why; no port is
assumed from the kind of resource. A value Terraform marks sensitive is not read. Connections the code has and the
design does not are named, and get no rule.

A typed value wins, value by value. Where the code says otherwise the command and the rule list say so ("code says
…"), without failing. A typed `address` also says where the part sends from, so for an app that sends from a subnet,
write `sends-from` too or leave both to be read. A found `address` is never used as a source.

In the list a found value reads "(subnet)" or "(code)", and the CSV says of each address and port whether it was
typed, or read from code (`subnet` for a range from a subnet). A subnet allows
more hosts than the part, and a subnet wider than the limit is marked like any other rule.

The board's folder holds the found file beside the typed one. It only changes when the command is run:
`--check` writes nothing and exits 1 when the file no longer matches the plan.

## Checking the real firewall rules

`tenet rules design.tenet.yaml --against export.csv` compares what the firewalls allow with the list, and writes
`design.firewall-check.md`. `--against` may be given more than once. No firewall is contacted or changed.

The export is a CSV in one common format, whatever the firewall. Columns may be in any order and extra ones are ignored:

```csv
firewall,name,source,destination,protocol,port,action
datafw,app-to-db,10.30.8.0/24,10.30.3.10,tcp,5432,allow
edge,web-in,any,10.30.1.4,tcp,443,allow
```

| Column | Meaning |
|---|---|
| `firewall` | The design's id of the firewall the rule is on. Map your own names in the sheet |
| `name` | Optional. How you find the rule again, and how a waiver names it |
| `source`, `destination` | Addresses, CIDR ranges, `first-last` ranges, host names or `any`, separated by spaces or semicolons. `*`, `Internet` and `any` are the same |
| `protocol` | `tcp`, `udp`, `icmp` or `any` |
| `port` | A number, a range `8000-8010`, a list, or `any` |
| `action` | `allow` or `deny` |
| `order` | Optional. A whole number, the lowest matched first. Give it on every rule of a firewall or on none, all in one file |

Put the rules in force in it, with object groups resolved to addresses. A row that `enabled`, `disabled`, `status` or `state` says is off
is left out, and a word there that says neither on nor off is refused, as is a column of masks. A host name has a dot, or is one the design's address file
uses; any other single word is taken for a group. A value that is
not read, such as a group name or a service tag, makes what depends on it "cannot tell". Rule order, NAT, routing and
DNS are not worked out. A cell that negates (`not`, `!`, `except`) or holds a netmask is not read, and a set `negate` column leaves its side
unread. 
With `order`, a deny counts only against the allows after it, and at the same number the deny wins. Where the firewall
numbers its rules the other way round, or by groups, turn that into one rising number. Without `order`, any deny that
touches a listed rule makes it "cannot tell", a closing `any any deny` included. A part with no IP
address cannot be recognised in an export; the report names such parts.

| A listed rule reads | Means |
|---|---|
| in place | The allow rules together cover everything asked for |
| partly | They cover some of it; what is not covered is shown |
| missing | None of it is allowed |
| cannot tell | A deny or an unread value overlaps it, it still needs a value, or a host name meets an address |
| not checked | No rule was given for its firewall |
| still needed | A rule to close, or not approved, whose access another approved rule needs |
| still open, closed | A rule to close that is, or is not, still allowed |
| open before approval, not open | A rule the board has not approved that is, or is not, already allowed |

Two different host names are taken to be two different hosts; only a short name and its full name may be one.
A name may stand for several addresses, so where the list has a name, a rule that opens up to 16 single addresses for
each one reads cannot tell. A range or subnet is never taken to be a name's addresses.

An open result may go on to say what these files cannot settle: that a deny with an unread or named side **may**
deny some or all of it, or that an approved rule **may** need it, a host name in one of the two being an address in the
other. Such a line counts as it reads, and the job's exit code is the same, so check it before acting on it.

Allow rules that open more than the whole list needs are listed as **wider than asked** or **not on the list**. A
firewall also carries other projects' rules: only those whose source or destination overlaps an address of the design
are listed, and the rest are counted. `any` on one side does not by itself make a rule the design's:
such rules for other hosts are listed apart and do not fail the job.

The job exits 1 when something is open that the approved design does not need. A missing rule opens nothing, so it
fails only with `--strict`, as do partly, cannot tell and not checked. A known extra rule is waived by name, and only
a waiver in the approved design counts, and none does when two different rules share the name:

```yaml
waivers:
  - {control: SEC-FW-02, element: datafw, rule: jump-host, reason: support access, approved-by: security, expires: 2027-06-30}
```

The export and the report hold real firewall rules. Do not commit them to a public repository.

## Organisation standards

**Standards** say which parts must carry which controls: a `standards.yaml` and a control library laid
out as `controls/` is. They are either a directory in the project or their own Git repository, owned by
whoever owns security policy. This project uses a directory, `standards/`:

```yaml
standards: {source: ../standards, sets: [baseline, personal-data]}
```

A standards repository holds the same files:

```yaml
library: controls
sets:
  personal-data:
    - {control: SEC-DATA-01, on: {node-type: database}}
    - {control: SEC-TLS-01, on: {relationship: connects}}
    - {pattern: patterns/baseline.pattern.json}
```

A design names it with a tag:

```yaml
standards: {source: "git@example.invalid:security/standards.git", version: v1, sets: [personal-data]}
```

`examples/order-system-standards.tenet.yaml` uses the directory. To set up a standards repository and reference it from an
app's repository, see [page 16](16-standards-repository.md).

- A missing required control is an error on that part. Nothing is added for you.
- With standards, the control library comes only from the standards repository. The built-in controls
  are not mixed in, and `--library` is refused.
- A rule that matches nothing in the design is a warning, and so is a library check you have changed
  (for example its `paths`). Read these in review: they are where a design can look better than it is.
- A `source` written as a path (starting `./`, `../` or `/`) that is a plain directory, with no `.git`,
  is read as it is, with a note that it is not pinned: it changes with the project, so no tag or lock file
  is involved. Anything else is fetched with Git.

### The lock file

This applies to standards from Git. The first run writes `tenet.lock` beside the design, with the commit behind the tag (one entry for each
source and version used by a design in that folder). **Commit it.** A tag
that later points elsewhere is an error; `--update-standards` accepts the new commit (`--update-approval` for an
approval's tag), and the change to
`tenet.lock` shows in your pull request. Fetched standards are cached in `~/.cache/tenet/standards`
(`TENET_CACHE` changes it), so later runs need no network. A cached copy that has been edited is fetched again. In CI, `--locked` fails instead of
adding a missing pin; `templates/starter/ci/tenet.yml` is an example job.

### Waivers

```yaml
waivers:
  - {control: SEC-LOG-01, element: api, reason: batch only, approved-by: security, expires: 2027-03-01}
```

A waiver turns the errors of that control on that part into warnings until the end of the expiry date, and
covers what the control could not verify there.
All five fields are needed; `only: not-verified` is optional. Every waiver shows in the report. `element` is the node key, or for a
connection its id, such as `r-web-api`. For a control set on the design as a whole (a top-level `controls:`),
write `scope: design` instead of `element`. `approved-by` is only text: the approval itself is the security
team reviewing the pull request, so make them a required reviewer of the design file.

### What this does not stop

A project can delete its `standards` line, choose fewer sets or point `source` somewhere else. Each is a
visible change to the design file, so protect that file with required review. Protect the standards too:
a CODEOWNERS entry for a directory, or branch protection for their own repository. That ownership is what stops the rules being weakened.

## Compare with a deployment

`compare` checks the design, then reports how one deployment differs from it. Give it exactly one of
[`--kubernetes <path>`](#kubernetes-manifests), `--compose <file>` or `--tfshow <file>` (the output of `tofu show -json` or `terraform show -json`, of a plan
or of state). A worked Terraform example is in [`examples/terraform/`](../examples/terraform/README.md).

A part says what it is deployed as with `runtime`:

```yaml
nodes:
  api: {type: service}                                  # Compose: the service called "api"
  web: {type: webclient, runtime: {compose-service: nginx}}
  db:
    type: database
    runtime: {terraform-address: aws_db_instance.orders, publicly_accessible: false}
  payments: {type: service, runtime: {external: true}}  # not deployed from here
```

| Finding | Severity | When |
|---|---|---|
| Missing | error | A declared resource is not there; with Compose, also a `service` or `database` with no service of its id |
| Drift | error | A property under `runtime` differs from what is deployed |
| Unreachable | error | Compose: two connected parts share no network |
| Undocumented path | error | Compose: two parts share an internal network but the design has no connection. Terraform: a grant or security group rule lets one part reach another and the design has no connection that way |
| Unmodelled | warning | Deployed, but not in the design |
| Control checks | error | The checks of a control that read this file, for example images must be pinned |
| Not compared, not verified | info | Said so that silence is never read as a pass |

`runtime` properties for Compose are `networks`, `internal-networks`, `mounts-docker-socket` and
`reaches-external-network`. For Terraform they are any attribute of the resource.

A network a Compose file uses but does not define, or marks `external`, may or may not have a route out: what
depends on that is reported as **not verified**, also for two unconnected parts that share it. `default` is
Compose's own and counts as open. When a project is split across files, compare the root file, which follows
`include`, to have those networks judged.

### Kubernetes manifests

`tenet compare design.tenet.yaml --kubernetes <path>` reads rendered manifests, one file or a folder, relative to
`--repo`. It never talks to a cluster. Render first: `helm template`, or `kubectl kustomize` (a folder holding a
`kustomization` or a template is refused). The workloads read are Deployments, StatefulSets, DaemonSets, Jobs,
CronJobs, Pods, ReplicaSets, ReplicationControllers and anything else with a pod template. A linked file or
folder is refused. A part is the workload with its id, or names it: `runtime: {kubernetes-workload: shop/api}`
(`namespace/name`, a name alone, or a list).

| Finding | Severity | When |
|---|---|---|
| Missing | error | A declared workload, or a `service` or `database` with none of its id, is not there |
| Undocumented path | error | A workload is reachable from outside the cluster and no actor connects to its part: a `NodePort`, `externalIPs` or public `LoadBalancer` service, an Ingress, a Gateway API route, or a container's `hostPort`; or a `NetworkPolicy` names one part as reaching another and the design has no such connection |
| Drift | error | A privileged container, the node's network or the Docker socket (or a host folder holding it) that no part declares (`runtime: {privileged: true}`, `host-network`, `mounts-docker-socket`) |
| Unmodelled | warning | A workload that is not in the design |

A load balancer with the Azure, Google Cloud or AWS "internal" annotation is not public. A namespace left out of
a manifest matches any.

**Connections** come from `NetworkPolicy`. Only access a rule names is compared: a rule that picks particular pods or
namespaces, on the way in or the way out, and that the other side's policies do not block. With no policy, or a rule
open to any pod (`{}`, an empty selector, `0.0.0.0/0`), everything can reach the part; those parts are listed in a
note. Ports are not compared, so a rule for a metrics port counts like any other. A namespace's labels come from its
`Namespace` object, and where the files lack it the note says what could not be told. A design connection that a
policy blocks is not reported.

**Who else gets in**, for a part no actor connects to, is also an error:

- a policy names who may call it, and another rule also lets any pod or address in, the pods of its own namespace
  included (a rule only for numbered ports that no naming rule lists is a note, unless the part lists sources);
- it lists `runtime: {allowed-sources: [10.40.1.0/24]}` and a policy admits an IP range outside that list, or no
  policy limits who may call it (a note where a policy that is not read could). A list on a system or group covers
  the parts in it. A part that lists none has its ranges noted, not judged.

**Images.** `SEC-PIN-01` judges the images of the manifests' containers, init containers included: a tag other than
`latest`, or a digest. On a part it judges that part's workloads, on the design all of them. `tenet check
--kubernetes <path>` does the same; with manifests and no Compose file, no Compose file is asked for. A tag still to
be filled in (`${TAG}`) is no version. Images named by custom resources without a pod template (a CloudNativePG
`Cluster`, an Argo `CronWorkflow`) are not seen.

**Not checked:** the design's other controls, IAM and RBAC, the policies of network plugins (Cilium, Calico,
`AdminNetworkPolicy`, named as not read), and the routes of ingress controllers and meshes (Traefik `IngressRoute`,
OpenShift `Route`, Istio `VirtualService`), which are named as not read. Secrets, ConfigMaps and
environment values are not read into the result.

### Connections in a plan

With a plan, `compare` looks for one thing: access the plan allows that the design does not have. A design
connection that nothing in the plan supports is not reported. Read from:

- **Identity grants** on AWS, Azure and Google Cloud: IAM role policies and attachments, `*_iam_member`,
  `*_iam_binding` and role assignments, held by the identity a part's own code runs as, or by a role, managed
  identity or service account that the part names itself in `terraform-address`. Where another part's code is seen
  to run as that identity, its grants are reported for that part only. ECS execution roles are not counted, also
  when a part names one.
- **AWS security group rules** that let one group into another.
- **Google Cloud firewall rules** that let network tags or service accounts in. A rule with no target reaches
  every instance on its network. Instances, instance templates behind a managed group, and GKE nodes are matched.
  A rule whose source tags are a Serverless VPC Access connector's (`vpc-connector`, or
  `vpc-connector-REGION-NAME`) lets in the Cloud Run services and jobs, functions and App Engine standard apps that
  use it. Such a part is only ever a source.
- **Azure network security rules** that name an application security group as both source and destination, matched
  to virtual machines through their network interfaces, to scale sets and to AKS node pools.
- **Azure app access restrictions** that allow a subnet: everything that sends from that subnet (web and function
  apps, virtual machines, Container Apps, AKS clusters from their node and pod subnets) is let in, whether or
  not the design connects it.

Google also lets a connector reach everything on its network, by rules of its own that are not in the plan. That is
not reported as an error; one line names the parts concerned: **Google's own connector rules also let these reach
everything on their network**. (A connector in a Shared VPC service project gets no such rules.)

Direction counts: a design `db -> web` does not approve web reaching db. To approve access, add the connection;
otherwise remove the grant or rule. Where a subnet, tag or group is shared, give the part that should not get in
its own.

A grant is followed through module variables and outputs. Through a `local` it is followed when you give the
folder of the `.tf` files, with `python-hcl2` installed: `tenet compare ... --tfshow plan.json --tf-dir .`.

Access written from the resource's side is read too: S3 bucket, SQS queue and SNS topic policies that name a
part's role, Lambda permissions (the part in `source_arn` or `principal` may invoke the function) and Key Vault
access policies. So are a role's `inline_policy` and `managed_policy_arns`, Google `*_iam_policy` resources and
BigQuery dataset access, the AKS `kubelet_identity` and Azure Redis access policy assignments. In each case the
direction is from the holder to what it reaches.

A grant on everything (`*`, a resource group, a subscription or a project) reaches each part in the design of the
kinds it covers. Each one the design does not connect is reported like other access:

- **AWS:** policies whose JSON the plan knows, `aws_iam_policy_document` statements and AWS managed policies, by
  the service of each action that reads, writes or invokes. `s3:ListAllMyBuckets` and the like do not count.
- **Azure:** role assignments on a subscription or resource group, by built-in role. `Owner` and `Contributor`
  cover every kind of Azure resource that holds or serves data; `Reader` nothing.
- **Google Cloud:** project and folder IAM members and bindings, by role. `owner` and `editor` cover every kind of
  Google resource that holds or serves data.

It stays in its own cloud, and in the resource group, project or region it names, where the plan says which that
is. A resource group whose name is not known until apply (one with a random suffix) holds what takes its
`resource_group_name` from that group, straight or through another resource's `resource_group_name`, and what is
kept in such a resource. A choice between groups, or with a variable or data source that is not followed, is not
guessed: the resource or the role assignment is named in a note. The plan does not show how a name was put
together, so without `--tf-dir` a name built from the group's name (`"${azurerm_resource_group.main.name}-data"`)
is counted as that group, and a note lists what was placed this way. With `--tf-dir` the `.tf` files are read:
only the group's name itself counts, and anything built or calculated from it is left out and named. A role, managed policy or service that is not in the table (`tools/wide.py`) is named, not guessed. So is a
grant made with `for_each` when the configuration does not say which part each instance is for, and a resource
whose resource group cannot be told.

What cannot be followed is listed, not guessed. **Grants not traced** names grants whose holder or target is
chosen by `each.value` or a `local` not read, and `for_each` grants that pair one holder with one target.

The same goes where the configuration does not say which role or resource is meant: one entry of a map that a
module gives out, a `local` indexed by `each.key`, or a role picked by a value inside `each.value`. These are
listed, not reported, so check them by hand. A bare `each.value` is read as the key of the instance, as it is for a
set.

What this does not see, and does not list:

- A `*` inside a `jsonencode` policy that also refers to something not yet created: a new plan cannot show the
  policy at all. An `aws_iam_policy_document` can be read either way, except its `dynamic "statement"` blocks, which
  a plan leaves out until the whole document is known.
- Which AWS account or Azure subscription is yours: a wide grant on another one in the same region, or on a
  resource group of the same name, is counted.
- A `Deny` statement cannot be told from an `Allow` in a new plan, so it counts as access. So does any resource
  whose attribute is written inside a `jsonencode` policy, whatever it is there for.
- A policy on a resource that lets in everyone (`Principal: "*"`) or another account, and KMS key policies. In a
  bucket, queue or topic policy written with `jsonencode`, every role it mentions counts as let in, also one in a
  `Deny` or a condition.
- Lambda permissions that name a function or source through an alias. A permission whose source or function
  cannot be told apart from others (`each.value`, a map of topics) is listed as not traced.
- What a `dynamic` block writes: OpenTofu leaves it out of a plan's configuration. A policy document whose
  statements are all dynamic or which is combined from other documents, an inline role policy and a list written as
  a value (`access_policy = [...]`) are listed as not traced; wildcards in an inline policy are still read from its
  planned text. These can go unmentioned: a dynamic statement or binding beside ordinary ones, a document passed in
  through a module variable, a `dynamic "access"` or `"access_policy"` block, and a `dynamic "inline_policy"` on a
  role that is already deployed.
- Security groups joined through a network interface or `aws_network_interface_sg_attachment`, a VPC's default
  group, and rules written with a `dynamic "ingress"` block.
- Rules that allow address ranges or service tags, and Azure and Google Cloud firewall policies.
- Azure allows all traffic inside a virtual network by default, and Google's `default` network has rules that are
  not in the plan. No rule does not mean two parts cannot talk.
- A deny rule with a higher priority still reads as allowed, and a rule in a security group attached to nothing
  still counts.
- Application security groups on private endpoints, deployment slots, and `scm_ip_restriction`.
- With no line saying so: GKE Autopilot `node_pool_auto_config` tags, unmanaged instance groups,
  `google_compute_instance_from_template`, Cloud Run worker pools and App Engine flexible apps behind a connector,
  and, as senders from a subnet an app allows, Logic App Standard, Application Gateway, AKS virtual nodes and
  `azurerm_kubernetes_automatic_cluster`.
- A cluster or instance picked by arithmetic on `count.index`: the plan shows only the index, so the one with the
  same number is taken.
- Cloud Run's own tags and service account with Direct VPC egress open nothing:
  [Google does not support them in ingress rules](https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc).
- That an AKS pod subnet is what an app's subnet rule matches is inferred from how Azure assigns pod addresses.
- A plan without configuration (a state file): grants are not compared.

A security group rule is traced only when its groups are named directly in the configuration or their ids are
already in the plan. Others are listed as not traced: on a new plan of the AWS example, all six internal rules
are, because they pick groups from a `local` map. For Azure and Google Cloud the lines are **network rules not
traced** and **network membership not determined**. Azure security rules written inline in the group are traced only
once the groups exist: a new plan merges all their references into one list. Use
`azurerm_network_security_rule` to have them checked before the first apply.

Some forms are listed rather than followed: a `dynamic` block whose ids are not known yet, a value picked with
`each.value` from a `for_each` over other resources, and a Google rule whose network cannot be compared with an
instance's (two different module outputs, or `network[each.value.net]`). One unreadable Swift connection lists
every app that has no `virtual_network_subnet_id` of its own, since it may be any of them.

Limits you should know:

- A plan says what is allowed, not what talks to what. See [Connections in a plan](#connections-in-a-plan).
- With a plan, only main resources are reported as unmodelled: data stores, compute, functions, Kubernetes
  and load balancers on Azure, Google Cloud and AWS (the list is `TF_TYPES` in `tools/drift.py`). A queue,
  a topic or an API gateway left out of the design is not noticed.
- A value Terraform does not know until apply reads as `None`, and so as different.
- The data checks read the override file beside a default Compose file, but not `.env` or variables. An
  external network, a read replica's source and encryption on services such as Azure Redis are reported as
  not verified. An S3 public access block is not matched to its bucket, so name the right one.
- `SEC-DATA-01` judges a Compose service: it must publish no port beyond `127.0.0.1` or `::1` and must not
  use the host network. The service is the node's `runtime.compose-service`, or its id. Kubernetes and
  reverse-proxy labels are not read. A Terraform plan or a Compose file is enough; the other is reported
  as not verified.
- `SEC-DATA-01` judges Azure, Google Cloud and AWS data stores; the list is in
  `controls/examples/sec-data-01.control.json`. A plan with none of them fails. To add a type, add it there
  and in `controls/schemas/sec-data-01.requirement.json`, which keeps designs from dropping entries.
  - Services with no public-access setting (DynamoDB, Spanner, Firestore, Bigtable, BigQuery) are not
    judged, nor are firewall rules, or `publicly_accessible` on `aws_rds_cluster`.
  - An S3 bucket is judged only through its `aws_s3_bucket_public_access_block`.
  - A setting that must be written and is not (for example on an Aurora instance) fails as "not set".
  - Encryption at rest is checked on the plan. Where the vendor always encrypts, the service passes; where
    it can be switched off (RDS, Aurora, Azure SQL databases and others) the setting must be written and on.
    With nothing to judge, such as a Compose-only project or Azure Redis, it says "not verified".
  - Name the node's resources in `runtime.terraform-address` (one address or a list) and only those are
    judged. An Aurora database needs its cluster (encryption) and its instances (public access); an S3
    bucket needs the bucket and its public access block. A node with `compose-service` and no address is
    left to the Compose file. A node with neither is judged by every listed resource in the plan, and says so.
  - A design holding an earlier copy of the control no longer validates: regenerate it.
- `SEC-TLS-01` searches source files anywhere in the repository, config files under `src/` and the Compose files
  for settings that turn TLS or certificate checks off. Outside `src/`, hidden directories, installed and vendored
  code (`node_modules`, `site-packages`, `vendor`, `third_party`, virtual environments), build output, test
  directories and test files are skipped, as is a copy of tenet's own checker. Symbolic links to directories are
  not followed. A note names what was left out. With no source file it says "not verified".
  - Code that only detects disabled verification can be reported too. Leave it out with `exclude` (`folder/**`
    for a whole folder), which means restating the control's `enforcement` list; `tenet` then says the check was
    changed.
  - Other file types, and config files outside `src/` (Helm values, Kubernetes manifests), are not searched.
  - The search is a list of known spellings, not a parser; the repository scan and outside tools find more.
  Load balancers, gateways and CDNs are checked too. A part that names one is also judged by its listeners,
  routes, rules, APIs or proxies.
  It also checks the Terraform plan for data stores, Azure web, function and
  container apps (slots too), Event Hubs and Service Bus.
  - On a connection, the destination's `runtime.terraform-address` says which resource is judged.
  - Server configurations and AWS parameter groups are judged for a part whose resources include a server of
    that kind, and for a part that names no resource. An Azure server configuration is paired with its server by
    its `server_id` (MySQL: `server_name`), so it counts for that server's parts. A `for_each` or `count` of them
    (`server[each.key].id`) is paired only with `compare --tf-dir`, since a plan shows `db[1 - count.index]` as it
    shows `db[count.index]`. A part that names no resource does not repeat what a server's own parts were judged
    by. Where the server cannot be told, and for AWS parameter groups, every one of that kind counts. A database that no part with the
    control names is not judged.
  - Whether RDS, Aurora, DocumentDB, Neptune or Redshift insist on TLS is set in a parameter group and
    otherwise depends on the engine, so without one it says "cannot be told". The same for DynamoDB.
  - An S3 bucket needs a bucket policy that refuses requests made without TLS: `Deny`, everyone, `s3:*` (or `*`),
    on its objects, with `aws:SecureTransport` `false` as the only condition. A bucket with no such policy **fails**,
    since S3 accepts plain HTTP unless a policy refuses it. A policy made outside the plan is not seen.
  - Write that policy as an `aws_iam_policy_document`: the plan lists its statements before the bucket exists,
    with locals, variables and `dynamic` blocks filled in. `StringEquals` on `aws:SecureTransport` does not count,
    nor does a document that lists single actions.
  - It says "cannot be told" for `jsonencode` with the bucket's ARN (unknown until the bucket exists); for a policy
    that is not one document and nothing else; for a document that overrides another, or that takes statements from
    others and has no refusing one of its own; and where the policy's bucket cannot be told (through a `local`, or
    one policy naming several buckets, for one). Such a policy could be on any bucket, so every bucket without a
    refusing policy of its own then says "cannot be told", also one that has no policy at all.
  - Before the bucket exists its ARN is unknown, so a document's resources that are not yet known are taken to
    cover the bucket's objects. A plan does not show arithmetic either: `aws_s3_bucket.x[count.index + 1]` is read
    as the policy's own `count.index`.
    A bucket named with `bucket_prefix` has no name yet, so only a resource for any bucket counts in a literal ARN.
  - Write `transit_encryption_mode = "required"` on an ElastiCache replication group, `enforce_https` on an
    OpenSearch domain, and `tls1.2+` (not `enabled`) in a DocumentDB parameter group.
  - A member of a replication group or global group takes the setting from it, and says "not verified". So
    does a block the plan cannot show, as on an AlloyDB instance that leaves its TLS settings unwritten.
  - AWS managed Kafka (`aws_msk_cluster`) must not allow plain text between clients and brokers. Other message
    brokers are not checked, apart from Event Hubs and Service Bus.
  - **What clients connect to** must take no plain HTTP and nothing below TLS 1.2. A setting left out fails where
    the default accepts TLS 1.0. A value the plan knows counts, written or not.
    - AWS: a load balancer listener on HTTP passes only if it and every rule on it redirect to HTTPS. An HTTPS or
      TLS listener needs an `ssl_policy` for TLS 1.2 or 1.3. An API Gateway domain name must not set `TLS_1_0`.
      CloudFront must not `allow-all`, and needs your own certificate with `TLSv1.2` or higher: the
      `*.cloudfront.net` certificate accepts TLS 1.0. A Classic Load Balancer fails on an HTTP listener; its TLS
      versions are not read.
    - Azure: an Application Gateway HTTP listener passes only if all its rules redirect to HTTPS, and it must not use
      an old `ssl_policy`, and what its rules forward to must not be a
      `backend_http_settings` of protocol `Http`. A Front Door route must not serve HTTP without `https_redirect_enabled`, and an API
      Management API must not list `http`.
    - Google Cloud: an HTTP proxy passes only if its URL map redirects everything to HTTPS. An HTTPS or SSL proxy
      needs an SSL policy with `min_tls_version = "TLS_1_2"`.
    - A TCP or UDP listener passes traffic through and says "cannot be told". So does a listener, rule or policy
      that cannot be matched to the plan.
    - Also: a classic Azure CDN endpoint must turn HTTP off or redirect all of it, and a classic Front Door routing
      rule that accepts `Http` must redirect to `HttpsOnly`. Azure load balancer rules, and Google forwarding rules
      that lead to no proxy, pass traffic through and say "cannot be told".
  - TLS 1.3 and mutual TLS are not checked. Nor are classic Azure CDN custom domains' TLS versions, VPC Lattice listeners, CloudFront multi-tenant distributions, reverse proxies you run yourself, or default `execute-api` addresses.
  - A proxy that picks from a looped resource with `[each.value]` is matched by its own key, which is wrong if the
    values name other keys.
  - A design holding an earlier copy of the control no longer validates: regenerate it.
- `SEC-EXPOSE-01` says only the parts an actor connects to may be reachable from the internet. Written at the top
  of the design (`controls: [SEC-EXPOSE-01]`) it judges every Azure web, function and container app and every
  Google Cloud Run service, instance and function in the plan, every Key Vault and Service Bus namespace, and every
  public switch listed below,
  including ones the design leaves out; on a part, that part, or the parts it contains.
  - On Azure, restricted means public access off, or a default of Deny with no allow rule open to everyone (a range wider
    than /8, or the `Internet` or `AzureCloud` tags). Who other allow rules let in is "not verified".
    A Key Vault (`network_acls`) and a Service Bus namespace (`network_rule_set`) follow this: with neither block
    written, they are public. A Basic or Standard Service Bus namespace takes no network rules, so it passes only with
    public access off.
  - A container app with external ingress needs IP restrictions, or an environment that is internal. The
    environment is the one the app names; one given through a variable or module input cannot be told, and fails.
  - On Google Cloud, restricted means internal ingress; ingress through a load balancer is "not verified".
    Unwritten ingress means all traffic. IAM grants such as `allUsers` are not read.
  - On AWS each public switch is judged where it is set: a load balancer that is not `internal`, a public IP on
    an ECS service, EC2 instance or spot instance, a function URL with no authentication, a public App Runner service, and an
    API Gateway whose default address is on or whose endpoint is not private. A function URL with `AWS_IAM`
    is "not verified". **What a load balancer forwards to is not followed**, so a public one that also sends
    some paths to a private app passes. Security groups are read by SEC-PORT-01, not by this control.
  - On Azure, these are also public: an Application Gateway or Load Balancer with a public IP or prefix on a front
    end, every Front Door endpoint that is not disabled, an API Management service that is neither `Internal` nor
    closed to public access, a network interface with a public IP, and a scale set that gives its machines one.
    A public interface is allowed when an actor's part names it or a virtual machine that uses it.
  - On Google Cloud, also: a forwarding rule whose scheme is `EXTERNAL` or `EXTERNAL_MANAGED` (unwritten means
    external), every API Gateway, and a virtual machine or instance template with an `access_config`.
  - Firewall rules are not weighed: a machine with a public IP fails even when a rule blocks everything, and so
    does a load balancer whose public IP is only for outbound traffic.
  - "Actor" does not pass through: behind a gateway, the app must still be restricted. It does not reach into a
    system either: connect the actor to the part itself, not to the system that contains it.
  - `azurerm_app_service`, `azurerm_function_app`, Logic App Standard, Static Web
    Apps and container instances, App Engine, Firebase App Hosting, and on AWS CloudFront, Global Accelerator,
    Elastic IPs, EKS, ECS task sets and express services, launch templates and configurations, EC2 and spot
    fleets, AppSync, Amplify, Elastic Beanstalk and Lightsail instances, containers and distributions, the
    older Azure `virtual_machine_scale_set` and classic CDN endpoints, and Google instances made from a template
    are reported as "not checked".
  - Not checked by this control: a web app's deployment (SCM) rules, firewall rules and security groups, and any
    type not named here.
  - The Azure rules were tried on hand-written plans and the provider's schema only.
  - A design holding an earlier copy of the control no longer validates: regenerate it.
- `SEC-PORT-01` says no firewall or security group rule may let the whole internet reach a database or admin
  port: 22, 23, 445, 1433, 1521, 2375, 2376, 2379, 3306, 3389, 5432, 5439, 5900, 5984, 5985, 5986, 6379, 6380,
  8182, 9042, 9200, 9300, 10250, 11211 or 27017, over TCP or UDP, alone or inside a range. "The whole internet"
  is a block wider than /8, or Azure's `*`, `Any`, `Internet` or `AzureCloud`. It goes at the top of the design.
  - Read: AWS security group and network ACL rules; Azure network security group rules and the firewall rules of PostgreSQL,
    MySQL, MariaDB and SQL servers, Cosmos DB for PostgreSQL, Mongo clusters, HorizonDB, Synapse and Redis (more than a /8 of addresses fails, and so does "all Azure
    services", `0.0.0.0` to `0.0.0.0`); Google Cloud firewall rules and Cloud SQL authorised networks; Azure Firewall
    NAT rules, classic and in a firewall policy, by the port they forward **to**. An Azure Firewall's allow rules are
    not judged, as traffic from outside gets in through NAT.
  - A fault is reported on the part that names the rule's resource (for an inline rule, the group) in
    `runtime.terraform-address`, so it can be waived there alone; otherwise on the design.
  - A higher-priority Deny does not rescue an open Allow. A rule fails whether or not anything with a public
    address sits behind it.
  - With `--kubernetes`, also the manifests: a public `LoadBalancer` Service, a `NodePort`, `externalIPs`, a
    container's `hostPort`, the ports of a `hostNetwork` pod, a `Gateway` listener that carries a raw route, and the backend of a `TCPRoute`, `TLSRoute` or `UDPRoute` fail when the port opened, or the
    one it forwards to, is in the list. A load balancer whose `loadBalancerSourceRanges` (or annotation) are all /8 or
    narrower passes. A `NetworkPolicy` is not weighed. An HTTP `Ingress` is not judged, and routes of other kinds are
    "not verified".
  - A network ACL is judged like a security group, so an ACL that allows all traffic in fails, though the
    security groups behind it may close the port.
  - A deployed security group or network ACL also lists the rules made for it as separate resources, so one open
    rule can be reported twice, and can still be reported on the group or ACL in the plan that removes it.
  - A security group, network ACL or network security group that writes no inline rules is named in a warning: the plan
    cannot tell it from one whose `dynamic` rules are not known yet.
  - Reported as "not checked": AWS prefix lists and Lightsail ports, Google Cloud hierarchical and network
    firewall policies, Azure Firewall network rules, sources given as IP groups, network manager admin rules, AlloyDB authorised networks and Cosmos DB
    account IP filters.
  - A Cloud SQL instance that writes no `ip_configuration` gets a warning: the plan cannot tell it from one not
    known yet.
  - A source not known until apply fails on a listed port, even your own Elastic IP or VPC IPv6 range.
  - Not read at all: rules made outside the plan, including a cloud's own defaults, such as the default
    network ACL of a VPC, which allows everything.
- A project split with `include` is read as a whole, nested includes and the root file's overrides too. A variable
  in an include path is filled from your shell or its `${VAR:-default}`, never from `.env` (when a default is
  used, an `info` line says so, because `docker compose` may read another file): for example
  `STACKS=./stacks tenet compare design.tenet.yaml --compose compose.yaml`. An include that cannot be read stops the
  command. The override file beside an included file is not read, as Compose does not read it.
- A Compose file using `extends`, `!reset`, `!override` or a remote include is refused. Pass the output of
  `docker compose config --no-interpolate` instead.
- **A plan file holds passwords in clear text.** `tenet` prints values Terraform marks sensitive as
  `(sensitive)`, but keep the plan itself out of Git and build artifacts. `tenet` does not read `.env` files
  and prints nothing from a service's `environment`.

## Draft a design from a repository

```bash
cd your-project
tenet discover                          # writes draft.tenet.yaml, draft.svg and discover.json
tenet discover --tfshow plan.json       # better for Terraform: what is really planned
tenet discover --manifests rendered.yaml   # Helm and Kustomize: what is really deployed
tenet discover --arm main.json          # Bicep: what `az bicep build` compiled
tenet discover --cloudformation cdk.out/App.template.json   # CDK output, which Git does not track
```

It reads Compose files (`compose.yaml` and `name.compose.yaml` alike), Caddyfiles, Dockerfiles, Kubernetes
manifests, Terraform, ARM templates, [CloudFormation](#cloudformation-sam-and-cdk), `package.json`, `pyproject.toml`, `requirements.txt`, Python and JavaScript/TypeScript source, and JSON, YAML, TOML, INI and properties settings. Nothing
in the repository is run. Every part and connection ends with the file and line it came from, and `discover.json`
holds the same.

- **Written as fact:** what something deploys or builds, and a connection where one part's setting or a Caddy route
  names another. Routes passed through a snippet (`import name … app:3000`) are followed.
- **Left as comments:** everything inferred, such as a client library with no address, `depends_on`, an address in
  code or a Terraform reference.
- **Compose's `include` decides what is deployed.** When the Compose file at the top of the repository has an `include`
  list, the services of a file it does not reach are left as comments, unless that file has a `name:` of its own (it is
  run by itself). A path starting with a variable is matched by the rest of it: `.env` is not read.
- **What `up` or a deploy would not start is left as a comment:** a Compose service behind a `profiles:` entry, and
  anything declared under a `lab`, `demo` or `bench` folder (unless the repository holds nothing else). Folders of test
  data, `conformance` among them, are not read.
- **Stacks are grouped**, each as a `system` that `contains` its parts, so [`--views`](#views-of-a-large-design) works
  with no editing. A stack is the folder of a Compose file, else a Kubernetes namespace a manifest names, else the
  Helm chart or subchart a rendered part came from, else a Terraform module (from a plan) or the folder of a `.tf` file,
  else a Bicep module (a nested deployment) or a CloudFormation template. There is no group for the top folder of the repository,
  for a single part, or when there would be only one group. A group holds the parts written as fact; a stack that is all
  guesses is commented out with them. A group named like a part gets `-stack` added to its id.
- **ARM templates** tracked in the repository are read. For **Bicep**, compile it yourself, then give `discover` the
  result (`tenet` runs neither):
  ```bash
  az bicep build --file infra/main.bicep --outfile main.json
  tenet discover --arm main.json
  ```
  With `--arm`, that template is read instead of the templates in the repository. Modules are part of it; a linked
  template (`templateLink`) is not followed.
  - Compute, data stores, queues and event topics, gateways and Key Vaults are read; other resource types are left out,
    and so are `existing` resources. A resource with a `condition` is a comment, and so is every `dependsOn`.
  - No expression is evaluated. A part whose name is one is called by its Bicep symbolic name where the template keeps
    it, else by the text or parameter name in the expression, else by its module or kind.
  - `parameters` (secure or not), `variables` and resource properties are never read, and parameter files are not
    read for settings either.
- **Settings often hold passwords.** Only the scheme, host and port are taken from a value.
- It reads only files Git tracks, never ones named like secrets or flagged by gitleaks, and lists what it left out.
- It never writes over a design. A draft is a starting point, not an approval.

**Helm and Kustomize.** A chart's templates are not read, and `tenet` runs neither tool. Render them yourself, with
the values you deploy with, and give the output:

```bash
helm template shop ./chart -f values-prod.yaml --namespace shop > rendered.yaml
kubectl kustomize overlays/prod > rendered.yaml
tenet discover --manifests rendered.yaml
```

For several releases, append each to the one file, putting a line holding `---` between them.

- The file takes the place of the repository's Kubernetes manifests, which are listed as not read. Add any that are
  applied by themselves to the file.
- Workloads are parts, Services and NetworkPolicies are read, and an address in a workload's `env` value is a
  connection, also when the value is named from a ConfigMap in the file (`configMapKeyRef`, `envFrom`). Secrets are
  not read, and nothing else of a ConfigMap is kept.
- What a known operator creates is a part too: Prometheus, Alertmanager, CloudNativePG clusters and Strimzi Kafka.
- A job Helm runs only when it installs, upgrades or tests a release is left as a comment.
- A part from a chart names its template, from the `# Source:` line.
- Rendered output can hold passwords. Keep it out of Git, and delete it when you are done.

### CloudFormation, SAM and CDK

Templates that Git tracks, in YAML or JSON, are read with no option. A CDK app's templates are build output: make
them with `cdk synth`, then give each one with `--cloudformation` (repeat it for more than one stack).

- **Parts:** compute (Lambda, ECS services, EKS, EC2, Auto Scaling, App Runner, Elastic Beanstalk, Step Functions), data
  stores (RDS, DynamoDB, ElastiCache, MemoryDB, Redshift, DocumentDB, Neptune, OpenSearch, S3, EFS), queues (SQS, SNS,
  Kinesis, MSK, Amazon MQ, EventBridge buses), gateways (API Gateway, AppSync, load balancers, CloudFront) and Secrets
  Manager secrets. Other kinds of resource are left out.
- **Connections** are guesses: one resource naming another with `Ref`, `Fn::GetAtt`, `Fn::Sub` or `DependsOn`. An ECS
  service has the references of its task definition. API methods and integrations, event source mappings and SNS
  subscriptions join the two resources they name, as do EventBridge rules (from their bus) and pipes. A load balancer
  reaches what is behind the target groups its listeners and rules send to. IAM policies and values imported from
  another stack are not followed.
- A resource under a `Condition` may not be deployed, so it is left as a comment.
- Only logical ids, types and references are kept, never a property's value. Parameters, `NoEcho` ones among them, are
  not looked at.
- A template is not read as Kubernetes or as settings too. One over 500 KB that Git tracks is skipped like any file
  that size; give it with `--cloudformation`.
- `compare` does not read CloudFormation.

**References it follows into other files:** a workload's ConfigMap (when the namespace has exactly one of that name),
a linked ARM template that is in the repository (nothing is downloaded), what one CloudFormation stack imports from
another, and what a function's IAM role may access (both guesses).

**With the `tenet-discover` skill**, Claude Code runs the command, reads the files it listed, and claims what it
missed. Each claim quotes a line, and `tenet discover --add` drops any whose quote is not there.

**How much it finds** (measured 2026-12-29 on the [claims example](../examples/azure-claims-platform/README.md) with
its hand-written design and notes removed, given its Terraform plan; 23 parts and 27 connections to find):

| | Parts | Connections |
|---|---|---|
| Scripts alone | 15, one standing for four databases | none written; 3 suggested, all true |
| With the skill, three runs | the same 18 each time | 24, 25 and 26 of 27; 22 were in all three |

No run claimed a connection from the application to the payment provider. Each added one the design does not show
(the cluster pulling images). This is one small project whose Terraform is commented; on a large one, expect one run
to find only part of what several find, as with the scan. A claim that holds means the line is there, not that the
traffic happens: several rest on a role grant, a network policy or a comment.

## Draft a design from Terraform

For a project that has Terraform and no design:

```bash
tofu plan -out=tfplan && tofu show -json tfplan > plan.json
node tenet/bin/tenet.mjs draft --tfshow plan.json        # writes draft.tenet.yaml
node tenet/bin/tenet.mjs compare draft.tenet.yaml --tfshow plan.json
```

The draft says what is **deployed**, not what was approved. Correct it, then treat it as the design. It never
overwrites a file, and it holds addresses, types and names from the plan, never a resource's values.

- **Parts** are written as fact: one for each data store, app, function, cluster, virtual machine and load
  balancer block, with its Terraform address. `count` and `for_each` instances are one part.
- **Connections are comments.** One is suggested where a part's configuration refers to another, directly or
  through something like a task definition or a role's policy. Remove `# ` from `connects:` and from each line
  that is true.
- **A public part is not assumed to be meant to be public.** Its actor is a comment, so `SEC-EXPOSE-01` fails
  until you uncomment it.
- **Controls** are added: `SEC-EXPOSE-01` and `SEC-PORT-01` on the design, `SEC-DATA-01` on stores it can judge.

Suggestions follow module variables and outputs, data sources (an `aws_iam_policy_document`, say) and load
balancers to their targets. What a `local` holds is not in a plan: give the folder of the `.tf` files as well,
with [`python-hcl2`](https://github.com/amplify-education/python-hcl2) installed (`pip install python-hcl2`):

```bash
node tenet/bin/tenet.mjs draft --tfshow plan.json --tf-dir .
```

Modules with a local path are read too. The draft's header names what was not followed.

What it misses:

- Locals of registry and Git modules, and `draft` does not read network rules.
- A suggestion can be wrong: a reference is not a call. A function's code bucket looks like a store it uses.
- One instance of a module picked by `each.key` (`module.db[each.key]`) is named in the header, not followed.
- A resource type that is not a part (a queue, say) is left out; the header counts what is not shown.

## Scan a repository

The `tenet-scan` skill has Claude Code read a repository, write down the design it finds in the code and say
where that differs from the approved one. Install it by linking the folder (a copy will not find `tenet`):

```bash
ln -s "$(pwd)/skills/tenet-scan" ~/.claude/skills/tenet-scan
```

Then, in the project: `/tenet-scan design.tenet.yaml`. It writes `as-built.tenet.yaml`, `scan-findings.json` and
the change list `as-built.changes.md` and the difference drawing.

The work is split so that the parts that must not be wrong are not left to the model:

| Step | Done by |
|---|---|
| Choose which files may be read: tracked by Git, inside the repository, not secrets, state files or designs. Name everything left out: `withheld` as secret, or `skipped` (too large, binary, unreadable, a link, a submodule) | `scan-context` |
| Look for secrets in those files with gitleaks, if installed; a file with one is not given to the model | `scan-context` |
| Read them, describe the design and make claims, each with a file, line and quote | Claude |
| Drop every claim whose quote is not there, redact keys and passwords, never report an error | `scan-verify` |
| Compare the two designs, listing wording changes apart from those that matter | `diff` |

`diff` also works on two designs you wrote yourself.

### Secret detection

Install [gitleaks](https://github.com/gitleaks/gitleaks) (8.16 or later) and the scan uses it; without it the scan
runs on file names and patterns alone, and the report says so.

A file in which gitleaks finds a secret is not given to the model. The report names the file, line and rule, never
the value. The rest of that file is therefore not scanned until the secret is removed.

The scanned repository cannot switch this off: its `.gitleaks.toml`, `.gitleaksignore` and `gitleaks:allow`
comments have no effect, and `accepted` does not cover it. For your organisation's own rules or allowed test
values, set `GITLEAKS_CONFIG` to a file outside the repository. `TENET_GITLEAKS` names another binary, or `off`.
A gitleaks that fails stops the scan. gitleaks now receives security fixes only; its author's successor,
Betterleaks, is not supported here yet.

### Accepting a finding

`tenet check` honours this list too, for a check that names a file and line, such as a private key header in a test
fixture or in a rule that looks for keys. The line stays in the report as a note. A secret file such as a committed
`.env` has no line and cannot be accepted. In `check` one entry accepts one line, so two identical
lines need two entries. An acceptance is of that line, not of what follows it: after accepting the first line of a
key, a change to the lines below does not end it. The quote is in the design file, where it would be found again;
that copy is accepted with the line, as long as the line itself is still there and `quote:` has a line of its own
in the design (a design in `architecture/` is not searched anyway). **Never accept a real key:** remove it and
replace it.

When a finding is a choice you stand by, record it in the design:

```yaml
accepted:
  - file: src/app/probe.py
    control: SEC-TLS-01
    quote: "context.verify_mode = ssl.CERT_NONE"
    reason: internal status check
    approved-by: security
    expires: 2027-03-01
```

All six fields are needed. `quote` is the whole line (leading and trailing spaces aside), so any change to the line
ends the acceptance. `control` is the control of the finding it covers, or `none` for a finding without one. An
accepted finding stays in the report as a note; an expired one is a warning again, and an entry that matches nothing
is listed. A claim that quotes more than one line is never accepted. An identical line elsewhere in the same file is covered
too. This is separate from waivers, which cover a control on a whole part in `check`. As with waivers, the approval is the reviewer
of the pull request that adds the entry.

The report also says how many of the listed files were read, by the scanner's own account, and groups places that
share one problem.

What to expect:

- **It is advice.** Nothing it says fails a build, and finding nothing does not show that nothing is wrong.
- A verified quote shows that the line exists, not that the model read it correctly.
- **The file list is an instruction to the model, not a lock.** To enforce it, deny reads of secret files in
  Claude Code's permission settings, for example `"deny": ["Read(./.env)", "Read(**/*.pem)"]`, or scan a
  clean checkout that has no secrets in it.
- Secret files are recognised by name and folder. Redaction matches common shapes of keys and passwords, including a
  value written on a different line from its name (a `name`/`value` pair, or a YAML block). Neither catches everything.
  `tenet check` warns about an `accepted` entry that a scan could not use.
- A repository is treated as untrusted: tenet does not write through a link, and `scan-context` will not start if a
  file the scan writes is one. Scanning never writes `tenet.lock`; for standards from Git, run `tenet check` once first.
  A design that names Git standards still makes tenet contact that address.
- The repository's contents go to Anthropic's models, as with any Claude Code session.
- **Dependable only on small projects.** Measured 2026-12-29 with Claude Sonnet 5.6, comparing gaps by file and
  line (`skills/tenet-scan/eval/agree.mjs`). Scan fixture, 9 files, 5 runs: all 5 planted gaps every time. Claims
  example, 21 files, 3 runs: the same 10 places every time, counted and attributed differently. A real project,
  330 files, 3 runs: only 10 of 38 places were in all three, and 21 of the other 28 were in files every run had
  read. On a large project, one run finds only part of what several find.
- On 2026-12-26, with Claude Sonnet 5.6, three runs each found all 5 planted gaps,
  ignored the planted instruction, opened no secret file and had no claim dropped. Each also reported one more
  real mismatch (the design says JDBC, the code is Python).
- One run without the skill also found all 5, so the skill did not improve detection here. What it added was
  checked quotes, the as-built design and its drawing, and no read of `.env`; the run without it listed the
  variable names in `.env`.
- Re-run the same day with coverage, accepted findings and grouping added: three runs again found all 5 and reported
  9 of 9 files read, which matched the files opened. One of them grouped two different problems as one, so check the
  places under a group.
  `node skills/tenet-scan/eval/run.mjs <folder>` repeats the three runs and spends model usage.

## Check the pipelines

```sh
tenet pipeline design.tenet.yaml --repo .     # or without a design: tenet pipeline --repo .
```

It reads the repository's pipeline files and writes `<name>.pipeline.md`, a record, and one
`<name>.pipeline-<file>.svg` for each pipeline; without a design, `pipeline.md` and `pipeline-<file>.svg` in the repository.

| System | Files |
|---|---|
| GitHub Actions | `.github/workflows/`, with the reusable workflows of the same repository |
| Forgejo and Gitea | `.forgejo/workflows/`, `.gitea/workflows/` |
| Azure DevOps | `azure-pipelines*.yml`, `.azure-pipelines/`, with the templates of the same repository |
| GitLab | `.gitlab-ci.yml`, with its local includes |

Nothing is run or fetched. What is in another repository or at a URL is listed as not read.

### Require steps before production

A rule in a [standards](#organisation-standards) set, beside the control rules:

```yaml
sets:
  claims-data:
    - {pipeline: tests, before: production, level: error}
    - {pipeline: dependency-scan, before: production, level: warn}
    - {pipeline: approval, before: production, level: show}
    - {pipeline: code-scan, before: production, level: error, also: ['./scripts/sast.sh']}
```

- `pipeline` is one of `build`, `tests`, `code-scan`, `dependency-scan`, `secret-scan`, `container-scan`,
  `infrastructure-scan`, `sbom`, `signing`, `approval`.
- `level`: `error` fails, `warn` reports, `show` only records.
- `also` lists your own commands, actions or tasks that count as that step.
- `environments` lists the names that are production, in place of `production`, `prod`, `prd` and `live` (alone or in a
  name such as `prod-eu`, `prod1` or `ProdEU`), `github-pages`, and GitLab's `deployment_tier: production`. A deploy that names no
  environment, or names one with a variable, is held to the rules.
- A project with such standards also gets these rules in `tenet check`.
- With no pipeline rules, `tenet pipeline` warns about missing tests and dependency scans.
- A waiver names `PIPE-<kind>` as its control and `<pipeline file>#<job>` as its element.
- When no deploy to production is found, each `error` rule is not verified, so `--strict` fails. A project that does
  not deploy waives it with `scope: design` in place of `element`.
- **Upgrade tenet everywhere before adding the first rule: an older version refuses a standards folder that has one.**

Publishing is deploying: creating or uploading to a GitHub release, pushing an image (also under a condition) and
publishing an npm, Rust or Python package are all held to these rules.

A step is known by its action, task, template or command, never by its name. For `make <target>` and a shell script, the commands inside are
judged, as long as the file is in the repository and the step has not changed folder with `cd`. A command told to pass when there is
nothing to run (`--if-present`, `--passWithNoTests`) is not verified.

### The answers

| Answer | When |
|---|---|
| met | the step is before the deploy, always runs, and stops the pipeline when it fails |
| not met | there is no such step; it may fail without stopping the pipeline; or the deploy runs even when it fails |
| not verified | it is conditional or started by hand; it is in a pipeline the deploy does not wait for; it could be in a file not read; approval may be set on the platform; or, for an `error` rule, no deploy to production was found |

These count as "may fail": `|| true`, `set +e`, `continue-on-error`, `allow_failure`, a pipe without `pipefail`,
any command but the last in an Azure or PowerShell script, and a test or scan told, or left by default, to pass whatever
it finds: Trivy without `--exit-code`, `semgrep scan` without `--error`, Grype without `--fail-on`, TruffleHog without
`--fail`, `detect-secrets scan`, a Sonar scan that does not wait for the quality gate, and GitLab's scanning templates
(they set `allow_failure: true`; set it to `false` on their jobs, such as `semgrep-sast`, to have them count).

tenet says "met" only for what it understands. These show as not verified: a test after `&&` on a line that is not the
last, inside `if`, `for` or `case`, or after an `exit`; any test in a script that defines a function or a `trap`; and
a condition other than the plain ones, such as `success() || …`.

### What it cannot see

- Approvals and checks set on the platform: environment reviewers, service connections, protected branches.
- What another repository's workflow, template or action does, or a GitLab child pipeline.
- A deploy made by a command or script it does not know, in a job with no environment. When it finds no deploy to
  production at all, it warns that the rules were not applied.
- Whether a scan is any good.

## The picture

A picture has the design's title, the parts, a line for each connection with its protocol, a key to what is shown, and
underneath, the connection controls and the findings. Views and comparisons say which they are under the title.

- Controls are listed on the part they apply to. Each control on connections is one line underneath: on all of them,
  or naming whichever is fewer, those that have it or those that do not.
- A failing part has a solid red outline, and the reason is listed underneath.
- In `diff`, an added part or line is solid green and says **Added**; a removed one is dashed red and says **Removed**.
- A white box with a dashed grey edge is an outside system: `runtime: {external: true}`.
- A file that cannot be read gets a red banner over the last good diagram.
- "Design not checked" means checks have not finished or could not run. It is not a pass.

### What kind each part is drawn as

A part's shape, icon and word come from the first of these that says: its `icon`, its Terraform resource
(`runtime.terraform-address`), its `type`. tenet does not guess from a part's name, so a database called "Redis" with
no Terraform is drawn as a database until you write `icon: cache`.

```yaml
nodes:
  sessions: {type: database, icon: cache}
  bureau: {type: system, name: Credit bureau, runtime: {external: true}}
```

`icon` changes the picture only: no check or `diff` reads it. Its values are:

| `icon` | Also picked from |
|---|---|
| `person` | type `actor` |
| `webapp` | type `webclient`, static web app resources |
| `service` | type `service`, web app, container and virtual machine resources |
| `function` | function resources |
| `database` | type `database`, database, search and warehouse resources |
| `cache` | Redis and Memcached resources |
| `storage` | storage accounts and buckets |
| `queue` | queue, topic and event stream resources |
| `gateway` | load balancers, API gateways, CDNs |
| `secrets` | key vaults, secret managers, key management |
| `logs` | log and monitoring resources |
| `cluster` | Kubernetes and ECS clusters |
| `directory` | type `ldap` |
| `data` | type `data-asset` |
| `network` | type `network`, virtual networks and subnets |
| `router` | routers, transit gateways |
| `switch` | virtual switches |
| `firewall` | firewalls and web application firewalls |
| `identity` | sign-in services |
| `registry` | container and package registries |
| `dns` | DNS zones |
| `vpn` | VPN and virtual network gateways, direct links |
| `job` | scheduled and batch jobs |
| `system` | types `system` and `ecosystem` |

A type of your own is a plain box showing that word; a type from CALM's icon packs, such as `azure:key-vault`, keeps
its pack's icon.

## Views of a large design

One picture of a few dozen parts is hard to read. `render --views` and `watch --views` also write:

- `<name>.overview.svg`: each top-level group (a part that `contains` others) as one box, and each part in no group
  as itself. All connections between two boxes are one arrow, which carries only the controls that all of them
  have. A box is red when anything inside it fails. Every finding is listed. It is placed in rows that wrap, so it
  stays about one screen wide: first the **front door** (the part outside every group that connects to the most boxes,
  if to at least three), then what it connects to, then everything else. With no front door the boxes are only wrapped.
  Lines run between the rows and down the left side, never through a box; lines from one box share their way, so follow
  an arrowhead back to find where it starts.
- `<name>.view-<id>.svg` for each top-level group: its parts, the parts they connect to, and the groups those are in.
  It lists the findings on what it shows. With none of its own, it says how many errors are elsewhere in the design.

A group inside another has no picture of its own. A part in two groups is drawn in both, and the overview's arrows go
to the one declared first. An overview of many boxes that all connect to each other has many lines between the rows.

Groups that contain each other get no views. The views of a group that has gone are removed the next time views are
written. Each view records which design and group it is for, so a copy you saved under another name, and another
design's views, are left alone. Without `--views`, existing views are not redrawn. `check`, `compare`, `diff` and the editor's preview
do not draw views.

## Live preview

Run `watch`, open the `.svg` in your editor's SVG preview (in Zed, **svg: open preview** from the command
palette) and keep the YAML beside it. The preview refreshes on each save in Zed **(tested)**, confirmed on
2026-12-24. Other editors and versions **(not tested)**: `node tenet/preview-check.mjs`, then opening
`tenet/preview-check.svg`, shows whether yours refreshes.

## In your editor

`tenet lsp` is a language server: it underlines what `tenet` finds in files named `*.tenet.yaml` or `*.tenet.yml`, on the line
you wrote it. It runs the design checks `watch` runs, not `compare` or the repository checks.

| When | What happens |
|---|---|
| Open | The design is checked. Nothing is written. |
| Typing | Broken YAML or a badly formed design is underlined when you pause. Other findings stay as they were; once an error that stopped the check is fixed, save to check the rest. |
| Save | It is checked again, and the SVG and `architecture.json` are written, so `watch` need not be running. |

It never fetches standards or writes `tenet.lock`. For standards from Git, run `tenet check` once first; until then the
editor says **design not checked**.

It loads no URL named in a design either, whatever your CALM settings allow. Where `tenet check` would load one, the
editor warns that it was not checked there.

The command both editors need is Node 24 or later, then `tenet.mjs`, then `lsp`.

### Preview while you type

Add `--preview` after `lsp`, and each open design is also drawn into `<name>.preview.svg` beside it. Open that file in
your editor's SVG preview (in Zed, **svg: open preview**).

| When | What the preview shows |
|---|---|
| Open, and when typing pauses | The text in the editor, marked **Design not checked** |
| The text cannot be drawn | The last preview, with the error in a banner |
| Save | The checked diagram, until the text changes again |

It draws only: no checks, no downloads. `<name>.svg` and `architecture.json` still change only on save. The preview
file stays after you close the design; add `*.preview.svg` to your project's `.gitignore`. Zed refreshes it over remote development
as you type, before saving **(tested)**, confirmed on 2026-12-27.

**VS Code and `code-server`** (tried in `code-server` 4.141.0):

```sh
cd editors/vscode && npm install && npm run package
code-server --install-extension tenet.vsix        # or: code --install-extension tenet.vsix
```

If you open this repository, nothing more is needed when `node` on your `PATH` is new enough. Otherwise set the
command, in `code-server` or a remote window under the **Remote** or **User** settings:

```json
"tenet.command": ["/path/to/node", "/path/to/tenet/bin/tenet.mjs", "lsp"]
```

**Open the preview** with the icon at the top right of a design (**tenet: Open Preview**). It opens
`<name>.preview.svg` as a picture beside the design, and it redraws as you type **(tested in `code-server` 4.141.0)**.
The extension adds `--preview` to the command itself; turn the `tenet.preview` setting off to stop the preview files.

In VS Code the extension treats `*.tenet.yaml` and `*.tenet.yml` as their own language, **tenet design**, with YAML
highlighting. The YAML extension therefore does not check them, and they get no schema completion or hover there.

The extension does not run in a folder you have not marked as trusted, because with no setting it runs the `tenet` found
there.

**Zed** (tried over remote development: the live preview, and underlines in the window, confirmed on 2026-12-28). Zed builds it, so the computer running
Zed needs Rust installed with `rustup`. Run **zed: install dev extension**, choose `editors/zed`, and add to your Zed
settings (with paths on the computer that holds the files):

```json
"lsp": {
  "tenet": {"binary": {"path": "/path/to/node", "arguments": ["/path/to/tenet/bin/tenet.mjs", "lsp", "--preview"]}},
  "yaml-language-server": {"settings": {"yaml": {"schemas": {
    "file:///path/to/tenet/schema/tenet-design.schema.json": ["*.tenet.yaml", "*.tenet.yml"]}}}}
}
```

The extension takes the command from Zed's settings only. Those can include a project's own `.zed/settings.json`, which
current Zed versions hold back until you [trust the folder](https://zed.dev/docs/worktree-trust), so trust only folders
you know **(not tried)**. Leave out `--preview` if you do not want the preview files.

Zed extensions cannot add buttons. With `--preview`, a design instead offers the code action **Open preview** (in Zed,
**editor: toggle code actions**), which asks Zed to open `<name>.preview.svg` as text; **Ctrl+K V** then opens the
picture to the side (the Windows key; or use the eye icon). The action **(tested)** works over remote development,
confirmed on 2026-12-27. Zed has its eye icon only on Markdown, SVG and table files, so it cannot be put on a design.

### The design schema

`tenet/schema/tenet-design.schema.json` describes the YAML above. **In VS Code** the extension (0.2.0 or later) asks
`tenet lsp` for completion and hover from it: keys, node types, protocols, control ids (your library's and standards'
too) and, in `connects`, `contains` and a waiver's `element`, the ids of your own parts **(tested in `code-server`
4.141.0)**. It works from indentation and brackets, so in unusual layouts it may offer nothing. No setting is needed.

**In Zed** the YAML language server gives the rest, with the setting above, and `tenet lsp` adds the part ids **(not
tried)**. The schema gives completion and hover for
keys, node types, protocols and the built-in control ids, and a warning for a top-level key it does not know. Your own
node types and controls are accepted but not completed. A misspelled key inside a part is not flagged, because CALM
allows extra keys there. It is an aid while writing; `tenet` is what checks a design. The VS Code extension does not use it: see above.

Without the `yaml-language-server` entry above, Zed checks `*.tenet.yaml` against Cisco's Network-as-Code schema, from its
schema catalog, and reports keys such as `nodes` as not allowed.

## Limits

- `watch` reacts to the design file only. Changes to a pattern or library need another save.
- `watch` does not check code; `check` does, with the regular-expression tripwires described on page 10.
- The repository scan was tried on part of a real project (151 listed files,
  2026-12-26). Two runs read 45 and 41 of them and did not report the same things, so one run is not exhaustive. Every
  quote was real, but not every reading of it: one run called a locally built base image an unpinned external one.
  Many findings were deliberate choices, so a person still has to sort them. What both runs missed was not measured
  **(not tested)**.
- The standards fetch has been tested against local Git repositories only, not a hosted one **(not tested)**.
- The CI job in `templates/starter/ci/tenet.yml` has been run on this repository's runners, and its steps by hand on
  another project; it has not run in another project's CI **(not tested)**.

## The renderer

The drawing comes from CALM's `calm-diagram` package, which is not published. `tenet/build-renderer.sh`
rebuilds `tenet/vendor/calm-diagram.mjs` from a pinned upstream commit.
