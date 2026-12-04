#!/usr/bin/env bash
# Run `bun test` once PER FILE, several files at a time, then print every
# file's output in file order.
#
#   find … | sort | scripts/test-files.sh <log-dir> [jobs]
#
# One process per file is load-bearing: bun's mock.module is process-global and
# leaks across files in one run (see the api-unit job in tests.yml). Running
# those processes side by side keeps that isolation and only stops them waiting
# on each other.
#
# Output: one live `ok`/`FAIL` line per file as it finishes (a hung file stays
# visible), then each file's full output in input order, so the log reads like
# the serial run did. Exits 1 if any file failed or the list was empty.
#
# jobs: argument, else TEST_JOBS, else the CPU count.
#
# TEST_SLOT_DATABASE_URL (a URL containing the literal `{slot}`): every running
#   file gets DATABASE_URL with `{slot}` replaced by a number 1..jobs that no
#   other running file holds. It must be paired with the template opt-in below;
#   a slot URL alone fails closed rather than reusing another file's rows.
#
# TEST_DATABASE_TEMPLATE_URL: explicitly opt in to a fresh clone BEFORE EACH
#   FILE, while holding its slot lease (at most four workers). This must name a
#   pristine, migrated platinum_test[_suffix] database; the slot URL must use
#   the same connection/auth/options and name <template>_w{slot}, slots 1..4.
#   Missing settings or reset failure fail the file without starting its test.
#
# TEST_SERIAL_FILES (whitespace-separated paths): files whose subject is shared
#   by every process on the machine, so no per-worker copy can isolate them (the
#   kernel's port space, say). They run after the parallel batch, one at a time.
#
# TEST_COVERAGE_DIR: every file also writes an lcov report to
#   <dir>/<file path with / as _>/lcov.info, one directory per file, so
#   concurrent files never write the same report (tests.yml merges them for a
#   pull request's coverage comment, quality.yml's api-coverage nightly).
#
# TEST_DURATIONS (default scripts/test-durations.txt, empty to turn it off):
#   "<seconds> <path>" per file. The parallel batch starts the longest files
#   first, so the run does not end on one long file while the other slots sit
#   idle; files it does not list start before all of them. Output order is
#   unchanged.
#
# TEST_SHARD=<i>/<n>: run only shard i of n. Files are dealt longest first to
#   the least loaded of n×TEST_SHARD_SLOTS slots (TEST_DURATIONS), so each shard
#   gets about 1/n of the time; every file lands in exactly one shard, and the
#   serial files all in shard 1. A shard dealt no file passes; an empty list
#   still fails. Each shard computes the deal on its own, so it must not depend
#   on anything that can differ between shard runners: TEST_SHARD_SLOTS (default
#   4) is fixed, never the runner's job count. With n×jobs, a 2-vCPU shard beside
#   a 4-vCPU one dealt a different split and 197 of 764 api-int files ran in no
#   shard.
set -uo pipefail

logdir="${1:?usage: test-files.sh <log-dir> [jobs] < file-list}"
jobs="${2:-${TEST_JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)}}"
[ "$jobs" -ge 1 ] 2>/dev/null || jobs=1
test_database_isolation=0
if [ "${TEST_DATABASE_TEMPLATE_URL+x}" = x ] || [ "${TEST_SLOT_DATABASE_URL+x}" = x ]; then
  test_database_isolation=1
  [ "$jobs" -le 4 ] || jobs=4
fi
scriptdir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
test_database_reset_script="$scriptdir/test-database-reset.ts"
export test_database_reset_script test_database_isolation
durations="${TEST_DURATIONS-$scriptdir/test-durations.txt}"

# stdin: file paths. stdout: "<sort key>\t<seconds>\t<path>", longest first;
# a file the hints do not name sorts first and weighs 5 s. Ties keep input order.
weigh() {
  awk -v hints="$durations" 'BEGIN {
      OFS = "\t"
      if (hints != "") while ((getline l < hints) > 0) if (l !~ /^#/ && split(l, a, " ") == 2) d[a[2]] = a[1] + 0
    }
    { if ($0 in d) print d[$0], d[$0], $0; else print 999999999, 5, $0 }' |
    sort -s -t "$(printf '\t')" -k1,1nr
}

