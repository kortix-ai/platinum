#!/usr/bin/env bash
# WIPE A FOUNDATIONDB CLUSTER AND CREATE ITS DATABASE AGAIN: a fresh version
# clock for the cutover. Run from a machine that reaches every box over SSH
# (sudo on each). docs/internal/sharedfs-fdb-runbook.md, Cutover.
#
#   infra/fdb/fdb-reset.sh --boxes ubuntu@10.0.0.1,ubuntu@10.0.0.2,ubuntu@10.0.0.3 --yes-wipe-fdb-cluster
#
# Why. metad on FoundationDB uses the cluster's commit versions as its stamps
# and as its clock (history GC reads "24 h ago" from versions, ~1e6 a second).
# The copied store carries the Postgres stamps (about 1e9 today), so the
# target must read just above them: sharedfs metad-kvcopy (PR #3824) refuses
# a target at or below the source stamp, and a target more than 6e8 versions
# (600 s) above it would make every copied write look that much older to GC.
# Versions only move forward (`advanceversion`), and a database counts ~1e6 a
# second from `configure new`, so a cluster configured more than ~10 minutes
# before the copy is already too far ahead. This creates it anew.
#
# Refuses unless:
#   - --yes-wipe-fdb-cluster is given;
#   - every box answers and has a cluster file, and every cluster file names the
#     same database (description:ID): a box of another cluster in the list, or
#     a box that cannot be read, stops the reset before anything is deleted;
#   - every box reports platinum-sharedfs-metad-fdb stopped (a status that
#     cannot be read counts as running);
#   - the cluster, read from every box, answers status and holds no sharedfs
#     keys (nothing in the tuple-string range [\x02, \x03) where every metad
#     key lives; the backup canary \x01platinum/backup-canary is outside it),
#     or has no database yet.
# Then, on every box: removes /etc/platinum/sharedfs-metad-fdb.copied, stops
# foundationdb, deletes the FoundationDB data directories (storage on the data
# disk, the transaction log on the log disk), starts it; and on the first box
# runs `configure new $FDB_CONFIGURE_NEW` (lib.sh) and prints the read version.
# The cluster file is kept: same coordinators, same description:ID.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FDB_LOG_TAG=fdb-reset
# shellcheck source=infra/fdb/lib.sh
. "$HERE/lib.sh"
SSH=${PT_FDB_SSH:-ssh}

BOXES="" YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --boxes) BOXES=$2; shift 2 ;;
    --yes-wipe-fdb-cluster) YES=1; shift ;;
    *) fdb_die "unknown argument $1 (see the header of $0)" ;;
  esac
done
IFS=, read -r -a boxes <<< "$BOXES"
if [ "${#boxes[@]}" -lt 1 ] || [ -z "${boxes[0]}" ]; then fdb_die "--boxes user@ip,user@ip,... (every box of the cluster, the first runs configure new)"; fi
[ "$YES" = 1 ] || fdb_die "this deletes every key of the cluster; pass --yes-wipe-fdb-cluster"

on() { local box=$1; shift; $SSH "$box" sudo bash -s -- "$@"; }

# 1. Every box is a box of one cluster, and no metad serves it. Nothing is
# changed until every box has answered.
want_id=""
for b in "${boxes[@]}"; do
  [ -n "$b" ] || fdb_die "--boxes has an empty entry"
  info=$(on "$b" <<'EOF'
set -u
cf=${PT_FDB_CLUSTER_FILE:-/etc/foundationdb/fdb.cluster}
id=$(sed -n '1{s/@.*//;p;}' "$cf" 2>/dev/null)
state=$(systemctl is-active platinum-sharedfs-metad-fdb 2>/dev/null)
printf 'box id=%s metad=%s\n' "${id:-none}" "${state:-unreadable}"
EOF
) || fdb_die "$b: cannot read the box over SSH; refusing to wipe any box"
  line=$(printf '%s\n' "$info" | grep '^box id=' | tail -1)
  [ -n "$line" ] || fdb_die "$b: no answer from the box; refusing to wipe any box"
  id=${line#box id=}; id=${id%% metad=*}; state=${line##* metad=}
  case "$id" in none|"") fdb_die "$b: no cluster file; refusing to wipe any box" ;; esac
  if [ -z "$want_id" ]; then want_id=$id
  elif [ "$id" != "$want_id" ]; then
    fdb_die "$b belongs to cluster $id, not $want_id (${boxes[0]}): the box list mixes clusters; refusing to wipe any box"
  fi
  case "$state" in
    inactive|failed|unknown) ;;
    active|activating|reloading|deactivating|refreshing) fdb_die "$b runs platinum-sharedfs-metad-fdb: stop and disable it on every box first" ;;
    *) fdb_die "$b: cannot read the state of platinum-sharedfs-metad-fdb ($state); refusing to wipe any box" ;;
  esac
