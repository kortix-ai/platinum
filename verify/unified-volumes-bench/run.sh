#!/usr/bin/env bash
# run.sh — single entry point for the unified-volumes benchmark harness.
#
#   ./run.sh --runid <id> [--config <id>[,<id>...]] [--workload <id>[,...]]
#            [--concurrency 1,4,16,32] [--duration 300] [--dry-run]
#
# A run with no --runid is refused: resources it creates could not be identified for
# teardown. Every resource this harness creates is named uvbench-<runid>-*, and teardown
# touches nothing else.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/safety.sh
source "$HERE/lib/safety.sh"
# shellcheck source=lib/guards.sh
source "$HERE/lib/guards.sh"

HOSTS_JSON="$HERE/configs/hosts.json"
RESULTS_ROOT="${UVBENCH_RESULTS_DIR:-$HERE/results}"

RUNID=""
CONFIGS="local-xfs,virtiofs-share,nfs-raid1,juicefs-s3-writethrough,juicefs-s3-writeback"
WORKLOADS="api-lifecycle,api-files,api-sync,api-checkpoint,meta-small,agent-docs,seq-large,mixed,fio"
CONCURRENCY="1,4,16,32"
DURATION="300"
DRY_RUN=0

usage() {
  sed -n '2,12p' "$HERE/run.sh" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --runid)       RUNID="${2:-}"; shift 2 ;;
    --config)      CONFIGS="${2:-}"; shift 2 ;;
    --workload)    WORKLOADS="${2:-}"; shift 2 ;;
    --concurrency) CONCURRENCY="${2:-}"; shift 2 ;;
    --duration)    DURATION="${2:-}"; shift 2 ;;
    --dry-run)     DRY_RUN=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$RUNID" ]; then
  echo "REFUSED: --runid is required." >&2
  echo "         Every resource this harness creates is named uvbench-<runid>-*, and teardown" >&2
  echo "         only removes resources carrying that prefix. Without a runid the harness" >&2
  echo "         cannot prove at teardown that it touched nothing it did not create." >&2
  exit 2
fi
if ! uvbench_validate_runid "$RUNID"; then
  exit 2
fi

PREFIX="$(uvbench_prefix "$RUNID")"
S3_PREFIX="$(uvbench_s3_prefix "$RUNID")"
RESULTS_DIR="$RESULTS_ROOT/$RUNID"

# --- case ledger -------------------------------------------------------------
PASSED_CASES=(); FAILED_CASES=(); SKIPPED_CASES=()
pass_case() { PASSED_CASES+=("$1"); echo "  PASS    $1"; }
fail_case() { FAILED_CASES+=("$1 :: $2"); echo "  FAIL    $1 :: $2"; }
skip_case() { SKIPPED_CASES+=("$1 :: $2"); echo "  SKIP    $1 :: $2"; }

say() { echo "$*"; }
run_or_echo() {
  if [ "$DRY_RUN" -eq 1 ]; then echo "    [dry-run] would run: $*"; return 0; fi
  "$@"
}

# --- banner ------------------------------------------------------------------
say "=============================================================================="
say " unified-volumes benchmark"
say " runid          : $RUNID"
say " resource prefix: $PREFIX-*"
say " s3 prefix      : s3://$UVBENCH_BENCH_BUCKET/$S3_PREFIX"
say " configs        : $CONFIGS"
say " workloads      : $WORKLOADS"
say " concurrency    : $CONCURRENCY"
say " duration       : ${DURATION}s per step"
say " mode           : $([ "$DRY_RUN" -eq 1 ] && echo 'DRY RUN — no host is contacted' || echo 'LIVE')"
say " results        : $RESULTS_DIR"
say "=============================================================================="
say ""
say "Durability ladder — every latency below is labelled with the rung it reached:"
say "  D0 guest-cached           write() returned in the guest (page cache only)"
say "  D1 node-durable           fsync() returned on the serving layer's local disk"
say "  D2 replica-durable        bytes on N INDEPENDENT failure domains"
say "  D3 s3-durable             the object store accepted the bytes"
say "  V1 visible-cross-sandbox  another sandbox on another host can read them"
say "  V2 visible-api            the external Platinum API returns them"
say ""
say "A configuration whose close() implies D3 is never compared against one whose close()"
say "implies D1. report/generate.ts refuses to build that table."
say ""

mkdir -p "$RESULTS_DIR"

