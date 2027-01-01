#!/usr/bin/env bash
# shellcheck disable=SC2016 # the single-quoted strings are jq programs
# THE FDB WATCH: run every minute on each FoundationDB box by
# platinum-fdb-watch.timer. It reads `fdbcli status json`, keeps the essentials
# in /run/platinum-fdb/status.json (for people: `jq . /run/platinum-fdb/status.json`),
# and raises alerts through onfailure-alert.sh, the path every other Platinum
# box alert takes (Better Stack via PT_SENTRY_DSN, and PT_ONFAILURE_URL).
#
# The checks themselves are infra/fdb/fdb-watch.jq:
#   every box     status unreadable / database unavailable, foundationdb.service
#                 down, metad enabled but down, this box's data disk low
#   one box only  (the one holding cluster_controller) redundancy degraded,
#                 coordinators unreachable, processes missing, commit / read
#                 latency probe, storage and log queues, storage lag, the
#                 least free disk in the cluster, backup missing / paused / lag
#
# An alert is sent when it starts and again every PT_FDB_WATCH_ALERT_EVERY_S
# (30 min) while it holds; a cleared alert is logged. A delivery no destination
# accepted (onfailure-alert.sh exits non-zero) does not count as sent: it is
# tried again after PT_FDB_WATCH_ALERT_RETRY_S (5 min). The cluster controller's
# box also writes the backup canary, key \x01platinum/backup-canary = unix
# seconds, which fdb-restore.sh reads back to prove a restore is recent. It
# sits below \x02, outside every metad key (tuple strings, \x02...) and the
# range metad-kvcopy copies and compares.
#
# Thresholds (/etc/platinum/fdb-watch.env, all optional) are starting values,
# not measured limits: tune them from the lab bench and the first weeks.
# Every path and binary can be overridden from the environment, which is how
# infra/test/fdb-watch.test.sh drives it. Never prints a secret.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
CLUSTER_FILE=${PT_FDB_CLUSTER_FILE:-/etc/foundationdb/fdb.cluster}
DATA_DIR=${PT_FDB_DATA_DIR:-/var/platinum/data}
STATE=${PT_FDB_WATCH_STATE:-/run/platinum-fdb}
FDBCLI=${PT_FDB_WATCH_FDBCLI:-fdbcli}
SYSTEMCTL=${PT_FDB_WATCH_SYSTEMCTL:-systemctl}
DF=${PT_FDB_WATCH_DF:-df}
JQ=${PT_FDB_WATCH_JQ:-jq}
ALERT=${PT_FDB_WATCH_ALERT:-/opt/platinum/infra/scripts/onfailure-alert.sh}
FILTER=${PT_FDB_WATCH_FILTER:-$HERE/fdb-watch.jq}
NOW=${PT_FDB_WATCH_NOW:-$(date +%s)}
ALERT_EVERY_S=${PT_FDB_WATCH_ALERT_EVERY_S:-1800}
ALERT_RETRY_S=${PT_FDB_WATCH_ALERT_RETRY_S:-300}
MYIP=${PT_FDB_PRIVATE_IP:-}
METAD_UNIT=${PT_FDB_WATCH_METAD_UNIT:-platinum-sharedfs-metad-fdb}
CANARY_KEY='\x01platinum/backup-canary'

log() {
  if [ -n "${INVOCATION_ID:-}" ]; then printf '<%s>[fdb-watch] %s\n' "$1" "$2"
  else printf '[fdb-watch] %s\n' "$2"; fi
}
num() { case "$1" in ''|*[!0-9.]*) echo "$2" ;; *) echo "$1" ;; esac; }

mkdir -p "$STATE/alerts" || { log 3 "cannot create $STATE"; exit 1; }

# --- this box ---------------------------------------------------------------
fdb_active=true
"$SYSTEMCTL" is-active --quiet foundationdb || fdb_active=false
metad_enabled=false; metad_active=false
if "$SYSTEMCTL" is-enabled --quiet "$METAD_UNIT" 2>/dev/null; then
  metad_enabled=true
  "$SYSTEMCTL" is-active --quiet "$METAD_UNIT" && metad_active=true
fi
# df -P: 1024-byte blocks; columns: fs blocks used avail capacity mount
read -r _ dtotal _ davail _ _ < <("$DF" -P -k "$DATA_DIR" 2>/dev/null | tail -1) || true
dtotal=$(num "${dtotal:-}" 0); davail=$(num "${davail:-}" 0)
disk_pct=null; disk_free=null
if [ "$dtotal" != 0 ]; then
  disk_pct=$(awk -v a="$davail" -v t="$dtotal" 'BEGIN { printf "%.1f", a * 100 / t }')
  disk_free=$((davail * 1024))
fi

# --- the cluster --------------------------------------------------------------
status=null; status_err=""
if out=$("$FDBCLI" -C "$CLUSTER_FILE" --exec 'status json' --timeout 20 2>&1); then
  if printf '%s' "$out" | "$JQ" -e 'type == "object"' >/dev/null 2>&1; then status=$out
  else status_err="not JSON: $(printf '%s' "$out" | head -c 160 | tr '\n"' '  ')"; fi
