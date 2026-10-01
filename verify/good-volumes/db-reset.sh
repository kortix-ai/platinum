#!/usr/bin/env bash
# Create (or with --drop, drop and rebuild) the rig database and apply BOTH
# migration lanes. Safe to re-run without --drop: the drizzle lane is
# hash-tracked and the hand lane is idempotent, so this is also how a new
# migration from another lane (0111_vol_v1) reaches the rig.
#
#   ./db-reset.sh           create if missing, then migrate
#   ./db-reset.sh --drop    drop + recreate (asks first; stops the CP)
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
gv_require_bun
gv_require_env

case "$GV_DB" in pt_good_volumes|pt_gv_*) ;; *) echo "refusing to touch '$GV_DB' (only pt_good_volumes / pt_gv_*)" >&2; exit 1;; esac

if [ "${1:-}" = "--drop" ]; then
  if [ "${GV_YES:-0}" != 1 ]; then
    read -rp "drop and rebuild database '$GV_DB'? [y/N] " a
    [ "$a" = y ] || { echo aborted; exit 1; }
  fi
  "$GV_DIR/down.sh" cp || true
  dropdb --if-exists -h 127.0.0.1 "$GV_DB"
fi

if ! psql -h 127.0.0.1 -d postgres -Atc "select 1 from pg_database where datname='$GV_DB'" | grep -q 1; then
  createdb -h 127.0.0.1 "$GV_DB"
  echo "created database $GV_DB"
fi

cd "$GV_ROOT/apps/api"
# Lane 1: drizzle-kit, hash-tracked. NEVER db:push. A migration numbered below
# the watermark is skipped with exit 0, so the count is printed for eyeballing.
DATABASE_URL="$GV_DB_URL" "$GV_BUN" src/db/migrate.ts
# Lane 2: hand-written idempotent SQL that the migrator does not run.
# bauth_cutover.sql is a one-time historical cutover that truncates auth tables;
# a fresh database has nothing to cut over.
warn=0
for f in migrations/*.sql; do
  case "$(basename "$f")" in bauth_cutover.sql) continue;; esac
  if ! psql -q -h 127.0.0.1 -v ON_ERROR_STOP=1 -d "$GV_DB" -f "$f" >/dev/null 2>"$GV_STATE/mig-$(basename "$f").err"; then
    echo "  warn: $(basename "$f") (see $GV_STATE/mig-$(basename "$f").err)"; warn=1
  else
    rm -f "$GV_STATE/mig-$(basename "$f").err"
  fi
done

applied=$(psql -h 127.0.0.1 -d "$GV_DB" -Atc "select count(*) from drizzle.__drizzle_migrations" 2>/dev/null || echo '?')
files=$(ls drizzle/migrations/*.sql | wc -l | tr -d ' ')
vol=$(psql -h 127.0.0.1 -d "$GV_DB" -Atc "select count(*) from information_schema.tables where table_name in ('volume_commits','volume_mounts','volume_merge_jobs','volume_commit_intents','volume_tags')")
echo "drizzle lane: $applied applied / $files files; v1 volume tables present: $vol/5"
[ "$warn" = 0 ] || echo "hand lane finished with warnings (usually harmless re-application noise; read the .err files)"
