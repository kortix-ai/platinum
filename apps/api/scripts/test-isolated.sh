#!/usr/bin/env bash
# Run the api test suite so the result can be TRUSTED.
#
# THE PROBLEM
# `bun test src/` loads every test file into ONE process, and module-level state
# leaks across files. Two mechanisms, both silent:
#
#   1. mock.module() is PROCESS-GLOBAL. 49 files mock './db/client', each with a
#      different stub. The last one loaded wins, so a file's carefully-built fake
#      is silently replaced by another file's — and any INTEGRATION test that
#      imports the real client afterwards gets `url: ''` and fails with
#      ECONNREFUSED 127.0.0.1:5432 (the default port, not the configured one).
#
#   2. Modules that read process.env AT IMPORT TIME (sandboxProxy's SBX_DOMAIN,
#      for example) capture whatever the first importer happened to set.
#
# Measured on 2026-08-04:
#
#   all 202 files in one process   2333 pass / 343 fail
#   153 non-mocking files          1965 pass /  49 fail
#   49 mocking files together       704 pass /  87 fail
#   49 mocking files, one each      704 pass /   0 fail
#
# So 207 of the 343 failures were pure cross-contamination and another 87 were
# the mocking files poisoning each other. A suite that cries wolf on 294 tests
# is a suite nobody reads — which is how a real regression ships unnoticed.
#
# THE FIX
# Group the files by whether they install a global mock, and give the mockers a
# process each. No test is skipped and no assertion is weakened; the only change
# is process boundaries.
set -uo pipefail
cd "$(dirname "$0")/.."

MOCK_LIST=$(mktemp); ALL_LIST=$(mktemp); PLAIN_LIST=$(mktemp); MOCK_RAW=$(mktemp)
trap 'rm -f "$MOCK_LIST" "$ALL_LIST" "$PLAIN_LIST" "$MOCK_RAW"' EXIT

# A file "poisons" the process if it installs ANY module mock. Narrowing this to
# just ./db/client was not enough: a mock of './regions' in one file silently
# replaced the real module for another file's import, which is exactly how
# preview-url-region.test.ts kept failing in-group while passing alone. Any
# mock.module() call is global, so any file that makes one gets its own process.
#
# DISCOVERY IS RESTRICTED TO THE TEST FILES THEMSELVES. The grep used to scan
# all of src/, so a PRODUCTION source file whose *comment* happens to contain
# the text mock.module() was handed to `bun test` as a target. src/api/admin.ts
# did exactly that, and Bun dutifully loaded a route module as a test file.
# Intersecting with the test list makes group B a subset of the real tests by
# construction, so no future comment can add a target no matter how it is
# worded.
find src -name '*.test.ts' | sort > "$ALL_LIST"
grep -rln "mock\.module(" src 2>/dev/null | sort > "$MOCK_RAW"
comm -12 "$ALL_LIST" "$MOCK_RAW" > "$MOCK_LIST"
comm -23 "$ALL_LIST" "$MOCK_LIST" > "$PLAIN_LIST"

# A + B must be exactly the test files. If this ever drifts the suite is either
# skipping tests or inventing targets, and both look green today.
n_all=$(wc -l < "$ALL_LIST"); n_mock=$(wc -l < "$MOCK_LIST"); n_plain=$(wc -l < "$PLAIN_LIST")
if [ $((n_mock + n_plain)) -ne "$n_all" ]; then
  echo "test-isolated: partition is wrong (plain=$n_plain + mock=$n_mock != all=$n_all)" >&2
  exit 1
fi

echo "── group A: $(wc -l < "$PLAIN_LIST" | tr -d ' ') files with NO global mock (one process)"
A_OUT=$(bun test $(tr '\n' ' ' < "$PLAIN_LIST") 2>&1)
A_STATUS=$?
A_PASS=$(echo "$A_OUT" | grep -oE '^ [0-9]+ pass' | grep -oE '[0-9]+' | tail -1)
A_FAIL=$(echo "$A_OUT" | grep -oE '^ [0-9]+ fail' | grep -oE '[0-9]+' | tail -1)
if [ "$A_STATUS" -ne 0 ] && [ "${A_FAIL:-0}" -eq 0 ]; then
  # A crashed/killed runner has no Bun summary. Treating the missing counters
  # as zero used to make that process look green, silently skipping hundreds
  # of tests. Preserve a bounded diagnostic and make the crash gate CI.
  A_FAIL=1
  echo "   runner exited $A_STATUS without a failure summary"
  printf '%s\n' "$A_OUT" | tail -20
fi
echo "   pass=${A_PASS:-0} fail=${A_FAIL:-0}"

echo "── group B: $(wc -l < "$MOCK_LIST" | tr -d ' ') files that call mock.module (one process each)"
B_PASS=0; B_FAIL=0; B_FILES_FAILED=()
while read -r f; do
  [ -z "$f" ] && continue
  OUT=$(bun test "$f" 2>&1)
  status=$?
  p=$(echo "$OUT" | grep -oE '^ [0-9]+ pass' | grep -oE '[0-9]+' | tail -1)
  fl=$(echo "$OUT" | grep -oE '^ [0-9]+ fail' | grep -oE '[0-9]+' | tail -1)
  if [ "$status" -ne 0 ] && [ "${fl:-0}" -eq 0 ]; then
    fl=1
    echo "   $f: runner exited $status without a failure summary"
    printf '%s\n' "$OUT" | tail -20
  fi
  B_PASS=$((B_PASS + ${p:-0})); B_FAIL=$((B_FAIL + ${fl:-0}))
  [ "${fl:-0}" -gt 0 ] && B_FILES_FAILED+=("$f (${fl})")
done < "$MOCK_LIST"
echo "   pass=$B_PASS fail=$B_FAIL"

echo
echo "════════════════════════════════════════════"
echo "  TOTAL  pass=$((${A_PASS:-0} + B_PASS))  fail=$((${A_FAIL:-0} + B_FAIL))"
echo "════════════════════════════════════════════"
if [ ${#B_FILES_FAILED[@]} -gt 0 ]; then
  echo "  isolated files still failing:"
  printf '    %s\n' "${B_FILES_FAILED[@]}"
fi
# Non-zero exit when anything failed, so CI can gate on this.
[ $(( ${A_FAIL:-0} + B_FAIL )) -eq 0 ]