else
  status_err="fdbcli exit $?: $(printf '%s' "$out" | head -c 160 | tr '\n"' '  ')"
fi

local_json=$("$JQ" -n --argjson fa "$fdb_active" --argjson me "$metad_enabled" --argjson ma "$metad_active" \
  --argjson dp "$disk_pct" --argjson df "$disk_free" --arg dd "$DATA_DIR" --arg se "$status_err" \
  '{fdb_active: $fa, metad_enabled: $me, metad_active: $ma, disk_free_pct: $dp, disk_free_bytes: $df, data_dir: $dd, status_error: $se}')

t=$("$JQ" -n \
  --arg redundancy "${PT_FDB_WATCH_REDUNDANCY:-double}" \
  --argjson replicas "$(num "${PT_FDB_WATCH_REPLICAS:-}" 2)" \
  --argjson processes "$(num "${PT_FDB_WATCH_PROCESSES:-}" 27)" \
  --argjson commit_warn_s "$(num "${PT_FDB_WATCH_COMMIT_WARN_S:-}" 0.1)" \
  --argjson commit_crit_s "$(num "${PT_FDB_WATCH_COMMIT_CRIT_S:-}" 0.5)" \
  --argjson read_warn_s "$(num "${PT_FDB_WATCH_READ_WARN_S:-}" 0.1)" \
  --argjson storage_queue_warn_bytes "$(num "${PT_FDB_WATCH_STORAGE_QUEUE_WARN_BYTES:-}" 900000000)" \
  --argjson log_queue_warn_bytes "$(num "${PT_FDB_WATCH_LOG_QUEUE_WARN_BYTES:-}" 1500000000)" \
  --argjson data_lag_warn_s "$(num "${PT_FDB_WATCH_DATA_LAG_WARN_S:-}" 10)" \
  --argjson durability_lag_warn_s "$(num "${PT_FDB_WATCH_DURABILITY_LAG_WARN_S:-}" 60)" \
  --argjson disk_warn_pct "$(num "${PT_FDB_WATCH_DISK_WARN_PCT:-}" 20)" \
  --argjson disk_crit_pct "$(num "${PT_FDB_WATCH_DISK_CRIT_PCT:-}" 10)" \
  --argjson backup_required "$([ "${PT_FDB_WATCH_BACKUP_REQUIRED:-1}" = 0 ] && echo false || echo true)" \
  --argjson backup_lag_warn_s "$(num "${PT_FDB_WATCH_BACKUP_LAG_WARN_S:-}" 900)" \
  --argjson backup_lag_crit_s "$(num "${PT_FDB_WATCH_BACKUP_LAG_CRIT_S:-}" 3600)" \
  '$ARGS.named')

# The status goes in on stdin, never as an argument: a 27-process cluster's
# status json is ~170 KB, over Linux's 128 KiB limit on one argument
# (MAX_ARG_STRLEN), and exec would fail with "Argument list too long".
if ! result=$(printf '%s' "$status" | "$JQ" --argjson local "$local_json" --argjson t "$t" --arg myip "$MYIP" -f "$FILTER"); then
  log 3 "the status filter failed"; exit 1
fi
printf '%s\n' "$result" | "$JQ" --argjson at "$NOW" '.essentials + {at: $at, leader: .leader, alerts: [.alerts[].key]}' > "$STATE/status.json.new" \
  && mv -f "$STATE/status.json.new" "$STATE/status.json"

# --- the backup canary (cluster controller's box only) ----------------------------
if [ "$(printf '%s' "$result" | "$JQ" -r '.leader')" = true ] && [ "${PT_FDB_WATCH_CANARY:-1}" != 0 ]; then
  "$FDBCLI" -C "$CLUSTER_FILE" --exec "writemode on; set \"$CANARY_KEY\" $NOW" --timeout 10 >/dev/null 2>&1 \
    || log 4 "could not write the backup canary"
fi

# --- alerts ----------------------------------------------------------------------
active=" "
while IFS=$'\t' read -r key sev msg; do
  [ -n "$key" ] || continue
  active="$active$key "
  f="$STATE/alerts/$key"
  last=$(num "$(cat "$f" 2>/dev/null)" 0)
  log 4 "$sev $key: $msg"
  if [ $((NOW - last)) -ge "$ALERT_EVERY_S" ]; then
    if "$ALERT" "platinum-fdb-$key" "[$sev] FoundationDB on $(hostname): $msg"; then
      echo "$NOW" > "$f"
    else
      # Not sent: due again in ALERT_RETRY_S, not ALERT_EVERY_S.
      log 3 "alert delivery failed for $key; retrying in ${ALERT_RETRY_S}s"
      echo $((NOW - ALERT_EVERY_S + ALERT_RETRY_S)) > "$f"
    fi
  fi
done < <(printf '%s' "$result" | "$JQ" -r '.alerts[] | [.key, .severity, (.message | gsub("[\t\n]"; " "))] | @tsv')

for f in "$STATE"/alerts/*; do
  [ -e "$f" ] || continue
  k=$(basename "$f")
  case "$active" in *" $k "*) ;; *) rm -f "$f"; log 5 "cleared: $k" ;; esac
done
exit 0
