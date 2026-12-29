# One block, used twice

`blocks/private-postgres.yaml` describes a private database once: the server, its private endpoint and the control it
must carry. `design.tenet.yaml` uses it for two databases.

```sh
node ../../tenet/bin/tenet.mjs check design.tenet.yaml --repo .
```

The run draws `design.svg`, where each use is a box holding the block's parts. There is no code or Terraform here, so
the control is reported as not verified.
