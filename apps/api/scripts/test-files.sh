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
#   serial files all in shard 1. A shard dealt no file passes, but only when the
#   whole deal checks out (every file dealt once, every step exited 0); a
#   failed deal and an empty list fail. Each shard computes the deal on its own, so it must not depend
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

# The planner fails closed: a step that errors (a sort I/O error, a full disk)
# or loses lines must fail the run. Unchecked, it read as a shard dealt nothing
# (or a batch of no files) and passed without running a test.
die() { echo "::error::test-files.sh: $*"; exit 1; }
lines() { wc -l < "$1" | tr -d ' '; }
# grep that may select nothing (status 1) but must not fail (status 2).
pick() { grep "$@"; [ $? -le 1 ]; }
same_count() { # <file> <reference> <what>
  local got want; got=$(lines "$1") want=$(lines "$2")
  [ "$got" -eq "$want" ] || die "$3 has $got of $want file(s)"
}
# $list's non-serial files, weighed and longest first, into ordered.tsv.
order() {
  pick -vxF -f "$logdir/serial.txt" "$list" > "$logdir/nonserial.txt" || die "listing the non-serial files failed"
  weigh < "$logdir/nonserial.txt" > "$logdir/ordered.tsv" || die "ordering the files longest first failed"
  same_count "$logdir/ordered.tsv" "$logdir/nonserial.txt" "the longest-first order"
}

