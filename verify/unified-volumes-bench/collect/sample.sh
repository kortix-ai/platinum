#!/usr/bin/env bash
# collect/sample.sh — read-only resource sampling during a benchmark run.
#
# Every command this script runs on a remote host is a read. It creates nothing, writes
# nothing, and restarts nothing. It exists to answer two questions: what did the run cost
# the hosts, and did the run come close to hurting something unrelated.
#
# It also enforces the abort floors: when a participating host's root filesystem or the
# benchmark filesystem drops below the floor, it writes an ABORT record and exits 4 so
# the caller stops the run before a shared disk fills.
#
#   ./sample.sh --runid <id> --results <dir> [--interval 10] [--hosts-json <path>]
#               [--once] [--dry-run]

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# shellcheck source=../lib/safety.sh
source "$ROOT/lib/safety.sh"

RUNID=""; RESULTS=""; INTERVAL=10; HOSTS_JSON="$ROOT/configs/hosts.json"; ONCE=0; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --runid)      RUNID="${2:-}"; shift 2 ;;
    --results)    RESULTS="${2:-}"; shift 2 ;;
    --interval)   INTERVAL="${2:-}"; shift 2 ;;
    --hosts-json) HOSTS_JSON="${2:-}"; shift 2 ;;
    --once)       ONCE=1; shift ;;
    --dry-run)    DRY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

uvbench_validate_runid "$RUNID" || exit 2
[ -n "$RESULTS" ] || { echo "REFUSED: --results is required" >&2; exit 2; }
mkdir -p "$RESULTS"

# The exact read-only probe. Nothing here mutates state.
read -r -d '' PROBE <<'REMOTE'
set -u
echo "epoch=$(date +%s)"
echo "load=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
echo "cores=$(nproc 2>/dev/null)"
awk '/^MemTotal|^MemAvailable|^Dirty:|^Writeback:/ {printf "%s=%s\n", tolower($1), $2}' /proc/meminfo 2>/dev/null | tr -d ':'
echo "--- df ---"
df -P -k / "${UVB_FS:-/}" 2>/dev/null | tail -n +2
echo "--- diskstats ---"
awk '{print $3, $6, $10, $13}' /proc/diskstats 2>/dev/null | grep -Ev ' 0 0 0$'
echo "--- net ---"
awk 'NR>2 {gsub(/:/,""); print $1, $2, $10}' /proc/net/dev 2>/dev/null
echo "--- mdstat ---"
cat /proc/mdstat 2>/dev/null | grep -E '(resync|recovery|reshape|check)[[:space:]]*=' || echo "none"
echo "--- backlog ---"
# Sync lag / queue depth, when the serving layer exposes one. Absent is reported absent.
if [ -r /var/platinum/juicefs-cache/rawstaging ]; then
  echo "staging_files=$(find /var/platinum/juicefs-cache/rawstaging -type f 2>/dev/null | wc -l)"
  echo "staging_bytes=$(du -sk /var/platinum/juicefs-cache/rawstaging 2>/dev/null | cut -f1)"
else
  echo "staging_files=NOT_MEASURED"
  echo "staging_bytes=NOT_MEASURED"
fi
REMOTE

hosts_enabled() {
  python3 - "$HOSTS_JSON" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
for h in doc.get("hosts", []):
    if h.get("enabled"):
        print("%s\t%s\t%s" % (h["id"], h["ssh"], h.get("bench_fs") or "/"))
PY
}

if [ "$DRY" -eq 1 ]; then
  echo "collect dry-run for run $RUNID"
  echo "  interval: ${INTERVAL}s; output: $RESULTS/collect-<host>.ndjson"
  echo "  hosts sampled (enabled only):"
  hosts_enabled | while IFS="$(printf '\t')" read -r id ssh fs; do
    echo "    $id via ssh ($fs)"
  done
  echo "  disabled hosts are not contacted at all, not even for a read"
  echo "  every remote command is a read: /proc/loadavg, /proc/meminfo, df -P, /proc/diskstats,"
  echo "  /proc/net/dev, /proc/mdstat, and a staging-backlog count where one exists"
  echo "  abort floors: root >= ${UVBENCH_ROOT_MIN_FREE_PCT}% and >= ${UVBENCH_ROOT_MIN_FREE_GIB} GiB; bench fs >= ${UVBENCH_BENCH_MIN_FREE_PCT}%"
  echo "  S3 request counts and cost drivers: NOT MEASURED from the host; they come from the"
  echo "  bucket's own request metrics and are recorded separately or left NOT MEASURED"
  exit 0
fi

sample_once() {
  local rc=0
  while IFS="$(printf '\t')" read -r id ssh fs; do
    local raw
    raw="$(UVB_FS="$fs" ssh -o BatchMode=yes -o ConnectTimeout=10 "$ssh" "UVB_FS='$fs' bash -s" <<<"$PROBE" 2>/dev/null)"
    if [ -z "$raw" ]; then
      printf '{"schema":"uvbench/collect/v1","runid":"%s","host":"%s","state":"not_measured","reason":"host unreachable or probe returned nothing"}\n' \
        "$RUNID" "$id" >> "$RESULTS/collect-$id.ndjson"
      continue
    fi
    printf '%s' "$raw" | python3 "$HERE/parse.py" --runid "$RUNID" --host "$id" --bench-fs "$fs" \
      >> "$RESULTS/collect-$id.ndjson"
    local floor_rc=$?
    [ "$floor_rc" -eq 4 ] && rc=4
  done < <(hosts_enabled)
  return $rc
}

if [ "$ONCE" -eq 1 ]; then
  sample_once
  exit $?
fi

while true; do
  if ! sample_once; then
    rc=$?
    if [ "$rc" -eq 4 ]; then
      echo "ABORT: a participating host crossed a disk floor; stop the run" >&2
      exit 4
    fi
  fi
  sleep "$INTERVAL"
done
