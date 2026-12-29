#!/usr/bin/env bash
# Rebuild vendor/calm-diagram.mjs from a pinned upstream commit. Needs git and `npm install` in tenet/.
#   tenet/build-renderer.sh           clones from GitHub
#   UPSTREAM=/path/to/clone tenet/build-renderer.sh
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
COMMIT=082e7fb18717170c0cb4fda1009e4b5fdb2dd1b1
UPSTREAM="${UPSTREAM:-https://github.com/finos/architecture-as-code.git}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
git clone --quiet --no-checkout "$UPSTREAM" "$TMP/src"
git -C "$TMP/src" checkout --quiet "$COMMIT"
"$HERE/node_modules/.bin/esbuild" "$TMP/src/calm-diagram/src/render/index.ts" \
  --bundle --format=esm --platform=node --external:elkjs \
  --banner:js="// Built from finos/architecture-as-code $COMMIT (calm-diagram). Apache-2.0, see LICENSE and NOTICE. Do not edit." \
  --outfile="$HERE/vendor/calm-diagram.mjs" --log-level=warning
cp "$TMP/src/LICENSE" "$TMP/src/NOTICE" "$HERE/vendor/"
