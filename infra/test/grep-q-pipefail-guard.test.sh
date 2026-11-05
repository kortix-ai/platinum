#!/usr/bin/env bash
# No infra test that runs under pipefail pipes a variable into grep -q.
#
# `printf '%s' "$out" | grep -q PATTERN` under `set -o pipefail` reads a HIT as
# a miss whenever the writer is still writing when grep -q exits at its first
# match: the writer gets EPIPE, pipefail makes the pipeline fail, and the test
# reports the text missing that it just found ("printf: write error: Broken
# pipe"). It went red on a real roll twice:
#   - prod deploy 41343922935 (2026-11-01), deploy-hosts-cp-only-paths;
#   - Dev host roll 42093368689 (2026-11-05, 9d65f2c63), verify-fleet-list
#     "a stale FLEET list still fails in the default mode".
# A host roll's blocking suite runs these files, so a flake here stops a roll.
# The fix is a here-string, which has no pipe: grep -q PATTERN <<<"$out".
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
hits=0
for f in "$here"/*.sh; do
  [ "$(basename "$f")" = "$(basename "$0")" ] && continue
  grep -q 'pipefail' "$f" || continue
  while IFS= read -r line; do
    printf '  FAIL %s:%s\n' "${f#"$here"/}" "$line"
    hits=$((hits + 1))
  done < <(grep -nE '(echo|printf)[^|]*"\$[A-Za-z_{][^|]*\|[[:space:]]*grep[[:space:]]+-[A-Za-z]*q' "$f" | cut -c1-160)
done
if [ "$hits" -gt 0 ]; then
  echo "grep-q-pipefail-guard: $hits pipe(s) into grep -q under pipefail; use grep -q PATTERN <<<\"\$var\""
  exit 1
fi
echo "grep-q-pipefail-guard: ok"