done
fdb_log "every box is in cluster $want_id; no metad runs"

# 2. The cluster holds no sharedfs keys, as every box reads it.
for b in "${boxes[@]}"; do
check=$(on "$b" <<'EOF'
set -u
cf=${PT_FDB_CLUSTER_FILE:-/etc/foundationdb/fdb.cluster}
st=$(fdbcli -C "$cf" --exec 'status json' --timeout 20 2>/dev/null) || { echo unreadable; exit 0; }
printf '%s' "$st" | jq -e '.client.database_status | type == "object"' >/dev/null 2>&1 || { echo unreadable; exit 0; }
if ! printf '%s' "$st" | jq -e '.client.database_status.available' >/dev/null 2>&1; then
  # No database yet: the coordinators answer, and there is no configuration
  # (configure new never ran). Anything else is a cluster we cannot read.
  if printf '%s' "$st" | jq -e '.client.coordinators.quorum_reachable == true and (.cluster.configuration.redundancy_mode? == null)' >/dev/null 2>&1; then
    echo unconfigured
  else echo unavailable; fi
  exit 0
fi
keys=$(fdbcli -C "$cf" --exec 'getrangekeys "\x02" "\x03" 1' --timeout 20 2>&1) || { echo "unreadable: $keys" | head -1; exit 0; }
if printf '%s\n' "$keys" | grep -q '^`'; then echo has-sharedfs-keys; else echo empty; fi
EOF
) || check="ssh failed"
case "$check" in
  empty) fdb_log "$b: the cluster holds no sharedfs keys" ;;
  unconfigured) fdb_log "$b: the cluster has no database yet" ;;
  has-sharedfs-keys) fdb_die "the cluster holds sharedfs keys (range \\x02..\\x03), read from $b: it is, or was, a live store. Refusing to wipe it" ;;
  *) fdb_die "$b: cannot prove the cluster is empty ($check); bring it up and read it first" ;;
esac
done

# 3. Wipe every box.
for b in "${boxes[@]}"; do
  fdb_log "$b: stop, delete the FoundationDB data, start"
  on "$b" <<'EOF'
set -eu
rm -f /etc/platinum/sharedfs-metad-fdb.copied
systemctl stop foundationdb
for d in "${PT_FDB_DATA_DIR:-/var/platinum/data}/foundationdb" "${PT_FDB_LOG_DIR:-/var/platinum/fdblog}/foundationdb"; do
  if [ -d "$d" ]; then find "$d" -mindepth 1 -maxdepth 1 -exec rm -rf {} +; fi
done
systemctl start foundationdb
EOF
done

# 4. Create the database on the first box.
fdb_log "${boxes[0]}: configure new $FDB_CONFIGURE_NEW"
# ssh joins the arguments into one command line, so the words arrive split: "$*".
on "${boxes[0]}" "$FDB_CONFIGURE_NEW" <<'EOF'
set -u
cf=${PT_FDB_CLUSTER_FILE:-/etc/foundationdb/fdb.cluster}
for i in $(seq 1 60); do
  out=$(fdbcli -C "$cf" --exec "configure new $*" --timeout 30 2>&1)
  case "$out" in *"Database created"*|*"already exists"*) break ;; esac
  [ "$i" = 60 ] && { echo "configure new failed: $out" >&2; exit 1; }
  sleep 5
done
for i in $(seq 1 60); do
  fdbcli -C "$cf" --exec 'status json' --timeout 20 2>/dev/null | jq -e '.client.database_status.available' >/dev/null 2>&1 && break
  [ "$i" = 60 ] && { echo "the database did not become available" >&2; exit 1; }
  sleep 5
done
fdbcli -C "$cf" --exec 'getversion' --timeout 20
EOF
fdb_log "done: a fresh database. Run metad-kvcopy within ~10 minutes (runbook, Cutover step 5)."