mkdir -p "$logdir/slots"
list="$logdir/files.txt"
grep -v '^[[:space:]]*$' > "$list" || true
n=$(wc -l < "$list" | tr -d ' ')
[ "$n" -gt 0 ] || { echo "::error::test-files.sh received no test files — a glob or rename slipped"; exit 1; }
: > "$logdir/failed.txt"
rm -f "$logdir"/*.done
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
  order
  # The whole deal, "<shard>\t<path>" for every non-serial file, so this shard
  # can tell "dealt nothing" from "the deal broke".
  awk -F '\t' -v k="$shards" -v j="$slots" '{
      best = 0
      for (s = 1; s < k * j; s++) if (load[s] < load[best]) best = s
      load[best] += $2
      print int(best / j) + 1 "\t" $3
    }' "$logdir/ordered.tsv" > "$logdir/deal.tsv" || die "dealing the files to shards failed"
  same_count "$logdir/deal.tsv" "$logdir/nonserial.txt" "the deal"
  awk -F '\t' -v me="$shard" '$1 == me { print $2 }' "$logdir/deal.tsv" > "$logdir/shard.txt" ||
    die "reading shard $shard out of the deal failed"
  if [ "$shard" -eq 1 ]; then
    pick -xF -f "$logdir/serial.txt" "$list" >> "$logdir/shard.txt" || die "adding the serial files to shard 1 failed"
  fi
  pick -xF -f "$logdir/shard.txt" "$list" > "$logdir/files-shard.txt" || die "selecting shard $shard's files failed"
  mv "$logdir/files-shard.txt" "$list" || die "replacing the list with shard $shard's files failed"
  shard_note=" (shard $shard of $shards, of $n; deal $deal_id)"
  others=$(lines "$logdir/deal.tsv")
  n=$(lines "$list")
  # Empty only because the checked deal gave every file to the other shards.
  if [ "$n" -eq 0 ]; then
    [ ! -s "$logdir/shard.txt" ] || die "shard $shard was dealt $(lines "$logdir/shard.txt") file(s) but selected none of them"
    echo "shard $shard of $shards: no files dealt to it; $others file(s) dealt to the other shard(s)"; exit 0
  fi
fi
order
cut -f3 "$logdir/ordered.tsv" > "$logdir/parallel.txt" || die "listing the parallel batch failed"
pick -xF -f "$logdir/serial.txt" "$list" > "$logdir/serial-present.txt" || die "listing the serial files failed"
[ $(( $(lines "$logdir/parallel.txt") + $(lines "$logdir/serial-present.txt") )) -eq "$n" ] ||
  die "the parallel batch and the serial files do not add up to the $n file(s) to run"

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
  rm -f "$dir/$name.done"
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
  # Written only once the result is recorded: a worker killed mid-file (OOM,
  # a signal) leaves a log but no marker, and must not read as a pass.
  : > "$dir/$name.done"
  [ -z "$slot" ] || rmdir "$dir/slots/$slot"
}
export -f run_one

echo "running $n test file(s)$shard_note, $jobs at a time$([ -s "$logdir/serial-present.txt" ] && echo ", then $(wc -l < "$logdir/serial-present.txt" | tr -d ' ') alone")"
start=$(date +%s)
tr '\n' '\0' < "$logdir/parallel.txt" | xargs -0 -r -P "$jobs" -n1 bash -c 'run_one "$1" "$2" "$3"' _ "$logdir" "$jobs"
batch_status=$?
while IFS= read -r f; do run_one "$logdir" 1 "$f"; done < "$logdir/serial-present.txt"

# One retry of the files that failed, when only a few did. A timing-sensitive
# file (a real Chromium, a port) failing once on a loaded runner cost the whole
# job a manual rerun: 2026-12-06, credentials.e2e, cdp-filter's certificate and
# startUrlGuardedSave each failed api-unit/api-int once and passed alone. A file
# that passes on its retry is a pass, reported as a ::warning:: with its first
# attempt's log kept beside the retry's; a file that fails twice fails. More than
# TEST_RETRY_MAX failures is a real break, not a flake: nothing is retried.
# TEST_RETRY_FAILED=0 turns the retry off.
: > "$logdir/flaky.txt"
retry_max=${TEST_RETRY_MAX:-5}
first_failed=$(wc -l < "$logdir/failed.txt" | tr -d ' ')
if [ "${TEST_RETRY_FAILED:-1}" != 0 ] && [ "$first_failed" -gt 0 ] && [ "$first_failed" -le "$retry_max" ] && [ "$batch_status" -eq 0 ]; then
  sort -u "$logdir/failed.txt" > "$logdir/retry.txt" || die "listing the files to retry failed"
  : > "$logdir/failed.txt"
  while IFS= read -r f; do
    name=$(printf %s "$f" | tr '/' '_')
    mv "$logdir/$name.log" "$logdir/$name.attempt1.log" 2>/dev/null || true
  done < "$logdir/retry.txt"
  echo "retrying $first_failed failed file(s) once"
  tr '\n' '\0' < "$logdir/retry.txt" | xargs -0 -r -P "$jobs" -n1 bash -c 'run_one "$1" "$2" "$3"' _ "$logdir" "$jobs"
  batch_status=$?
  pick -vxF -f "$logdir/failed.txt" "$logdir/retry.txt" > "$logdir/flaky.txt" || die "listing the files that passed on retry failed"
  while IFS= read -r f; do echo "::warning::flaky: $f failed, then passed on its retry (first attempt's log above its retry's)"; done < "$logdir/flaky.txt"
fi

echo "── full output, in file order ──"
while IFS= read -r f; do
  log="$logdir/$(printf %s "$f" | tr '/' '_').log"
  # A file with no log never started (xargs died, say), and one with a log but
  # no result marker died mid-run: both are failures, not passes.
  if [ ! -f "$log" ]; then
    echo "FAIL $f: never ran"; echo "$f" >> "$logdir/failed.txt"
  else
    attempt1="$logdir/$(printf %s "$f" | tr '/' '_').attempt1.log"
    [ ! -f "$attempt1" ] || { echo "── $f: first attempt (failed; retried below) ──"; cat "$attempt1"; echo "── $f: retry ──"; }
    cat "$log"
    [ -f "$logdir/$(printf %s "$f" | tr '/' '_').done" ] ||
      { echo "FAIL $f: did not finish (its worker died)"; echo "$f" >> "$logdir/failed.txt"; }
  fi
done < "$list"
[ "$batch_status" -eq 0 ] || echo "::error::test-files.sh: the parallel batch exited $batch_status"

failed=$(wc -l < "$logdir/failed.txt" | tr -d ' ')
flaky=$(wc -l < "$logdir/flaky.txt" | tr -d ' ')
echo "── $n file(s) in $(( $(date +%s) - start ))s, $jobs at a time: $failed failed$([ "$flaky" -eq 0 ] || echo ", $flaky passed on retry") ──"
if [ "$failed" -gt 0 ] || [ "$batch_status" -ne 0 ]; then
  sort "$logdir/failed.txt" | sed 's/^/  FAIL /'
  exit 1
fi
