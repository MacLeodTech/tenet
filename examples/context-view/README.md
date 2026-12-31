# Context view

A made-up bookshop, drawn as the one page a review board reads first: who uses it, what it talks to, and what is new
or going away.

```
node tenet/bin/tenet.mjs check examples/context-view/design.tenet.yaml --repo examples/context-view
```

- `design.context.svg` is the context view. The design asks for it with `context`.
- `design.zones.svg` shows where each part runs, environment by environment.

The check fails on purpose: staging reads the production database. The context view shows staging and production as
one box, so it outlines that box in red and counts the error.

See [the context view](../../docs/15-yaml-and-preview.md#the-context-view).
