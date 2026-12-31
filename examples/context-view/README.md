# Context view

A made-up bookshop, drawn as the one page a review board reads first: who uses it, what it talks to, and what is new
or going away.

```
node tenet/bin/tenet.mjs check examples/context-view/design.tenet.yaml --repo examples/context-view
```

- `design.context.svg` is the context view. The design asks for it with `context`.
- `design.zones.svg` shows where each part runs, environment by environment.
- `design.flow.<journey>.svg`, `design.flow-steps.<journey>.svg` and `design.flow-zones.<journey>.svg` draw each of
  the two journeys under `flows` in the three styles.
- `design.flows.md` lists the journeys step by step, and the connections no journey explains.

The check fails on purpose: staging reads the production database. The context view shows staging and production as
one box, so it outlines that box in red and counts the error. The journey "Testing against live data" takes that
connection, so its second step shows as failed.

See [the context view](../../docs/15-yaml-and-preview.md#the-context-view) and
[journeys](../../docs/15-yaml-and-preview.md#journeys).
