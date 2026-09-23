#!/usr/bin/env bash
# Unit tests for the shell-side gates: the resync guard, the runid requirement,
# the teardown/prefix ownership check, and the bucket/free-space floors.
#
# No host is contacted. No load is generated.

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
FIX="$HERE/fixtures"

# shellcheck source=../lib/safety.sh
source "$ROOT/lib/safety.sh"
# shellcheck source=../lib/guards.sh
source "$ROOT/lib/guards.sh"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "ok   - $1"; }
nok()  { FAIL=$((FAIL+1)); echo "FAIL - $1"; }

# assert_ok <desc> <cmd...>   — command must succeed
assert_ok() { local d="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$d"; else nok "$d (expected success, got $?)"; fi; }
# assert_fail <desc> <cmd...> — command must refuse
assert_fail() { local d="$1"; shift; if "$@" >/dev/null 2>&1; then nok "$d (expected refusal, got success)"; else ok "$d"; fi; }
assert_eq() { local d="$1" want="$2" got="$3"; if [ "$want" = "$got" ]; then ok "$d"; else nok "$d (want '$want', got '$got')"; fi; }
assert_contains() { local d="$1" hay="$2" needle="$3"; case "$hay" in *"$needle"*) ok "$d";; *) nok "$d (missing '$needle')";; esac; }

echo "# resync guard"
assert_fail "clean mdstat is not a resync"            mdstat_resync_in_progress "$(cat "$FIX/mdstat-clean.txt")"
assert_ok   "resync in progress is detected"          mdstat_resync_in_progress "$(cat "$FIX/mdstat-resync.txt")"
assert_ok   "recovery in progress is detected"        mdstat_resync_in_progress "$(cat "$FIX/mdstat-recovery.txt")"
assert_ok   "a scrub (check=) is detected"            mdstat_resync_in_progress "$(cat "$FIX/mdstat-check.txt")"
assert_ok   "a DELAYED resync is detected"            mdstat_resync_in_progress "md1 : active raid1 sdb1[1] sda1[0]
      resync=DELAYED"
assert_ok   "degraded array is detected"              mdstat_degraded "$(cat "$FIX/mdstat-degraded.txt")"
assert_fail "clean array is not degraded"             mdstat_degraded "$(cat "$FIX/mdstat-clean.txt")"
assert_ok   "fio guard allows a clean array"          uvbench_fio_guard "$(cat "$FIX/mdstat-clean.txt")" midday-hot-storage
assert_fail "fio guard refuses during resync"         uvbench_fio_guard "$(cat "$FIX/mdstat-resync.txt")" midday-hot-storage
assert_fail "fio guard refuses a degraded array"      uvbench_fio_guard "$(cat "$FIX/mdstat-degraded.txt")" midday-hot-storage
GUARD_MSG="$(uvbench_fio_guard "$(cat "$FIX/mdstat-resync.txt")" midday-hot-storage 2>&1)"
assert_contains "fio refusal names the host"          "$GUARD_MSG" "midday-hot-storage"
assert_contains "fio refusal says why"                "$GUARD_MSG" "measures the resync, not the device"
assert_contains "fio refusal quotes the mdstat line"  "$GUARD_MSG" "resync = 11.4%"

echo "# runid requirement"
assert_fail "empty runid is refused"                  uvbench_validate_runid ""
assert_fail "runid with a slash is refused"           uvbench_validate_runid "a/b"
assert_fail "runid with a space is refused"           uvbench_validate_runid "my run"
assert_fail "runid that is too short is refused"      uvbench_validate_runid "ab"
assert_ok   "a well-formed runid is accepted"         uvbench_validate_runid "20260919-a"
RUNSH_OUT="$(bash "$ROOT/run.sh" --dry-run 2>&1)"; RUNSH_RC=$?
assert_eq   "run.sh without --runid exits 2"          "2" "$RUNSH_RC"
assert_contains "run.sh says why it refused"          "$RUNSH_OUT" "--runid is required"

echo "# teardown / prefix ownership"
assert_ok   "owns its own volume name"                uvbench_owns "uvbench-run1-vol-0003" "run1"
assert_ok   "owns the bare run prefix"                uvbench_owns "uvbench-run1" "run1"
assert_fail "does not own another run's resource"     uvbench_owns "uvbench-run2-vol-0003" "run1"
assert_fail "does not own an unprefixed resource"     uvbench_owns "prod-datasets" "run1"
assert_fail "does not own a lookalike prefix"         uvbench_owns "uvbench-run10-vol" "run1"
assert_fail "does not own a suffix match"             uvbench_owns "customer-uvbench-run1-vol" "run1"
assert_fail "ownership needs a valid runid"           uvbench_owns "uvbench--vol" ""
TD="$(uvbench_assert_owned "someone-elses-volume" "run1" 2>&1)"
assert_contains "teardown refusal names the resource" "$TD" "someone-elses-volume"

echo "# object storage confinement"
assert_ok   "the disposable bench bucket is allowed"  uvbench_assert_bucket "platinum-storage-bench-disposable"
assert_fail "production storage is refused"           uvbench_assert_bucket "platinum-local-storage"
assert_fail "an unknown bucket is refused"            uvbench_assert_bucket "some-other-bucket"
assert_eq   "prefix is scoped to the runid"           "uvbench/run1/" "$(uvbench_s3_prefix run1)"
assert_ok   "a key under the run prefix is allowed"   uvbench_assert_s3_key "platinum-storage-bench-disposable" "uvbench/run1/blob-0" "run1"
assert_fail "a key outside the run prefix is refused" uvbench_assert_s3_key "platinum-storage-bench-disposable" "uvbench/run2/blob-0" "run1"
assert_fail "a key in production storage is refused"  uvbench_assert_s3_key "platinum-local-storage" "uvbench/run1/blob-0" "run1"

echo "# disk floors"
assert_ok   "root with 40% free passes"               uvbench_check_free_space 40 400 root
assert_fail "root with 9% free is refused"            uvbench_check_free_space 9 400 root
assert_fail "root with 19 GiB free is refused"        uvbench_check_free_space 40 19 root
assert_ok   "bench fs with 12% free passes"           uvbench_check_free_space 12 5 bench
assert_fail "bench fs with 5% free is refused"        uvbench_check_free_space 5 100 bench

echo "# host enable gate"
HOSTS="$ROOT/configs/hosts.json"
assert_fail "allen-metal is refused (serving another rig)" uvbench_host_enabled "$HOSTS" "allen-metal"
assert_fail "pt-jfs-b is refused (serving another rig)"    uvbench_host_enabled "$HOSTS" "pt-jfs-b"
assert_ok   "kalam is allowed"                             uvbench_host_enabled "$HOSTS" "kalam"
assert_fail "an undeclared host is refused"                uvbench_host_enabled "$HOSTS" "some-random-box"
HE="$(uvbench_host_enabled "$HOSTS" "allen-metal" 2>&1)"
assert_contains "host refusal states the reason"           "$HE" "another rig"

echo
echo "shell-tests: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
