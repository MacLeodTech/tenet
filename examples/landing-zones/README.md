# Environments and zones

A made-up order system in staging, pre-production and production, in Azure with fraud scoring in AWS. Each app is
written once in `blocks/` and used in every environment.

```sh
node ../../tenet/bin/tenet.mjs check design.tenet.yaml --repo .
```

The check fails on purpose: staging writes to the production database (`SEC-ZONE-01`), and no firewall stands between
the two environments (`SEC-ZONE-03`).

It draws `design.zones.svg` (every app), `design.zones-shop.svg` and `design.zones-fraud.svg`, and lists the 14 border
crossings in `design.crossings.md`, with what each firewall should be checked for. In `design.svg` the firewalls stand alone, because nothing connects
to them: the grids are where they show.

The addresses and ports of each part are in `design.addresses.yaml`. This lists the 13 firewall rules the design
needs in `design.firewall.md`, one for each crossing that passes a firewall:

```sh
node ../../tenet/bin/tenet.mjs rules design.tenet.yaml
```

The design names no approval, so the list is a draft. One address is left out on purpose and reads "address needed".

The production web app, API and database have their addresses read from a made-up Terraform plan, into
`design.addresses.found.yaml`. A range taken from a subnet reads "(subnet)":

```sh
node ../../tenet/bin/tenet.mjs addresses design.tenet.yaml --tfshow plan.prod.json --environment prod
```

`deployed.csv` is a made-up export of what the firewalls allow. Checked against the list, it gives
`design.firewall-check.md`, with each result once. It exits 1, because two rules are open beyond the design:

```sh
node ../../tenet/bin/tenet.mjs rules design.tenet.yaml --against deployed.csv
```

To see what a change to an approved design looks like, copy this folder, edit the copy (remove the data firewall, say)
and compare:

```sh
node ../../tenet/bin/tenet.mjs diff design.tenet.yaml /path/to/copy/design.tenet.yaml
```
