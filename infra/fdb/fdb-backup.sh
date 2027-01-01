#!/usr/bin/env bash
# FOUNDATIONDB CONTINUOUS BACKUP to S3-compatible object storage (Scaleway
# Object Storage, nl-ams). Run as root on any FoundationDB box.
# docs/internal/sharedfs-fdb-runbook.md, Backup and restore.
#
#   infra/fdb/fdb-backup.sh setup      # credentials file for the backup agents (every box)
#   infra/fdb/fdb-backup.sh start      # start the continuous backup (once per cluster)
#   infra/fdb/fdb-backup.sh daily      # once restorable: snapshots every FDB_BACKUP_SNAPSHOT_SECONDS
#   infra/fdb/fdb-backup.sh status     # fdbbackup status
#   infra/fdb/fdb-backup.sh describe   # what the container holds, restorable range
#   infra/fdb/fdb-backup.sh expire     # delete data older than FDB_BACKUP_KEEP_DAYS (daily timer)
#   infra/fdb/fdb-backup.sh url        # the container URL (no secret in it)
#
# /etc/platinum/fdb-backup.env: root-only (0600), never in the repo:
#   FDB_BACKUP_ACCESS_KEY=SCW...       the bucket's key (an IAM key limited to it)
#   FDB_BACKUP_SECRET_KEY=...
#   FDB_BACKUP_BUCKET=...              its own bucket, not the chunk bucket
#   FDB_BACKUP_HOST=s3.nl-ams.scw.cloud (default)   FDB_BACKUP_REGION=nl-ams (default)
#   FDB_BACKUP_NAME=platinum-sfs-eu    (default) the container name in the bucket
#   FDB_BACKUP_SNAPSHOT_SECONDS=86400  (default) one full snapshot spread over a day
#   FDB_BACKUP_FIRST_SNAPSHOT_SECONDS=3600 (default) the first snapshot's spread
#   FDB_BACKUP_KEEP_DAYS=14            (default) expire deletes older data,
#   FDB_BACKUP_MIN_RESTORABLE_DAYS=7   (default) never leaving less restorable than this
#
# The backup is run by the backup_agent processes (one per box,
# [backup_agent.1] in foundationdb.conf), as user foundationdb, so `setup`
# writes the secret where they read it: /etc/foundationdb/blob-credentials.json,
# mode 0400, owner foundationdb; the account key is <access key>@<host>, the
# format fdbclient/S3BlobStore.actor.cpp looks up. Nothing here prints the secret.
#
# The first snapshot. A backup is restorable only once one full snapshot has
# completed, and fdbbackup spreads a snapshot over the snapshot interval: started
# at one day, nothing is restorable for a day. So `start` runs the first
# snapshot over FDB_BACKUP_FIRST_SNAPSHOT_SECONDS, waits (up to twice that) for
# the backup to be restorable, and then `daily` widens the interval, for the
# next snapshots and the running one (fdbbackup modify -s and
# --active-snapshot-interval). If the wait runs out, run `daily` later; the
# daily expire timer runs it too.
#
# The bucket layout. A blobstore URL names a bucket and a backup name, never a
# key prefix: FDB writes data/<name>/... and backups/<name>... at the bucket's
# root. So the backup gets a bucket of its own and an IAM key limited to that
# bucket; never share a bucket with chunks or anything else.
#
# TLS: fdbbackup and fdbrestore verify the endpoint against FDB_S3_CA_FILE
# (lib.sh), the agents against tls-ca-file in [backup_agent].
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FDB_LOG_TAG=fdb-backup
# shellcheck source=infra/fdb/lib.sh
. "$HERE/lib.sh"

ENV_FILE=${PT_FDB_BACKUP_ENV:-/etc/platinum/fdb-backup.env}
CREDS=${PT_FDB_BLOB_CREDS:-/etc/foundationdb/blob-credentials.json}
CONF=${PT_FDB_CONF:-/etc/foundationdb/foundationdb.conf}
CF=${PT_FDB_CLUSTER_FILE:-/etc/foundationdb/fdb.cluster}
FDBBACKUP=${PT_FDBBACKUP:-fdbbackup}
TAG=default

