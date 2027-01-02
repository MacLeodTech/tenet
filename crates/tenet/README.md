# The Rust port

tenet is being rewritten from JavaScript (`tenet/`) and Python (`tools/`) into this one program, a part at
a time. **Nothing here is released yet:** the installed `tenet` is still the JavaScript and Python one, and
the documents in `docs/` describe that.

## What is ported

| Command | State |
|---|---|
| `validate` | Ported, compared with `calm validate` |
| `design` (hidden) | Reads designs, standards and blocks |
| `paths`, `add-control` | Ported |
| `enforce` | Repository files, Compose, `--tfshow` and `--kubernetes` |
| `drift` | Ported: Compose, `--terraform` and `--kubernetes` |
| `render`, `watch` | Ported, with the zone grid, context and journey pictures, the lists and `--views` |
| `check` | Ported, with accepted findings and waivers. Pipeline rules in the standards are not: a design that has them exits 2 |
| `compare` | Ported |

Not ported yet: `diff`, `rules`, `addresses`, `pipeline`, `discover`, `draft`, the scan commands, `lsp` and `doctor`.

The layout engine is `crates/elk`, a copy of `elkrs` (see its NOTICE).

## The rule for changes

The current tools are the reference. Improvements on their design are welcome, but nothing they refuse or
report may pass here, and a user's file is never read differently without saying so.

## Testing

```sh
cargo test --locked
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
```

`cargo test` replays recorded answers of the current tools. To compare with the tools themselves, which
needs `npm ci --prefix tenet` and Python with PyYAML and python-hcl2:

```sh
cargo build --release --examples && cargo build --release
python3 tests/compare/record_drift.py             # the Python tests of `drift --terraform`, replayed by cargo test
python3 tests/compare/record.py <empty folder>    # then:
node tests/compare/enforce.mjs <that folder>      # enforce and drift
node tests/compare/validate.mjs                   # validate
node tests/compare/design.mjs                     # designs, standards and blocks
node tests/compare/yaml.mjs                       # YAML reading
node tests/compare/draw.mjs                       # render: output, files and what the pictures show
node tests/compare/check.mjs                      # check and compare, the same way
node tests/compare/review.mjs                     # every file render, check, watch and --views leave
node tests/compare/record_review.mjs              # today's lists and pictures, replayed by cargo test
node tests/compare/record_accepted.mjs            # today's answers on accepted findings, replayed by cargo test
```
