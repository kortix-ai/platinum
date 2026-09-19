#!/usr/bin/env bash
# fio/run-fio.sh — raw device characterization for the unified-volumes benchmark.
#
# Narrowly scoped on purpose. These are NOT end-to-end numbers and the report places
# them in their own section with that statement attached.
#
# Refuses to run while the target host's md array is resyncing, recovering, reshaping or
# being scrubbed, and while any array is degraded. A profile taken during a rebuild
# measures the rebuild.
#
#   ./run-fio.sh --runid <id> --host <ssh target> --results <dir> [--dir /mnt/bench-raid]
#                [--size 4G] [--runtime 60] [--dry-run]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# shellcheck source=../lib/safety.sh
source "$ROOT/lib/safety.sh"
# shellcheck source=../lib/guards.sh
source "$ROOT/lib/guards.sh"

RUNID=""; HOST=""; RESULTS=""; DIR="/mnt/bench-raid"; SIZE="4G"; RUNTIME="60"; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --runid)   RUNID="${2:-}"; shift 2 ;;
    --host)    HOST="${2:-}"; shift 2 ;;
    --results) RESULTS="${2:-}"; shift 2 ;;
    --dir)     DIR="${2:-}"; shift 2 ;;
    --size)    SIZE="${2:-}"; shift 2 ;;
    --runtime) RUNTIME="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

uvbench_validate_runid "$RUNID" || exit 2
[ -n "$HOST" ] || { echo "REFUSED: --host is required" >&2; exit 2; }
[ -n "$RESULTS" ] || { echo "REFUSED: --results is required" >&2; exit 2; }
mkdir -p "$RESULTS"

PROFILES="seq-write seq-read rand-read-4k rand-write-4k seq-write-fsync rand-write-4k-fsync"

if [ "$DRY" -eq 1 ]; then
  echo "fio dry-run against $HOST:$DIR"
  echo "  would first read /proc/mdstat and REFUSE if a resync/recovery/reshape/check is in progress"
  echo "  would run, each for ${RUNTIME}s over ${SIZE}: $PROFILES"
  echo "  results would land in $RESULTS/fio-<host>-<profile>.json"
  echo "  these are RAW DEVICE numbers and are reported separately from end-to-end results"
  exit 0
fi

# The guard. Read-only; a failure to read it is itself a refusal.
if ! uvbench_fio_guard_ssh "$HOST" "$HOST"; then
  exit 3
fi

HOSTNAME_SAFE="$(printf '%s' "$HOST" | tr -c 'A-Za-z0-9_.-' '-')"
rc=0
for prof in $PROFILES; do
  echo "== fio $prof on $HOST"
  # The job file is streamed over stdin; nothing is left behind on the host but the
  # test file, which the profile unlinks.
  out="$(cat "$HERE/profiles/common.fio" "$HERE/profiles/$prof.fio" | ssh -o BatchMode=yes "$HOST" \
    "UVBENCH_DIR='$DIR' UVBENCH_RUNID='$RUNID' UVBENCH_SIZE='$SIZE' UVBENCH_RUNTIME='$RUNTIME' \
     fio --output-format=json -" 2>&1)"
  if [ $? -ne 0 ]; then
    echo "fio $prof failed on $HOST" >&2
    rc=1
    continue
  fi
  printf '%s' "$out" > "$RESULTS/fio-raw-$HOSTNAME_SAFE-$prof.json"
  python3 "$HERE/summarize.py" \
    --raw "$RESULTS/fio-raw-$HOSTNAME_SAFE-$prof.json" \
    --host "$HOST" --profile "$prof" \
    --out "$RESULTS/fio-$HOSTNAME_SAFE-$prof.json" || rc=1
done
exit $rc
