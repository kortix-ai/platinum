#!/usr/bin/env bash
# Every binding suite. KV and Queues need nothing; R2 needs a real S3, because
# a SigV4 signature that is wrong by one character is a 403 with no explanation
# and no mock would ever tell you.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"   # resolved before any cd: `infra/celld/bindings/test/all.sh` from the repo root sourced a relative env.sh and died (sweep 62, 2026-09-05)
cd "$(dirname "$0")/.."
FAILED=0
RESULTS=()


# WHAT TREE WAS THIS RESULT ABOUT?
#
# Twice in one session I started a sweep in the background and then edited a
# test file while it ran. Both times a suite reported a failure that had nothing
# to do with the code — it had been rewritten underneath the run — and both
# times I worked that out afterwards, from the shape of the error.
#
# A result is only meaningful about the tree it ran against. This hashes the
# sources and suites at the start and again at the end: if they differ the run
# is NOT ATTRIBUTABLE and says so, rather than leaving a green or red summary
# that means nothing.
#
# Deliberately not everything. wrangler.json is rewritten by the suites
# themselves, and dist/ is rebuilt — hashing those would report drift on every
# clean run.
#
# Which is exactly what the first version did: the pattern was anchored at the
# top level, so test/fixture-app/.platinum-build — 15 generated files the e2e
# rebuilds every run — was hashed, and a clean bindings sweep declared itself
# NOT ATTRIBUTABLE. A guard that fires when nothing is wrong is a guard someone
# turns off, and I had written that sentence one commit before shipping it.
tree_hash() {
  find . -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.sh' -o -name '*.py' \) \
    -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/.platinum-build/*' \
    -not -path '*/.next/*' -not -path '*/fixture-app/*' 2>/dev/null \
    | sort | xargs shasum 2>/dev/null | shasum | cut -d' ' -f1
}
TREE_BEFORE=$(tree_hash)

run() {
  local name="$1"; shift
  local log="/tmp/binding-${name}.log"
  # The suite's own file, so the count it declares can be read back.
  local SUITE_FILE=""
  for a in "$@"; do case "$a" in *test/*.sh|*test/*.mjs) SUITE_FILE="$a" ;; esac; done
  # BOUNDED. A suite that hangs used to hang the whole sweep — measured
  # 2026-09-05: a queue-store mutant that recorded an attempt only after the
  # consumer returned made queue-logic's in-flight consumer hold two batches,
  # the suite never printed its tail, and nothing here would ever have said so.
  # SIGALRM ends it (exit 142) and that is a FAILED line, not a wait.
  local rc=0
  perl -e 'alarm shift; exec @ARGV' "${SUITE_TIMEOUT:-900}" "$@" >"$log" 2>&1 || rc=$?
  if [ "$rc" -eq 142 ]; then
    kept="/tmp/celld-failures/binding-${name}-$(date +%Y%m%d-%H%M%S).log"
    mkdir -p /tmp/celld-failures && cp "$log" "$kept" 2>/dev/null
    RESULTS+=("  ${name}  TIMED OUT after ${SUITE_TIMEOUT:-900}s — $(grep -cE '^  ok|PASS' "$log") claims ran, then nothing  [kept: ${kept}]")
    FAILED=$((FAILED + 1))
    return
  fi
  if [ "$rc" -eq 0 ]; then
    # THE COUNT THE SUITE ITSELF DECLARES.
    #
    # A suite's own tail check catches a section that ran and produced nothing.
    # It cannot catch an `exit 0` partway, because that skips the tail — proved
    # by making crash.sh stop after two claims: it exited 0, printed a clean
    # two-line run, and nothing said a word. This is the other half.
    local ran want
    ran=$(grep -cE '^  ok|PASS' "$log")
    # A comment prefix is allowed because a .mjs suite cannot carry a bare
    # assignment — under ESM's strict mode `EXPECTED_PASSES=67` at top level is
    # a ReferenceError. The seven .mjs suites declared nothing at all until this
    # accepted `// EXPECTED_PASSES=`, so an exit partway through any of them was
    # invisible; the anchored pattern silently matched none of them.
    want=$(grep -m1 -oE '^(//|#)? *EXPECTED_PASSES=[0-9]+' "${SUITE_FILE:-/dev/null}" 2>/dev/null | cut -d= -f2)
    if [ -n "$want" ] && [ "$ran" -ne "$want" ]; then
      RESULTS+=("  ${name}  INCOMPLETE: ${ran} of ${want} claims ran")
      FAILED=$((FAILED + 1))
      return
    fi
    RESULTS+=("  ${name}  ${ran} ok")
  else
    # Timestamped copy, because $log is overwritten by the next run and a rare
    # failure is undiagnosable by the time anyone reads the summary.
    kept="/tmp/celld-failures/binding-${name}-$(date +%Y%m%d-%H%M%S).log"
    mkdir -p /tmp/celld-failures && cp "$log" "$kept" 2>/dev/null
    RESULTS+=("  ${name}  FAILED: $(grep -E 'FAIL' "$log" | head -1 | sed 's/^ *//')  [kept: ${kept}]")
    FAILED=$((FAILED + 1))
  fi
}

