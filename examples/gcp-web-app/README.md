# A web application on Google Cloud

A generic application in Terraform (`main.tf`) and its approved design (`design.tenet.yaml`). It is the
[Azure example](../azure-web-app/README.md) again on Google Cloud.

```
customer --HTTPS--> web --HTTPS--> API --TLS--> database (private)
                                    |--HTTPS--> file storage <--HTTPS-- worker (function)
                                    |--HTTPS--> worker
                                    |--HTTPS--> notifier
```

| Part | Google Cloud resource | Protected by |
|---|---|---|
| Web frontend | Cloud Run service | The one service anyone may call |
| API backend | Cloud Run service | Internal ingress |
| Database | Cloud SQL for PostgreSQL | Private address only, TLS required |
| File storage | Two Cloud Storage buckets | Public access prevented |
| Upload processor | Cloud Function (2nd gen) | Internal ingress |
| Notification sender | Cloud Run service | Internal ingress |

Each caller has its own service account and is granted only what it calls or reads. Internal ingress limits
where a call comes from; IAM still asks who is calling, so your code has to send an ID token.

There is no application code: the services run a placeholder image and the function's source archive is not
included. The configuration has been planned, never applied, so whether it works when deployed has not been
tried. An apply would at least need `worker.zip` in the source bucket before the function can be created, and
these APIs enabled in the project: Compute Engine, Service Networking, Cloud SQL Admin, IAM, Cloud Run,
Cloud Functions and Cloud Build.

## Check it against the design

You need [OpenTofu](https://opentofu.org) (or Terraform, with the same commands). A plan of this folder needs no
Google Cloud account: any text works as the token. From this folder:

```bash
export GOOGLE_OAUTH_ACCESS_TOKEN=not-a-real-token
tofu init
tofu plan -out=tfplan
tofu show -json tfplan > plan.json
node ../../tenet/bin/tenet.mjs compare design.tenet.yaml --tfshow plan.json
```

For your own project, sign in with `gcloud auth application-default login` and set `TF_VAR_project` instead.
`tfplan` and `plan.json` hold passwords in clear text; Git ignores them here.

Expect four "no listed data store" warnings, on the connections into Cloud Run and the function. Google serves
those over HTTPS and there is no setting in the plan to check, so encryption in transit is not verified for them.

## Break it on purpose

Change one line, plan again and compare. Each was reported on an offline plan on 2026-12-26 (OpenTofu 1.13.13,
google 8):

| Change in `main.tf` | Reported by |
|---|---|
| `ingress = "INGRESS_TRAFFIC_ALL"` on the API | the design, and SEC-EXPOSE-01 |
| remove `ingress` from the notifier (the default is all traffic) | SEC-EXPOSE-01 |
| `ingress_settings = "ALLOW_ALL"` on the function | SEC-EXPOSE-01 |
| add a firewall rule for port 22 from `0.0.0.0/0` | SEC-PORT-01 (2026-12-27) |
| `ssl_mode = "ALLOW_UNENCRYPTED_AND_ENCRYPTED"` on the database | SEC-TLS-01 |
| `ipv4_enabled = true` on the database | SEC-DATA-01 |
| `public_access_prevention = "inherited"` on the files bucket | the design, and SEC-DATA-01 |

## What is not checked

The network (subnets, peering, firewall rules beyond database and admin ports open to the internet), who IAM lets call a service, load balancers, how the password is
stored, and what connects to what.
