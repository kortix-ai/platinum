#!/usr/bin/env bash
# db-export.sh: logical dump of ONE region's Postgres into the DR bucket.
#
#   DATABASE_URL=... PT_DR_ENABLED=1 PT_DR_S3_...=... infra/dr/db-export.sh --region eu
#   printf '%s\n' "$URL" | infra/dr/db-export.sh --region eu --database-url-stdin
#
# Writes <PT_DR_S3_PREFIX>/<region>/db/<UTC ts>.dump (pg_dump custom format)
# and <ts>.dump.json (sha256, size, compression, the window the snapshot was
# taken in, pg_dump and server versions), then prints the sidecar key to pass
# to `dr-sync.ts --db-dump`. Run it BEFORE dr-sync (README "Consistency").
#
# Secrets: the database URL comes from the environment (PT_DR_DATABASE_URL,
# else DATABASE_URL) or one line on stdin, never argv. lib/pgurl.ts turns it
# into libpq variables and a 0600 pgpass file in a 0700 work dir, so pg_dump,
# pg_restore and psql run with NO connection string in argv. DR credentials:
# PT_DR_S3_* or --target-env FILE (0600).
#
# What pg_dump does to production (README "Postgres export"): one REPEATABLE
# READ, READ ONLY transaction (a consistent snapshot), ACCESS SHARE locks on
# every dumped table for the whole dump. ACCESS SHARE never blocks
# INSERT/UPDATE/DELETE or other readers; it does conflict with ACCESS
# EXCLUSIVE (ALTER/DROP/TRUNCATE/VACUUM FULL), so a migration that starts
# during the dump waits; the migrator gives up after its lock_timeout (10 s,
# apps/api/src/db/migrate.ts) and retries, instead of queueing the app behind
# it. --lock-wait-timeout makes pg_dump itself fail fast if a DDL already
# holds a table. pg_dump sets statement_timeout = 0 for its own session, so the
# 30 s role-level statement_timeout of the app role does not cut it off.
#
# Options:
#   --region R                  region label (eu, us); required
#   --target-env FILE           DR credentials file (else PT_DR_S3_* from the environment)
#   --database-url-stdin        read the database URL from the first line of stdin
#   --compress SPEC             pg_dump --compress (default zstd:3 on pg_dump >= 16, else 6 = gzip)
#   --lock-wait-timeout T       (default 60s)
#   --work-dir DIR              where the dump is staged (default: a new 0700 dir under $TMPDIR)
#   --keep-local                keep the staged dump (the pgpass file is always removed)
#   --dry-run                   dump and verify locally; upload nothing (no PT_DR_ENABLED needed)
set -euo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { echo "db-export: $*" >&2; exit 2; }
log() { echo "[db-export $(date -u +%H:%M:%S)] $*" >&2; }
usage() { sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

REGION="" TARGET_ENV="" URL_STDIN=0 COMPRESS="" LOCK_WAIT="60s" WORK="" KEEP=0 DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --region) REGION="${2:-}"; shift 2 ;;
    --target-env) TARGET_ENV="${2:-}"; shift 2 ;;
    --database-url-stdin) URL_STDIN=1; shift ;;
    --compress) COMPRESS="${2:-}"; shift 2 ;;
    --lock-wait-timeout) LOCK_WAIT="${2:-}"; shift 2 ;;
    --work-dir) WORK="${2:-}"; shift 2 ;;
    --keep-local) KEEP=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown argument $1 (a database URL is never an argument: use the environment or --database-url-stdin)" ;;
  esac
done
[[ "$REGION" =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]] || die "--region is required ([a-z0-9-])"
[[ "$LOCK_WAIT" =~ ^[0-9]+(ms|s|min)?$ ]] || die "--lock-wait-timeout: bad value $LOCK_WAIT"
[ -z "$COMPRESS" ] || [[ "$COMPRESS" =~ ^[a-z0-9:=,]+$ ]] || die "--compress: bad value $COMPRESS"
if [ "$DRY" = 0 ] && [ "${PT_DR_ENABLED:-}" != 1 ]; then
  die "refusing to upload: DR backup is OFF by default. Set PT_DR_ENABLED=1, or pass --dry-run."
fi
for t in pg_dump pg_restore psql bun sha256sum; do command -v "$t" >/dev/null || die "$t is not on PATH"; done

# ---- the database URL: environment or stdin, never argv ----
if [ "$URL_STDIN" = 1 ]; then
  IFS= read -r DR_DB_URL || true
else
  DR_DB_URL="${PT_DR_DATABASE_URL:-${DATABASE_URL:-}}"
fi
[ -n "$DR_DB_URL" ] || die "no database URL: set PT_DR_DATABASE_URL or DATABASE_URL, or pass --database-url-stdin"
unset DATABASE_URL PT_DR_DATABASE_URL

