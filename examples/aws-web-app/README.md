# A web application on AWS

A generic application in Terraform (`main.tf`) and its approved design (`design.tenet.yaml`). It is the
[Azure example](../azure-web-app/README.md) again on AWS.

```
customer --HTTPS--> load balancer --HTTPS--> web --HTTPS--> API --TLS--> database (private)
                                                             |--HTTPS--> file storage <--HTTPS-- worker (function)
                                                             |--HTTPS--> worker
                                                             |--HTTPS--> notifier
```

| Part | AWS resource | Protected by |
|---|---|---|
| Load balancer | Application Load Balancer | The one thing on the internet |
| Web frontend | ECS service on Fargate | No public IP, reached through the load balancer |
| API backend | ECS service on Fargate | No public IP, behind an internal load balancer |
| Database | RDS for PostgreSQL | Not publicly accessible, encrypted, TLS required |
| File storage | Two S3 buckets | Public access blocked, encrypted, TLS required by policy |
| Upload processor | Lambda function | No function URL |
| Notification sender | ECS service on Fargate | No public IP, behind the internal load balancer |

There is no application code: the containers use a placeholder image and the function's source archive is
not included. The configuration has been planned, never applied, so whether it works when deployed has not
been tried. An apply would at least need:

- an image that serves HTTPS on port 8443, or the load balancer's health checks fail;
- `worker.zip` in the source bucket before the function can be created;
- two ACM certificates, the internal one covering `api.shop.internal` and `notifier.shop.internal`, in
  `TF_VAR_public_certificate_arn` and `TF_VAR_internal_certificate_arn`. A public certificate authority will
  not issue one for `.internal` names: use AWS Private CA or an imported certificate, and have the web and API
  containers trust it.

Nothing triggers the function from uploads; add that with your code.

## Check it against the design

You need [OpenTofu](https://opentofu.org) (or Terraform, with the same commands). A plan of this folder needs
no AWS account. From this folder:

```bash
export TF_VAR_offline=true AWS_ACCESS_KEY_ID=not-a-real-key AWS_SECRET_ACCESS_KEY=not-a-real-secret
tofu init
tofu plan -out=tfplan
tofu show -json tfplan > plan.json
node ../../tenet/bin/tenet.mjs compare design.tenet.yaml --tfshow plan.json
```

For your own account, leave those three out and sign in as you normally do. `tfplan` and `plan.json` can hold
sensitive values; Git ignores them here.

Expect only "not verified" warnings:

- the NAT gateway's Elastic IP, a type SEC-EXPOSE-01 does not check;
- the security groups, whose rules are separate resources: SEC-PORT-01 reads those, and cannot tell an empty
  group from one with inline rules not yet known;
- TLS to the database and the buckets: the parameter group is checked, but the plan does not show what the
  instance ends up enforcing, and the bucket policies are written with `jsonencode`, which cannot be read until
  the buckets exist;
- the connections into the load balancer, containers and function, where SEC-TLS-01 has nothing to read.
  The listeners' HTTPS settings are **not** checked.

## Break it on purpose

Change one line, plan again and compare. Each was reported on an offline plan on 2026-12-26 (OpenTofu 1.13.13,
aws 6):

| Change in `main.tf` | Reported by |
|---|---|
| `internal = false` on the internal load balancer | SEC-EXPOSE-01 |
| `assign_public_ip = true` on the notifier | SEC-EXPOSE-01 |
| add an `aws_lambda_function_url` with `authorization_type = "NONE"` for the worker | SEC-EXPOSE-01 |
| `publicly_accessible = true` on the database | SEC-DATA-01 |
| `storage_encrypted = false` on the database | SEC-DATA-01 |
| `block_public_policy = false` on the buckets | SEC-DATA-01 |
| `value = "0"` for `rds.force_ssl` | SEC-TLS-01 |
| an ingress rule for port 22 from `0.0.0.0/0` on the `db` group | SEC-PORT-01 (2026-12-27) |

## What is not checked

What the load balancers forward to, their certificates, subnets and routes,
which sources a security group trusts short of the whole internet,
IAM, how secrets are stored, and what connects to what.
