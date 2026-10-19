#!/bin/bash
# A SKIP IS NOT A PASS — and the exit code has to say so.
#
# On 2026-09-05 OrbStack restarted in the middle of a sweep; docker was gone for
# a minute; the bindings runner skipped r2, boot and e2e and exited 0 after one
# second. The heartbeat loop that reads that exit code recorded a clean run of
# everything. This guard drives the real runner with a `docker` that is down and
# a storage endpoint nobody listens on, so the Docker suites and r2 skip, and
# claims the exit code is 2 — and 0 only when the caller opted in.
set -u
cd "$(dirname "$0")/../celld/bindings"

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
# docker is "not running": every docker invocation fails.
printf '#!/bin/sh\nexit 1\n' > "$TMP/docker"; chmod +x "$TMP/docker"
# env.sh may derive S3 settings from docker; point r2 at a port nobody serves.
export S3_ENDPOINT="http://127.0.0.1:1" CELLD_IMAGE="pt-celld:guard-does-not-exist"

fail=0
run_runner() {  # $1 = label; retain the runner output and its exit code
  PATH="$TMP:$PATH" bash test/all.sh > "$TMP/$1.out" 2>&1; echo $? > "$TMP/$1.rc"
}

# CI deletes its guest after the job. A three-line tail loses the failed suite
# and its assertion, so print this invocation's summary and failed suite logs.
show_failure() {
  cat "$TMP/$1.out"
  for suite in wrangler kv queue cache html runtime; do
    if grep -qE "^  ${suite}  (FAILED|INCOMPLETE|TIMED OUT)" "$TMP/$1.out"; then
      printf '\n=== %s failure details ===\n' "$suite"
      cat "/tmp/binding-${suite}.log"
    fi
  done
}

run_runner default
rc=$(cat "$TMP/default.rc")
if grep -q "SKIPPED" "$TMP/default.out"; then
  echo "  PASS the runner skipped suites with docker down ($(grep -c SKIPPED "$TMP/default.out") skipped)"
else
  echo "  FAIL the runner skipped nothing with docker down — this guard's premise is gone"; show_failure default; fail=1
fi
if [ "$rc" = "2" ]; then
  echo "  PASS a run with skipped suites exits 2, not 0"
else
  echo "  FAIL a run with skipped suites exited $rc — a heartbeat reading the code sees a clean run"; show_failure default; fail=1
fi
if grep -q "a skip is not a pass" "$TMP/default.out"; then
  echo "  PASS …and says why, naming the opt-in"
else
  echo "  FAIL the summary does not say a skip is not a pass"; fail=1
fi

BINDINGS_ALLOW_SKIPS=1 run_runner allowed
rc2=$(cat "$TMP/allowed.rc")
if [ "$rc2" = "0" ]; then
  echo "  PASS BINDINGS_ALLOW_SKIPS=1 makes the same run exit 0 — the laptop without docker keeps working"
else
  echo "  FAIL BINDINGS_ALLOW_SKIPS=1 exited $rc2, want 0"; show_failure allowed; fail=1
fi
if grep -qE "^\s+(wrangler|kv|queue)\s+[0-9]+ ok" "$TMP/allowed.out"; then
  echo "  PASS the node suites still ran and passed in both modes"
else
  echo "  FAIL the node suites did not run"; fail=1
fi
exit $fail