# --- phase 1: configuration declarations -------------------------------------
say "-- phase 1: configurations under test ----------------------------------------"
IFS=',' read -r -a CONFIG_LIST <<< "$CONFIGS"
declare -a ACTIVE_CONFIGS=()
for cfg in "${CONFIG_LIST[@]}"; do
  f="$HERE/configs/$cfg.json"
  if [ ! -f "$f" ]; then
    skip_case "config/$cfg" "no configs/$cfg.json"
    continue
  fi
  close_implies="$(grep -o '"close_implies"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" | head -1 | sed 's/.*"\([A-Z0-9]*\)"$/\1/')"
  verified="$(grep -o '"failure_domain_verified"[[:space:]]*:[[:space:]]*[a-z]*' "$f" | head -1 | awk -F: '{gsub(/ /,"",$2); print $2}')"
  fd="$(grep -o '"failure_domain"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
  label="  $cfg: close_implies=$close_implies failure_domain=$fd"
  [ "$verified" = "true" ] || label="$label  [failure-domain: UNVERIFIED]"
  say "$label"
  ACTIVE_CONFIGS+=("$cfg")
done
say ""

# --- phase 2: host preflight --------------------------------------------------
say "-- phase 2: host preflight ---------------------------------------------------"
declare -a USABLE_HOSTS=()
for host_id in $(grep -o '"id"[[:space:]]*:[[:space:]]*"[^"]*"' "$HOSTS_JSON" | sed 's/.*"\([^"]*\)"$/\1/'); do
  if uvbench_host_enabled "$HOSTS_JSON" "$host_id" 2>/tmp/uvb.$$; then
    say "  host $host_id: enabled"
    USABLE_HOSTS+=("$host_id")
  else
    reason="$(sed 's/^REFUSED: //' /tmp/uvb.$$ | head -1)"
    skip_case "host/$host_id" "$reason"
  fi
done
rm -f /tmp/uvb.$$

if [ "$DRY_RUN" -eq 1 ]; then
  say "  [dry-run] free-space floors NOT checked (would ssh read-only: df -P / and the bench fs)"
  say "            floors: root >= ${UVBENCH_ROOT_MIN_FREE_PCT}% and >= ${UVBENCH_ROOT_MIN_FREE_GIB} GiB, bench fs >= ${UVBENCH_BENCH_MIN_FREE_PCT}%"
  say "  [dry-run] pre-run sandbox inventory NOT captured (would list sandboxes to prove none outside $PREFIX-* changed)"
  say "  [dry-run] resource sampling not started; it would be:"
  bash "$HERE/collect/sample.sh" --runid "$RUNID" --results "$RESULTS_DIR" --dry-run | sed 's/^/            /'
else
  # One read-only sample before anything is created. Exit 4 means a floor was crossed.
  if ! bash "$HERE/collect/sample.sh" --runid "$RUNID" --results "$RESULTS_DIR" --once; then
    rc=$?
    if [ "$rc" -eq 4 ]; then
      say "ABORT: a participating host is below a disk or load floor; nothing was created."
      exit 1
    fi
  fi
  # Continuous sampling for the rest of the run.
  bash "$HERE/collect/sample.sh" --runid "$RUNID" --results "$RESULTS_DIR" --interval 10 &
  COLLECT_PID=$!
  trap '[ -n "${COLLECT_PID:-}" ] && kill "$COLLECT_PID" 2>/dev/null' EXIT
  say "  resource sampling started (read-only, every 10s)"
fi
say ""

# --- phase 3: workloads -------------------------------------------------------
say "-- phase 3: workloads --------------------------------------------------------"
IFS=',' read -r -a WORKLOAD_LIST <<< "$WORKLOADS"
IFS=',' read -r -a CONC_LIST <<< "$CONCURRENCY"

for cfg in "${ACTIVE_CONFIGS[@]}"; do
  for wl in "${WORKLOAD_LIST[@]}"; do
    case "$wl" in
      fio)
        # The resync guard. This is a refusal, not a warning.
        target_ssh="$(python3 - "$HOSTS_JSON" <<'PY'
import json,sys
doc=json.load(open(sys.argv[1]))
for h in doc["hosts"]:
    if h.get("role")=="storage":
        print(h["ssh"]); break
