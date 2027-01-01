#!/usr/bin/env bash
# RESTORE THE FOUNDATIONDB BACKUP INTO A FRESH CLUSTER, AND PROVE IT.
# Run as root on a box of the destination cluster (its backup agents do the
# restore). docs/internal/sharedfs-fdb-runbook.md, Backup and restore.
#
#   infra/fdb/fdb-restore.sh --dest-cluster-file /etc/foundationdb/fdb.cluster \
#       [--timestamp 2026/11/29.10:00:00+0000 --target-unix 1795946400 | --version V] \
#       [--max-canary-age 900] [--expect-min-inodes N] [--sharedfs-bin /usr/local/bin/pt-sharedfs]
#       [--metad-env /etc/platinum/sharedfs-metad-fdb.env] [--verify-read 2000] [--metadata-only] [--catch-up-latest]
#
# Steps, each of which stops the restore when it fails:
#   1. the destination answers, has backup agents (fdb-backup.sh setup on its
#      boxes) and holds no key at all: fdbrestore writes into an empty
#      database only, and a restore must never mix with live data;
#   2. a dry run resolves the version to restore to (latest restorable,
#      --timestamp, or --version): V;
#   3. the destination reads below V. A fresh cluster does (versions count
#      ~1e6/s from its configure new); one that does not was configured long
#      ago and is wiped first (fdb-reset.sh);
#   4. fdbrestore to exactly V, waiting until it is done;
#   5. advanceversion V + 1e8: metad's stamps and history clock are commit
#      versions, so the restored store must read just above the stamps it
#      holds (the same rule as metad-kvcopy: above, and at most 6e8 above);
#   6. verification:
#      - the read version is in (V, V + 6e8];
#      - the backup canary (\x01platinum/backup-canary, unix seconds, written
#        every minute by fdb-watch.sh) is at most --max-canary-age older than
#        the restore point (now for the latest; --target-unix for --timestamp);
#      - `pt-sharedfs metad-reach -kv fdb -all -count` walks every volume's
#        retained history in the restored store (every inode and chunk list
#        decodes) and reports at least --expect-min-inodes inodes;
#      - `pt-sharedfs metad-reach -all -verify` proves the chunks that history
#        names can still be read from the bucket: every one's recipe and packs
#        (or loose object, or small-file blob) are there, trash included, and
#        --verify-read of them are read whole and hashed. The backup keeps
#        restore points longer than the object sweep keeps an unreferenced
#        chunk, so an old restore point can name chunks that are gone: only
#        this step says the restore is readable. It reads the bucket settings
#        (-s3-*, -vol-root, -prefix in METAD_ARGS) and S3_ACCESS_KEY /
#        S3_SECRET_KEY from --metad-env, metad's env file. --metadata-only
#        skips it, and the restore is then reported as metadata verified only.
# metad is not started here: a restored store serves only after the operator
# decides (runbook), with /etc/platinum/sharedfs-metad-fdb.copied.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FDB_LOG_TAG=fdb-restore
# shellcheck source=infra/fdb/lib.sh
. "$HERE/lib.sh"
FDBCLI=${PT_FDBCLI:-fdbcli}
FDBRESTORE=${PT_FDBRESTORE:-fdbrestore}
CREDS=${PT_FDB_BLOB_CREDS:-/etc/foundationdb/blob-credentials.json}
ADVANCE=100000000
MAX_AHEAD=600000000