mkdir -p "$logdir/slots"
list="$logdir/files.txt"
grep -v '^[[:space:]]*$' > "$list" || true
n=$(wc -l < "$list" | tr -d ' ')
[ "$n" -gt 0 ] || { echo "::error::test-files.sh received no test files — a glob or rename slipped"; exit 1; }
: > "$logdir/failed.txt"
printf '%s\n' ${TEST_SERIAL_FILES:-} > "$logdir/serial.txt"
shard_note=""
if [ -n "${TEST_SHARD:-}" ]; then
  shard="${TEST_SHARD%/*}" shards="${TEST_SHARD#*/}" slots="${TEST_SHARD_SLOTS:-4}"
  { [[ "$TEST_SHARD" =~ ^[0-9]+/[0-9]+$ ]] && [ "$shards" -ge 1 ] && [ "$shard" -ge 1 ] && [ "$shard" -le "$shards" ]; } 2>/dev/null ||
    { echo "::error::TEST_SHARD must be <i>/<n> with 1 <= i <= n, got '$TEST_SHARD'"; exit 1; }
  [[ "$slots" =~ ^[1-9][0-9]*$ ]] || { echo "::error::TEST_SHARD_SLOTS must be a positive integer, got '$slots'"; exit 1; }
  # Every shard of one run must print the same deal id (its inputs: the whole
  # list, the hints, the serial files and the slot count).
  deal_id="$(cat "$list" "$logdir/serial.txt" ${durations:+"$durations"} 2>/dev/null | cksum | cut -d' ' -f1)-$shards-$slots"
  grep -vxF -f "$logdir/serial.txt" "$list" | weigh |
    awk -F '\t' -v k="$shards" -v j="$slots" -v me="$shard" '{
      best = 0
      for (s = 1; s < k * j; s++) if (load[s] < load[best]) best = s
      load[best] += $2
      if (int(best / j) + 1 == me) print $3
    }' > "$logdir/shard.txt"
  [ "$shard" -ne 1 ] || grep -xF -f "$logdir/serial.txt" "$list" >> "$logdir/shard.txt"
  grep -xF -f "$logdir/shard.txt" "$list" > "$logdir/files-shard.txt" || true
  mv "$logdir/files-shard.txt" "$list"
  shard_note=" (shard $shard of $shards, of $n; deal $deal_id)"
  n=$(wc -l < "$list" | tr -d ' ')
  [ "$n" -gt 0 ] || { echo "shard $shard of $shards: no files dealt to it"; exit 0; }
fi
grep -vxF -f "$logdir/serial.txt" "$list" | weigh | cut -f3 > "$logdir/parallel.txt" || true
grep -xF -f "$logdir/serial.txt" "$list" > "$logdir/serial-present.txt" || true

# One file: claim a database slot if asked to, run it, keep its output in its
# own log, record a failure. Exported so xargs' bash workers can call it.
run_one() {
  local dir="$1" jobs="$2" f="$3" slot="" t0 reset_ok=1 cov=()
  local name; name=$(printf %s "$f" | tr '/' '_')
  local log="$dir/$name.log"
  if [ -n "${TEST_SLOT_DATABASE_URL:-}" ]; then
    # At most $jobs files run at once, so a free slot exists; mkdir is the claim.
    while [ -z "$slot" ]; do
      for s in $(seq 1 "$jobs"); do
        if mkdir "$dir/slots/$s" 2>/dev/null; then slot=$s; break; fi
      done
      [ -n "$slot" ] || sleep 0.1
    done
  fi
  # Only a slotted run overrides DATABASE_URL: an unset one must stay unset
  # (db/client.ts falls back on `??`, which an empty string would defeat).
  [ -z "$slot" ] || export DATABASE_URL="${TEST_SLOT_DATABASE_URL//\{slot\}/$slot}"
  [ -z "${TEST_COVERAGE_DIR:-}" ] || cov=(--coverage --coverage-reporter=lcov "--coverage-dir=$TEST_COVERAGE_DIR/$name")
  t0=$(date +%s)
  : > "$log"
  if [ "$test_database_isolation" -eq 1 ]; then
    if [ -z "$slot" ]; then
      echo "[test-database-reset] TEST_SLOT_DATABASE_URL is required for template isolation." >> "$log"
      reset_ok=0
    elif ! bun --no-env-file "$test_database_reset_script" >> "$log" 2>&1; then
      reset_ok=0
    fi
  fi
  if [ "$reset_ok" -eq 1 ] && bun --no-env-file test ${cov[@]+"${cov[@]}"} "$f" >> "$log" 2>&1; then
    echo "ok   $f ($(( $(date +%s) - t0 ))s)"
  else
    echo "FAIL $f ($(( $(date +%s) - t0 ))s)"
    echo "$f" >> "$dir/failed.txt"
  fi
  [ -z "$slot" ] || rmdir "$dir/slots/$slot"
}
export -f run_one

echo "running $n test file(s)$shard_note, $jobs at a time$([ -s "$logdir/serial-present.txt" ] && echo ", then $(wc -l < "$logdir/serial-present.txt" | tr -d ' ') alone")"
start=$(date +%s)
tr '\n' '\0' < "$logdir/parallel.txt" | xargs -0 -r -P "$jobs" -n1 bash -c 'run_one "$1" "$2" "$3"' _ "$logdir" "$jobs"
while IFS= read -r f; do run_one "$logdir" 1 "$f"; done < "$logdir/serial-present.txt"

echo "── full output, in file order ──"
while IFS= read -r f; do
  cat "$logdir/$(printf %s "$f" | tr '/' '_').log"
done < "$list"

failed=$(wc -l < "$logdir/failed.txt" | tr -d ' ')
echo "── $n file(s) in $(( $(date +%s) - start ))s, $jobs at a time: $failed failed ──"
if [ "$failed" -gt 0 ]; then
  sort "$logdir/failed.txt" | sed 's/^/  FAIL /'
  exit 1
fi