PY
)"
        if [ "$DRY_RUN" -eq 1 ]; then
          skip_case "$cfg/fio" "dry-run: /proc/mdstat on midday-hot-storage not read; fio refuses to run while a RAID resync is in progress"
        elif ! uvbench_fio_guard_ssh "$target_ssh" "midday-hot-storage"; then
          skip_case "$cfg/fio" "RAID rebuild in progress on midday-hot-storage; fio would measure the rebuild"
        else
          run_or_echo bash "$HERE/fio/run-fio.sh" --runid "$RUNID" --host "$target_ssh" --results "$RESULTS_DIR" \
            && pass_case "$cfg/fio" || fail_case "$cfg/fio" "fio profiles returned non-zero"
        fi
        ;;
      api-*)
        for c in "${CONC_LIST[@]}"; do
          case_id="$cfg/$wl/c=$c"
          if [ "$DRY_RUN" -eq 1 ]; then
            say "    [dry-run] k6 run --vus $c --duration ${DURATION}s k6/volumes-api.js (config=$cfg workload=$wl)"
            skip_case "$case_id" "dry-run: no request was sent"
          elif ! command -v k6 >/dev/null 2>&1; then
            skip_case "$case_id" "k6 is not installed"
          else
            run_or_echo k6 run --vus "$c" --duration "${DURATION}s" \
              -e UVBENCH_RUNID="$RUNID" -e UVBENCH_CONFIG="$cfg" -e UVBENCH_WORKLOAD="$wl" \
              -e UVBENCH_RESULTS="$RESULTS_DIR" -e UVBENCH_CONCURRENCY="$c" "$HERE/k6/volumes-api.js" \
              && pass_case "$case_id" || fail_case "$case_id" "k6 thresholds failed or the script errored"
          fi
        done
        ;;
      *)
        for c in "${CONC_LIST[@]}"; do
          case_id="$cfg/$wl/c=$c"
          if [ "$DRY_RUN" -eq 1 ]; then
            say "    [dry-run] fsload -runid $RUNID -config $cfg -config-file configs/$cfg.json \\"
            say "                     -workload $wl -concurrency $c -duration ${DURATION}s -mount <volume mount>"
            skip_case "$case_id" "dry-run: no sandbox was created"
          elif [ ${#USABLE_HOSTS[@]} -eq 0 ]; then
            skip_case "$case_id" "no compute host is enabled in configs/hosts.json"
          else
            skip_case "$case_id" "compute hosts are disabled (serving another rig); in-sandbox workloads cannot run"
          fi
        done
        ;;
    esac
  done
done
say ""

# --- phase 4: correctness during load ----------------------------------------
say "-- phase 4: correctness during load ------------------------------------------"
for cfg in "${ACTIVE_CONFIGS[@]}"; do
  contract="$HERE/correctness/contracts/$cfg.json"
  if [ ! -f "$contract" ]; then
    skip_case "correctness/$cfg" "no documented contract at correctness/contracts/$cfg.json; there is nothing to assert against"
    continue
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    go run "$HERE/correctness" -runid "$RUNID" -mount "<volume mount>" -contract "$contract" -dry-run 2>/dev/null | sed 's/^/    /' \
      || say "    [dry-run] uvcheck -contract $contract (go not available to print the plan)"
    skip_case "correctness/$cfg" "dry-run: no writer ran"
  else
    skip_case "correctness/$cfg" "no load step executed, so the checker had nothing to run alongside"
  fi
done
say ""

# --- phase 5: teardown --------------------------------------------------------
say "-- phase 5: teardown ---------------------------------------------------------"
if [ "$DRY_RUN" -eq 1 ]; then
  say "    [dry-run] teardown would delete only resources matching $PREFIX-*"
  say "    [dry-run] teardown would delete only s3://$UVBENCH_BENCH_BUCKET/$S3_PREFIX*"
  say "    [dry-run] teardown would re-check the sandbox inventory and FAIL the run on any"
  say "              change to a sandbox this harness did not create"
else
  say "    nothing was created; nothing to tear down"
fi
say ""

# --- phase 6: report ----------------------------------------------------------
say "-- phase 6: report -----------------------------------------------------------"
BUN="${BUN:-bun}"
if command -v "$BUN" >/dev/null 2>&1; then
  # The report generator reads only local result files, so it runs in dry-run too:
  # a dry run produces a real REPORT.md in which every number is NOT MEASURED.
  "$BUN" "$HERE/report/generate.ts" --runid "$RUNID" --results-dir "$RESULTS_ROOT" \
    && pass_case "report/generate" || fail_case "report/generate" "report generation returned non-zero"
else
  say "    bun not on PATH; skipping report generation (set BUN=/path/to/bun)"
fi
say ""

# --- ledger -------------------------------------------------------------------
say "=============================================================================="
say " case ledger for run $RUNID"
say "=============================================================================="
say "PASSED  (${#PASSED_CASES[@]})"
for c in "${PASSED_CASES[@]:-}"; do [ -n "$c" ] && say "  - $c"; done
say "FAILED  (${#FAILED_CASES[@]})"
for c in "${FAILED_CASES[@]:-}"; do [ -n "$c" ] && say "  - $c"; done
say "SKIPPED (${#SKIPPED_CASES[@]})"
for c in "${SKIPPED_CASES[@]:-}"; do [ -n "$c" ] && say "  - $c"; done
say ""
if [ "${#SKIPPED_CASES[@]}" -gt 0 ]; then
  say "A skipped case is not a passing case. This run verified ${#PASSED_CASES[@]} case(s);"
  say "${#SKIPPED_CASES[@]} did not run and are listed above by name and reason."
fi
if [ "${#FAILED_CASES[@]}" -gt 0 ]; then exit 1; fi
exit 0