load_env() {
  [ -f "$ENV_FILE" ] || fdb_die "$ENV_FILE is missing (see the header of $0)"
  if [ -z "${PT_FDB_BACKUP_SKIP_MODE_CHECK:-}" ]; then
    local mode owner
    mode=$(stat -c %a "$ENV_FILE" 2>/dev/null || stat -f %Lp "$ENV_FILE")
    owner=$(stat -c %U "$ENV_FILE" 2>/dev/null || stat -f %Su "$ENV_FILE")
    if [ "$owner" != root ] || [ "$mode" != 600 ]; then fdb_die "$ENV_FILE must be owned by root, mode 0600 (it is $owner, $mode)"; fi
  fi
  set -a
  # shellcheck source=/dev/null
  . "$ENV_FILE"
  set +a
  : "${FDB_BACKUP_ACCESS_KEY:?FDB_BACKUP_ACCESS_KEY missing in $ENV_FILE}"
  : "${FDB_BACKUP_SECRET_KEY:?FDB_BACKUP_SECRET_KEY missing in $ENV_FILE}"
  # The secret stays in this shell: no child (fdbbackup, jq) inherits it.
  export -n FDB_BACKUP_SECRET_KEY
  : "${FDB_BACKUP_BUCKET:?FDB_BACKUP_BUCKET missing in $ENV_FILE}"
  FDB_BACKUP_HOST=${FDB_BACKUP_HOST:-s3.nl-ams.scw.cloud}
  FDB_BACKUP_REGION=${FDB_BACKUP_REGION:-nl-ams}
  FDB_BACKUP_NAME=${FDB_BACKUP_NAME:-platinum-sfs-eu}
  FDB_BACKUP_SNAPSHOT_SECONDS=${FDB_BACKUP_SNAPSHOT_SECONDS:-86400}
  FDB_BACKUP_FIRST_SNAPSHOT_SECONDS=${FDB_BACKUP_FIRST_SNAPSHOT_SECONDS:-3600}
  FDB_BACKUP_KEEP_DAYS=${FDB_BACKUP_KEEP_DAYS:-14}
  FDB_BACKUP_MIN_RESTORABLE_DAYS=${FDB_BACKUP_MIN_RESTORABLE_DAYS:-7}
  [[ "$FDB_BACKUP_ACCESS_KEY" =~ ^[A-Za-z0-9]+$ ]] || fdb_die "FDB_BACKUP_ACCESS_KEY must be alphanumeric"
  [[ "$FDB_BACKUP_BUCKET$FDB_BACKUP_NAME" =~ ^[a-z0-9.-]+$ ]] || fdb_die "bucket and name: lower case, digits, dot, dash"
  [ "$FDB_BACKUP_MIN_RESTORABLE_DAYS" -lt "$FDB_BACKUP_KEEP_DAYS" ] || fdb_die "FDB_BACKUP_MIN_RESTORABLE_DAYS must be below FDB_BACKUP_KEEP_DAYS"
  [[ "$FDB_BACKUP_SNAPSHOT_SECONDS$FDB_BACKUP_FIRST_SNAPSHOT_SECONDS" =~ ^[0-9]+$ ]] || fdb_die "snapshot seconds must be numbers"
  fdb_s3_tls
}

backup_status() { "$FDBBACKUP" status -C "$CF" -t "$TAG" 2>&1 || true; }
restorable() { case "$1" in *"is restorable but continuing"*) return 0 ;; esac; return 1; }

# daily: a restorable backup takes its snapshots every FDB_BACKUP_SNAPSHOT_SECONDS,
# the running one included. Returns 1 while the backup is not restorable yet.
widen_daily() {
  restorable "$(backup_status)" || return 1
  "$FDBBACKUP" modify -C "$CF" -t "$TAG" -s "$FDB_BACKUP_SNAPSHOT_SECONDS" --active-snapshot-interval "$FDB_BACKUP_SNAPSHOT_SECONDS" >/dev/null \
    || fdb_die "fdbbackup modify failed"
  fdb_log "snapshots every $FDB_BACKUP_SNAPSHOT_SECONDS s"
}

# blobstore://<key>@<host>/<name>?bucket=<bucket>&region=<region>
# The secret is looked up in the credentials file; HTTPS is the default (sc=1).
backup_url() { printf 'blobstore://%s@%s/%s?bucket=%s&region=%s' "$FDB_BACKUP_ACCESS_KEY" "$FDB_BACKUP_HOST" "$FDB_BACKUP_NAME" "$FDB_BACKUP_BUCKET" "$FDB_BACKUP_REGION"; }