DEST="" TS="" TARGET_UNIX="" VER="" MAX_AGE=900 MIN_INODES=0 SFS=/usr/local/bin/pt-sharedfs
METAD_ENV=/etc/platinum/sharedfs-metad-fdb.env VERIFY_READ=2000 METADATA_ONLY=0 CATCH_UP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dest-cluster-file) DEST=$2; shift 2 ;;
    --timestamp) TS=$2; shift 2 ;;
    --target-unix) TARGET_UNIX=$2; shift 2 ;;
    --version) VER=$2; shift 2 ;;
    --max-canary-age) MAX_AGE=$2; shift 2 ;;
    --expect-min-inodes) MIN_INODES=$2; shift 2 ;;
    --sharedfs-bin) SFS=$2; shift 2 ;;
    --metad-env) METAD_ENV=$2; shift 2 ;;
    --verify-read) VERIFY_READ=$2; shift 2 ;;
    --catch-up-latest) CATCH_UP=1; shift ;;
    --metadata-only) METADATA_ONLY=1; shift ;;
    *) fdb_die "unknown argument $1 (see the header of $0)" ;;
  esac
done
if [ "$CATCH_UP" = 1 ] && [ -n "$TS$VER$TARGET_UNIX" ]; then
  fdb_die "--catch-up-latest requires an unpinned restore"
fi
[ -f "$DEST" ] || fdb_die "--dest-cluster-file must name the destination cluster's file"
[ -z "$TS" ] || [ -z "$VER" ] || fdb_die "--timestamp or --version, not both"
[ -z "$VER" ] || [[ "$VER" =~ ^[0-9]+$ ]] || fdb_die "--version must be a number"
[ -f "$CREDS" ] || fdb_die "$CREDS is missing: run fdb-backup.sh setup on this box"
[[ "$VERIFY_READ" =~ ^[0-9]+$ ]] || fdb_die "--verify-read must be a number"
# The bucket settings of the chunk check, before anything is restored.
VERIFY_ARGS=()
if [ "$METADATA_ONLY" = 0 ]; then
  [ -f "$METAD_ENV" ] || fdb_die "--metad-env $METAD_ENV is missing: the chunk check needs metad's bucket settings (or --metadata-only, which does not prove the restore readable)"
  margs=$(sed -n 's/^METAD_ARGS=//p' "$METAD_ENV" | tail -1); margs=${margs#\"}; margs=${margs%\"}
  want=""
  for tok in $margs; do
    if [ -n "$want" ]; then VERIFY_ARGS+=("$want" "$tok"); want=""; continue; fi
    case "$tok" in
      -s3-endpoint=*|-s3-region=*|-s3-bucket=*|-s3-prefix=*|-vol-root=*|-prefix=*) VERIFY_ARGS+=("${tok%%=*}" "${tok#*=}") ;;
      -s3-endpoint|-s3-region|-s3-bucket|-s3-prefix|-vol-root|-prefix) want=$tok ;;
    esac
  done
  # Not a pipe: grep -q stops at the match, and printf's broken pipe then failed the check.
  grep -qx -- -s3-bucket <<< "$(printf '%s\n' ${VERIFY_ARGS[@]+"${VERIFY_ARGS[@]}"})" || fdb_die "$METAD_ENV names no -s3-bucket in METAD_ARGS: the chunk check has no bucket to read"
  if ! grep -q '^S3_ACCESS_KEY=.' "$METAD_ENV" || ! grep -q '^S3_SECRET_KEY=.' "$METAD_ENV"; then fdb_die "$METAD_ENV has no S3_ACCESS_KEY / S3_SECRET_KEY"; fi
fi
fdb_s3_tls
URL=$(bash "$HERE/fdb-backup.sh" url) || fdb_die "could not read the backup URL (fdb-backup.sh url)"

cli() { "$FDBCLI" -C "$DEST" --timeout 30 --exec "$1"; }
read_version() { cli getversion 2>/dev/null | grep -Eo '[0-9]{3,}' | tail -1; }

