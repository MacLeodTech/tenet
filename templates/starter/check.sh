#!/usr/bin/env bash
# One command for developers and CI: document valid? pattern met? repository obeys the controls?
#   ./check.sh                       uses architecture/architecture.json
#   TFSHOW=plan.json ./check.sh      also checks tf-attribute and tf-settings controls against `tofu show -json` output
#   STRICT=1 ./check.sh              also fails when a control check is not verified (there are no waivers here)
set -eu
cd "$(dirname "$0")"
strict=; [ "${STRICT:-}" != 1 ] || strict=--strict
# On Windows `python3` is often only the Microsoft Store's stand-in.
if [ -z "${PY:-}" ]; then
  for PY in python3 python py; do "$PY" -c "" >/dev/null 2>&1 && break; done
fi
CALM="${CALM:-calm}"; ARCH="${ARCH:-architecture/architecture.json}"
echo "== 1/3 calm validate (schema, pattern, control configs)"
"$CALM" validate -p governance/baseline.pattern.json -a "$ARCH" -u governance/url-map.json --strict -f pretty
echo "== 2/3 repository enforcement"
"$PY" -X utf8 -B tools/enforce.py --arch "$ARCH" --repo . ${COMPOSE:+--compose "$COMPOSE"} ${TFSHOW:+--tfshow "$TFSHOW"} $strict
echo "== 3/3 done: design and repository agree"