# The secret reaches jq on stdin (printf is a builtin), never in a process's
# arguments or environment; the file is 0600 from creation (mktemp) until the
# rename puts it in place.
write_creds() {
  local tmp
  tmp=$(mktemp "$CREDS.XXXXXX")
  printf '%s' "$FDB_BACKUP_SECRET_KEY" | jq -Rn --arg k "$FDB_BACKUP_ACCESS_KEY@$FDB_BACKUP_HOST" '{accounts: {($k): {secret: input}}}' > "$tmp" \
    || { rm -f "$tmp"; fdb_die "could not write $CREDS"; }
  if [ -z "${PT_FDB_BACKUP_SKIP_CHOWN:-}" ]; then chown foundationdb:foundationdb "$tmp"; fi
  chmod 0400 "$tmp"
  mv -f "$tmp" "$CREDS"
}

cmd=${1:-}
case "$cmd" in
  url) load_env; backup_url; echo ;;
  setup)
    load_env
    write_creds
    fdb_log "wrote $CREDS (0400, foundationdb)"
    # The agents read it from their command line; fdbmonitor restarts them when
    # foundationdb.conf changes.
    for line in "blob-credentials = $CREDS" "tls-ca-file = $FDB_S3_CA_FILE"; do
      if ! grep -q "^${line%% = *} = " "$CONF"; then
        awk -v line="$line" '{ print } /^\[backup_agent\]$/ { print line }' "$CONF" > "$CONF.new"
        mv -f "$CONF.new" "$CONF"
        fdb_log "added ${line%% = *} to [backup_agent] in $CONF"
      fi
    done
    ;;
  start)
    load_env
    [ -f "$CREDS" ] || fdb_die "run '$0 setup' on every box first"
    st=$(backup_status)
    # fdbclient/FileBackupAgent.actor.cpp status text of a submitted, running
    # or differential (restorable, continuing) backup.
    case "$st" in
      *"is in progress"*|*"is restorable but continuing"*)
        fdb_log "a backup is already running on tag $TAG:"; printf '%s\n' "$st" | head -5; exit 0 ;;
    esac
    # -z: keep running after the first snapshot (continuous); -s: spread the
    # first full snapshot over this many seconds; mutation logs stream all the time.
    "$FDBBACKUP" start -C "$CF" -t "$TAG" -d "$(backup_url)" -s "$FDB_BACKUP_FIRST_SNAPSHOT_SECONDS" -z --blob-credentials "$CREDS"
    fdb_log "continuous backup started to $(backup_url); first snapshot over $FDB_BACKUP_FIRST_SNAPSHOT_SECONDS s"
    wait_s=${PT_FDB_BACKUP_WAIT_S:-$((FDB_BACKUP_FIRST_SNAPSHOT_SECONDS * 2))}
    waited=0
    until widen_daily; do
      if [ "$waited" -ge "$wait_s" ]; then
        fdb_log "not restorable after $waited s; run '$0 daily' once 'status' reads restorable (the daily expire timer also does)"
        exit 0
      fi
      sleep 30; waited=$((waited + 30))
    done
    ;;
  daily)
    load_env
    widen_daily || fdb_die "the backup is not restorable yet ('$0 status'); run daily again once it is"
    ;;
  status) load_env; "$FDBBACKUP" status -C "$CF" -t "$TAG" ;;
  describe) load_env; "$FDBBACKUP" describe -C "$CF" -d "$(backup_url)" --blob-credentials "$CREDS" ;;
  expire)
    load_env
    widen_daily || fdb_log "the backup is not restorable yet: snapshot interval left as it is"
    # Refuses (no --force) when it would leave less than the minimum restorable.
    "$FDBBACKUP" expire -C "$CF" -d "$(backup_url)" --blob-credentials "$CREDS" \
      --delete-before-days "$FDB_BACKUP_KEEP_DAYS" --min-restorable-days "$FDB_BACKUP_MIN_RESTORABLE_DAYS"
    ;;
  *) fdb_die "usage: $0 setup|start|daily|status|describe|expire|url" ;;
esac
