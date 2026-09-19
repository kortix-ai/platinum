#!/usr/bin/env bash
# tests/run-all.sh — every unit test in the harness. Contacts no host, generates no load.
#
#   BUN=/path/to/bun ./tests/run-all.sh

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
BUN="${BUN:-bun}"

FAILED=0
section() { echo; echo "============================================================"; echo "== $1"; echo "============================================================"; }

section "shell gates (resync guard, runid, prefix ownership, buckets, floors, hosts)"
bash "$HERE/shell-tests.sh" || FAILED=1

section "report generator (rung-mismatch refusal, NOT MEASURED propagation)"
if command -v "$BUN" >/dev/null 2>&1; then
  ( cd "$ROOT" && "$BUN" test report/ ) || FAILED=1
else
  echo "SKIP: bun not on PATH (set BUN=/path/to/bun)"
  FAILED=1
fi

section "fsload (rung labelling, path confinement, percentiles)"
if command -v go >/dev/null 2>&1; then
  ( cd "$ROOT" && go test ./fsload/ ) || FAILED=1
else
  echo "SKIP: go not on PATH"
  FAILED=1
fi

section "correctness (documented-contract assertions)"
if command -v go >/dev/null 2>&1; then
  ( cd "$ROOT" && go test ./correctness/ ) || FAILED=1
else
  echo "SKIP: go not on PATH"
  FAILED=1
fi

section "dry-run entry point"
( cd "$ROOT" && BUN="$BUN" bash run.sh --runid selftest-dry --dry-run --config local-xfs --workload api-files --concurrency 1 >/dev/null ) \
  && echo "ok   - run.sh --dry-run completed end to end" \
  || { echo "FAIL - run.sh --dry-run"; FAILED=1; }

echo
if [ "$FAILED" -eq 0 ]; then
  echo "ALL UNIT TESTS PASSED"
else
  echo "UNIT TESTS FAILED"
fi
exit "$FAILED"
