#!/usr/bin/env bash
# The hill-climb loop (docs/internal/ptxp.md "Metrics and the hill-climb
# loop"): `ptxp bench --suite quick` per lane on a schedule. Each run appends
# its per-op p50/p90 to reports/experience/trend.md with the API's deployed
# commit, and flags an op whose p50 is > 20 % over its 7-day median on the
# same lane (or that failed), so an agent can bisect it to a deploy.
#
#   verify/experience/loop.sh                          # every hour, Development
#   verify/experience/loop.sh --once --lanes "dev staging prod"
#   verify/experience/loop.sh --every 1800 --boxes 3
#
# Options (or env): --lanes (PTXP_LOOP_LANES, default "dev"), --every seconds
# (PTXP_LOOP_EVERY, 3600), --boxes (PTXP_LOOP_BOXES, the suite's default),
# --once. PTXP is the binary (default: ptxp on PATH, else ptxp/target/release/ptxp).
# Each lane signs in with the pt profile PTXP_PROFILE_<lane> (default: the lane's
# name; `default` for prod); ptxp reads the token in-process, never from argv.
# PTXP_LOOP_ON_REGRESSION, when set, is run with the run's JSON path as $1.
#
# The bench creates only test resources (boxes bench-*, the home home-bench,
# the scratch volume home-perf-*) and deletes them, also when a step fails.
#
# Contract with ptxp: `ptxp bench --suite S --lane L [--boxes N] --trend FILE
# -o json` prints {report, summary, regressions} on stdout and exits 0, 3 when
# it flagged a regression, anything else when the run could not happen.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
LANES=${PTXP_LOOP_LANES:-dev}
EVERY=${PTXP_LOOP_EVERY:-3600}
BOXES=${PTXP_LOOP_BOXES:-}
ONCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lanes) LANES=$2; shift 2 ;;
    --every) EVERY=$2; shift 2 ;;
    --boxes) BOXES=$2; shift 2 ;;
    --once) ONCE=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "loop.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
case "$EVERY" in ''|*[!0-9]*) echo "loop.sh: --every takes seconds" >&2; exit 2 ;; esac

if [ -z "${PTXP:-}" ]; then
  if command -v ptxp >/dev/null 2>&1; then PTXP=$(command -v ptxp); else PTXP="$ROOT/ptxp/target/release/ptxp"; fi
fi
[ -x "$PTXP" ] || { echo "loop.sh: no ptxp binary at $PTXP (cargo build --release in ptxp/, or set PTXP)" >&2; exit 2; }

OUT="$ROOT/reports/experience"
RUNS="$OUT/loop"
TREND="$OUT/trend.md"
LOG="$RUNS/loop.log"
mkdir -p "$RUNS"

# One loop per checkout: a second one would bench the same lane twice at once.
LOCK="$RUNS/.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  pid=$(cat "$LOCK/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "loop.sh: already running (pid $pid)" >&2; exit 1; fi
  rm -rf "$LOCK"; mkdir "$LOCK"
fi
echo $$ >"$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT
trap 'exit 130' INT TERM

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG" >&2; }

api_for() {
  case "$1" in
    dev) echo https://api-dev.platinum.dev ;;
    staging) echo https://api-staging.platinum.dev ;;
    prod) echo https://api.platinum.dev ;;
    *) return 1 ;;
  esac
}

# The deployed commit from the API's public manifest (GET / → sourceVersion "git:<sha>").
api_sha() {
  curl -fsS -m 10 "$1/" 2>/dev/null | sed -n 's/.*"sourceVersion":"git:\([0-9a-f]*\)".*/\1/p'
}

bench_lane() {
  local lane=$1 api sha profile var stamp json rc
  api=$(api_for "$lane") || { log "$lane: unknown lane (dev, staging, prod)"; return 2; }
  var="PTXP_PROFILE_$lane"
  profile=${!var:-}
  [ -n "$profile" ] || { [ "$lane" = prod ] && profile=default || profile=$lane; }
  if ! curl -fsS -m 10 "$api/health" >/dev/null 2>&1; then
    log "$lane: $api/health does not answer; skipped"
    return 1
  fi
  sha=$(api_sha "$api")
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  json="$RUNS/$stamp-$lane.json"
  log "$lane: bench quick against $api at ${sha:-unknown} (profile $profile)"
  local args=(--profile "$profile" bench --suite quick --lane "$lane" --trend "$TREND" -o json)
  [ -n "$BOXES" ] && args+=(--boxes "$BOXES")
  "$PTXP" "${args[@]}" >"$json" 2>>"$LOG"
  rc=$?
  case $rc in
    0) log "$lane: ok ($json)" ;;
    3)
      log "$lane: REGRESSION at ${sha:-unknown}"
      if command -v jq >/dev/null 2>&1; then
        jq -r '.regressions[] | "  \(.kind) \(.op): p50 \(.p50 // "–") ms vs median \(.median // "–") ms"' "$json" 2>/dev/null | tee -a "$LOG" >&2
      fi
      if [ -n "${PTXP_LOOP_ON_REGRESSION:-}" ]; then "$PTXP_LOOP_ON_REGRESSION" "$json" || log "$lane: on-regression hook exited $?"; fi
      ;;
    *) log "$lane: bench could not run (exit $rc); see $LOG" ;;
  esac
  return $rc
}

while :; do
  started=$(date +%s)
  worst=0
  # Development first: a regression there is caught before it is promoted.
  for lane in $LANES; do
    bench_lane "$lane"
    rc=$?
    [ $rc -gt $worst ] && worst=$rc
  done
  [ $ONCE = 1 ] && exit $worst
  left=$(( EVERY - ($(date +%s) - started) ))
  [ $left -gt 0 ] && sleep "$left"
done