# 1. destination
st=$(cli 'status json' 2>/dev/null) || fdb_die "the destination does not answer status"
printf '%s' "$st" | jq -e '.client.database_status.available' >/dev/null || fdb_die "the destination database is not available (configure new done? fdb-reset.sh)"
agents=$(printf '%s' "$st" | jq -r '.cluster.layers.backup.instances_running // 0')
[ "$agents" -ge 1 ] || fdb_die "no backup_agent runs against the destination: run fdb-backup.sh setup on its boxes (the agents perform the restore)"
# Every key but the destination's own canary (its fdb-watch writes one; stop
# platinum-fdb-watch.timer on the destination boxes for the restore).
# A failed read is not proof of an empty range. Check the exit status separately.
for query in 'getrangekeys "" "\x01platinum/backup-canary" 1' \
             'getrangekeys "\x01platinum/backup-canary\x00" "\xff" 1'; do
  keys=$(cli "$query" 2>/dev/null) || fdb_die "could not check whether the destination holds keys"
  if grep -q '^`' <<< "$keys"; then
    fdb_die "the destination holds keys: restore only into an empty database (fdb-reset.sh)"
  fi
done
cli 'writemode on; clear "\x01platinum/backup-canary"' >/dev/null || fdb_die "could not clear the destination's canary"

# 2. the version to restore to
dry=(-r "$URL" --dest-cluster-file "$DEST" --blob-credentials "$CREDS" -n)
if [ -n "$TS" ]; then dry+=(--timestamp "$TS"); elif [ -n "$VER" ]; then dry+=(-v "$VER"); fi
out=$("$FDBRESTORE" start "${dry[@]}" 2>&1) || fdb_die "dry run failed: $out"
V=$(printf '%s\n' "$out" | sed -n 's/.*can be used to restore to version \([0-9][0-9]*\).*/\1/p' | tail -1)
[ -n "$V" ] || fdb_die "the dry run did not name a version: $out"
fdb_log "restoring to version $V"

# The latest restore point is fixed now. Time spent replaying the backup
# must not count as lag or hide a canary that was in the future.
target=${TARGET_UNIX:-${PT_FDB_RESTORE_NOW:-$(date +%s)}}

# 3. the destination is behind it
D=$(read_version); [ -n "$D" ] || fdb_die "could not read the destination's version"
[ "$D" -lt "$V" ] || fdb_die "the destination reads at $D, not below $V: it is not fresh. Wipe and configure it again (fdb-reset.sh), then restore"

# 4. restore
if [ "$CATCH_UP" = 1 ]; then
  dest_id=$(fdb_sha256 "$DEST")
fi
"$FDBRESTORE" start -r "$URL" --dest-cluster-file "$DEST" --blob-credentials "$CREDS" -v "$V" -w \
  || fdb_die "fdbrestore failed (fdbrestore status --dest-cluster-file $DEST)"
fdb_log "restore done"

# A slow replay can outlast the version window. On an offline destination
# only, optionally follow the same continuous backup once. Never start an
# incremental restore on an existing database supplied by the operator.
if [ "$CATCH_UP" = 1 ]; then
  out=$("$FDBRESTORE" start "${dry[@]}" 2>&1) || fdb_die "could not resolve the next restore point"
  next=$(printf '%s\n' "$out" | sed -n 's/.*can be used to restore to version \([0-9][0-9]*\).*/\1/p' | tail -1)
  if [ -z "$next" ] || ! [ "$next" -gt "$V" ]; then
    fdb_die "the backup did not advance beyond $V"
  fi
  target=${PT_FDB_RESTORE_NOW:-$(date +%s)}
  [ "$(fdb_sha256 "$DEST")" = "$dest_id" ] || fdb_die "destination cluster file changed during restore"
  # FDB applies mutations strictly newer than the per-key begin version.
  fdb_log "catching up from $V to $next"
  "$FDBRESTORE" start -r "$URL" --dest-cluster-file "$DEST" --blob-credentials "$CREDS" \
    --incremental --begin-version "$V" -v "$next" -w || fdb_die "incremental restore failed"
  V=$next
fi

# 5. version clock
cli "advanceversion $((V + ADVANCE))" >/dev/null || fdb_die "advanceversion failed"
for _ in $(seq 1 60); do
  cli 'status json' 2>/dev/null | jq -e '.client.database_status.available' >/dev/null 2>&1 && break
  sleep 2