# ---- work dir (0700) and cleanup ----
if [ -z "$WORK" ]; then WORK="$(mktemp -d "${TMPDIR:-/tmp}/pt-dr-export.XXXXXX")"; else mkdir -p "$WORK"; fi
chmod 700 "$WORK"
cleanup() {
  rm -f "$WORK/pgpass" "$WORK/pgenv" "$WORK/meta.json"
  if [ "$KEEP" = 0 ]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT

# ---- libpq environment (non-secret lines; the password stays in $WORK/pgpass) ----
DR_DB_URL="$DR_DB_URL" bun "$HERE/lib/pgurl.ts" --var DR_DB_URL --dir "$WORK" > "$WORK/pgenv" || die "could not parse the database URL"
unset DR_DB_URL
while IFS='=' read -r k v; do
  case "$k" in
    PGHOST|PGPORT|PGDATABASE|PGUSER|PGPASSFILE|PGSSLMODE|PGSSLROOTCERT|PGSSLCERT|PGSSLKEY|PGSSLNEGOTIATION|PGAPPNAME|PGCONNECT_TIMEOUT|PGOPTIONS|PGTARGETSESSIONATTRS)
      export "$k=$v" ;;
    *) die "unexpected line from pgurl.ts" ;;
  esac
done < "$WORK/pgenv"
export PGAPPNAME="${PGAPPNAME:-platinum-dr-export}"

# ---- versions and compression ----
PGD_VER="$(pg_dump --version | sed -n 's/^pg_dump (PostgreSQL) \([0-9][0-9.]*\).*/\1/p')"
PGD_MAJOR="${PGD_VER%%.*}"
[[ "$PGD_MAJOR" =~ ^[0-9]+$ ]] || die "cannot read the pg_dump version"
if [ -z "$COMPRESS" ]; then
  # zstd inside the custom format (PostgreSQL 16+) beats gzip on speed and size;
  # the archive is then not compressed again (it would not pay).
  if [ "$PGD_MAJOR" -ge 16 ]; then COMPRESS="zstd:3"; else COMPRESS="6"; fi
fi
INFO="$(psql -X -At -v ON_ERROR_STOP=1 -F '|' -c "select current_setting('server_version_num'), current_setting('server_version'), pg_is_in_recovery(), current_database()")" \
  || die "cannot connect (psql); check the URL, sslmode and that this is the direct endpoint, not a transaction pooler"
IFS='|' read -r SRV_NUM SRV_VER IN_RECOVERY DBNAME <<<"$INFO"
[[ "$SRV_NUM" =~ ^[0-9]+$ ]] || die "unexpected server_version_num"
SRV_MAJOR=$(( SRV_NUM / 10000 ))
[ "$PGD_MAJOR" -ge "$SRV_MAJOR" ] || die "pg_dump $PGD_VER is older than the server ($SRV_VER): use pg_dump >= $SRV_MAJOR"
log "server $SRV_VER (in recovery: $IN_RECOVERY) db=$DBNAME host=$PGHOST · pg_dump $PGD_VER · compress $COMPRESS"

# ---- the dump ----
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$WORK/$TS.dump"
STARTED="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
pg_dump --format=custom --compress="$COMPRESS" --lock-wait-timeout="$LOCK_WAIT" --file="$OUT" \
  || die "pg_dump failed (nothing uploaded)"
FINISHED="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
SIZE="$(stat -c %s "$OUT")"
# The archive must read back: pg_restore lists its table of contents.
TOC="$(pg_restore --list "$OUT" | grep -cv '^;' || true)"
[ "${TOC:-0}" -gt 0 ] || die "the archive lists no entries (pg_restore --list)"
log "dumped $SIZE bytes, $TOC TOC entries, snapshot between $STARTED and $FINISHED"

if [ "$DRY" = 1 ]; then
  KEEP=1
  log "dry run: kept $OUT (sha256 $(sha256sum "$OUT" | cut -d' ' -f1)); nothing uploaded"
  echo "$OUT"
  exit 0
fi

# The sidecar's (non-secret) fields go to dbupload.ts through its environment;
# it writes the JSON, so no value needs shell quoting.
ARGS=(--region "$REGION" --file "$OUT" --ts "$TS")
[ -n "$TARGET_ENV" ] && ARGS+=(--target-env "$TARGET_ENV")
RESULT="$(DRX_COMPRESSION="$COMPRESS" DRX_STARTED="$STARTED" DRX_FINISHED="$FINISHED" DRX_TOC="$TOC" \
  DRX_PGDUMP_VERSION="$PGD_VER" DRX_LOCK_WAIT="$LOCK_WAIT" DRX_SERVER_VERSION="$SRV_VER" DRX_IN_RECOVERY="$IN_RECOVERY" \
  DRX_HOST="$PGHOST" DRX_DATABASE="$DBNAME" DRX_REGION="$REGION" \
  bun "$HERE/lib/dbupload.ts" "${ARGS[@]}")" || die "upload failed"
log "uploaded: $RESULT"
# The last line is the sidecar key, relative to the DR root: dr-sync.ts --db-dump <it>
printf '%s\n' "$RESULT" | sed -n 's/.*"sidecarRelative":"\([^"]*\)".*/\1/p'