echo
echo "  Platinum Workers bindings"
echo
run wrangler node test/wrangler-logic.mjs
run kv       node test/kv-logic.mjs
run queue    node test/queue-logic.mjs
run cache    node test/cache-logic.mjs
run html     node test/html-logic.mjs
run runtime  node test/runtime-logic.mjs

# R2 runs against the fleet's own MinIO. Skipped rather than failed when it is
# not up: a suite that cannot reach its dependency has not found a bug.
. "$HERE/env.sh"
# CLOCK SKEW BEFORE CREDENTIALS.
#
# SigV4 signs the request time, and S3 rejects a signature more than 900 seconds
# out with a 403 — which reads as "bad credentials". OrbStack's VM clock drifts
# from the host, typically after the Mac sleeps, and this suite then failed on
# an unrelated later claim ("get on a missing key is NULL") while the real cause
# was invisible. It took two cycles and a preserved log to find.
SKEW=0
if docker exec pt-minio date -u +%s >/dev/null 2>&1; then
  SKEW=$(( $(date -u +%s) - $(docker exec pt-minio date -u +%s 2>/dev/null || date -u +%s) ))
  SKEW=${SKEW#-}
fi
if [ "$SKEW" -gt 300 ]; then
  RESULTS+=("  r2  SKIPPED (clock skew ${SKEW}s between host and storage — restart OrbStack)")
elif [ -n "$SECRET" ] && curl -s -o /dev/null -m 2 "${S3_ENDPOINT:-http://127.0.0.1:19000}/minio/health/live"; then
  docker exec pt-minio mc alias set local http://127.0.0.1:9000 "${AWS_ACCESS_KEY_ID:-celldev}" "$SECRET" >/dev/null 2>&1 || true
  docker exec pt-minio mc mb local/r2test >/dev/null 2>&1 || true
  AWS_SECRET_ACCESS_KEY="$SECRET" run r2 node test/r2-logic.mjs
else
  RESULTS+=("  r2  SKIPPED (no S3 at ${S3_ENDPOINT:-http://127.0.0.1:19000})")
fi

# The end-to-end claim: a stock Cloudflare project, deployed to a real node.
# Skipped rather than failed when there is no celld to deploy to.
# The Docker suites boot their own celld node from CELLD_IMAGE (test/env.sh); the
# gate is the image, not a node somebody else left running.
# The entrypoint's supervisor runs in a plain alpine container (needs docker, not the image).
if docker info >/dev/null 2>&1; then
  run boot ./test/boot-supervise.sh
else
  RESULTS+=("  boot  SKIPPED (docker not running)")
fi
if docker image inspect "$CELLD_IMAGE" >/dev/null 2>&1; then
  run e2e ./test/e2e-wrangler.sh
  run durability ./test/e2e-durability.sh
else
  RESULTS+=("  e2e  SKIPPED (celld image $CELLD_IMAGE not built)")
fi

printf '%s\n' "${RESULTS[@]}"
echo
# A SKIP IS NOT A PASS. "every binding suite passed" while r2 was skipped for
# clock skew reads as a clean run of everything, and the one suite that did not
# run is the one most likely to be hiding something.
SKIPPED=$(printf '%s\n' "${RESULTS[@]}" | grep -c 'SKIPPED' || true)
TREE_AFTER=$(tree_hash)
if [ "$TREE_BEFORE" != "$TREE_AFTER" ]; then
  printf '\n  \033[31mNOT ATTRIBUTABLE\033[0m the sources or suites changed while this ran\n'
  printf '  %s -> %s\n' "$(echo "$TREE_BEFORE" | cut -c1-12)" "$(echo "$TREE_AFTER" | cut -c1-12)"
  printf '  Whatever it says above is about no particular version of this code.\n'
  exit 1
fi

if [ "$FAILED" -ne 0 ]; then
  echo "  ${FAILED} suite(s) failed"
  exit "$FAILED"
elif [ "$SKIPPED" -ne 0 ]; then
  # The sentence above already says a skip is not a pass; the EXIT CODE now says
  # it too. On 2026-09-05 OrbStack restarted mid-sweep, docker was gone for a
  # minute, r2/boot/e2e were skipped, and this exited 0 in one second — a
  # caller reading the code (a heartbeat loop, a CI step) saw a clean run of
  # everything. Exit 2 unless the caller says skips are expected here
  # (BINDINGS_ALLOW_SKIPS=1: a laptop with no docker, a CI lane without MinIO).
  echo "  every binding suite that RAN passed — ${SKIPPED} skipped, see above"
  if [ "${BINDINGS_ALLOW_SKIPS:-0}" = "1" ]; then exit 0; fi
  echo "  a skip is not a pass: exit 2 (set BINDINGS_ALLOW_SKIPS=1 if skips are expected here)"
  exit 2
else
  echo "  every binding suite passed."
fi
exit 0