done

# 6. verify
fail=0
R=$(read_version)
if [ -n "$R" ] && [ "$R" -gt "$V" ] && [ "$R" -le $((V + MAX_AHEAD)) ]; then fdb_log "OK   read version $R is above the restored $V by $(( (R - V) / 1000000 )) s of versions"
else fdb_log "FAIL read version ${R:-?} is not in ($V, $((V + MAX_AHEAD))]"; fail=1; fi

canary=$(cli 'get "\x01platinum/backup-canary"' 2>/dev/null | sed -n "s/.*is \`\([0-9][0-9]*\)'.*/\1/p")
if [ -n "$TS" ] && [ -z "$TARGET_UNIX" ]; then
  fdb_log "SKIP canary: give --target-unix (the --timestamp as unix seconds) to check it"
elif [ -n "$VER" ] && [ -z "$TARGET_UNIX" ]; then
  fdb_log "SKIP canary: a --version restore has no wall-clock target (give --target-unix)"
elif [ -z "$canary" ]; then
  fdb_log "FAIL no backup canary in the restored database (fdb-watch.sh writes it every minute)"; fail=1
else
  age=$((target - canary))
  if [ "$age" -lt 0 ]; then fdb_log "FAIL the canary is $((-age)) s newer than the restore point"; fail=1
  elif [ "$age" -le "$MAX_AGE" ]; then fdb_log "OK   the canary is $age s older than the restore point (limit $MAX_AGE)"
  else fdb_log "FAIL the canary is $age s older than the restore point (limit $MAX_AGE): the backup was behind"; fail=1; fi
fi

if reach=$("$SFS" metad-reach -kv fdb -cluster "$DEST" -all -count 2>&1); then
  inodes=$(printf '%s\n' "$reach" | sed -n 's/.*reach all: inodes=\([0-9]*\).*/\1/p' | tail -1)
  if [ -n "$inodes" ] && [ "$inodes" -ge "$MIN_INODES" ]; then fdb_log "OK   metad-reach walked the store: $(printf '%s\n' "$reach" | grep 'reach all:' | tail -1)"
  else fdb_log "FAIL metad-reach found ${inodes:-no} inodes, expected at least $MIN_INODES"; fail=1; fi
else
  fdb_log "FAIL metad-reach could not walk the restored store: $(printf '%s\n' "$reach" | tail -3 | tr '\n' ' ')"; fail=1
fi

if [ "$METADATA_ONLY" = 1 ]; then
  fdb_log "SKIP chunks: --metadata-only; the metadata verified, its chunks were not checked (the restore is not proven readable)"
elif out=$(
    # the keys go to the check's environment only, never its arguments
    S3_ACCESS_KEY=$(sed -n 's/^S3_ACCESS_KEY=//p' "$METAD_ENV" | tail -1) S3_SECRET_KEY=$(sed -n 's/^S3_SECRET_KEY=//p' "$METAD_ENV" | tail -1) \
      "$SFS" metad-reach -kv fdb -cluster "$DEST" -all -verify -verify-read "$VERIFY_READ" "${VERIFY_ARGS[@]}" 2>&1); then
  fdb_log "OK   every chunk the restored history names can be read: $(printf '%s\n' "$out" | grep 'reach verify:' | tail -1)"
else
  fdb_log "FAIL chunks the restored history names cannot be read (the sweep removed them after this restore point, or the bucket did not answer): $(printf '%s\n' "$out" | tail -4 | tr '\n' ' ')"; fail=1
fi

[ "$fail" = 0 ] || fdb_die "the restore did not verify"
if [ "$METADATA_ONLY" = 1 ]; then fdb_log "restored to version $V; metadata verified only (chunks not checked)"
else fdb_log "restored to version $V and verified"; fi
