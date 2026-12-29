# Comparing a design with a Terraform plan

`plan.json` is the plan of `main.tf`, made without a cloud account (the keys in it are fake and nothing
was applied). From the repository root:

```bash
node tenet/bin/tenet.mjs compare examples/terraform/design.tenet.yaml --tfshow examples/terraform/plan.json
```

It exits 1 and writes `design.compare.svg` beside the design. Expected:

- **error** on `db`: the database is publicly accessible and the design says it is not;
- **warning** twice: two export buckets are deployed and are not in the design;
- **not compared / not verified** notes: `api` names no Terraform resource, what was read to look for
  unapproved access, and whether RDS insists on TLS cannot be told from a plan without a parameter group.

To make the plan again (OpenTofu, or the same commands with `terraform`):

```bash
tofu init && tofu plan -refresh=false -out=tfplan && tofu show -json tfplan > plan.json
```

A plan file holds variables and resource values in clear text, including passwords. Treat a real
`plan.json` as a secret: make it in CI, pass it to `tenet`, and do not commit it. This one is committed
only because everything in it is made up.
