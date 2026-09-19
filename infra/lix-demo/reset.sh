#!/usr/bin/env bash
# Drop and rebuild ONLY this rig's database, re-apply BOTH migration lanes, and
# clear ONLY this rig's own data directory.
#
# Two refusals are hard-coded: the database name must be pt_uv_lix (or a
# pt_uv_lix_* scratch variant), and the data directory deleted must be the one
# under this rig's .run/. Nothing else on this machine is touched.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
lixd_require_bun

case "$LIXD_DB" in
  pt_uv_lix|pt_uv_lix_*) ;;
  *) echo "REFUSED: will not reset '$LIXD_DB' — only pt_uv_lix / pt_uv_lix_* are resettable by this rig" >&2; exit 1;;
esac
case "$LIXD_DATA_DIR" in
  "$LIXD_HERE"/.run/*) ;;
  *) echo "REFUSED: LIXD_DATA_DIR '$LIXD_DATA_DIR' is outside $LIXD_HERE/.run — will not delete it" >&2; exit 1;;
esac

if [ "${LIXD_YES:-}" != "1" ]; then
  read -rp "drop and rebuild database '$LIXD_DB' and wipe $LIXD_DATA_DIR? [y/N] " a
  [ "$a" = y ] || { echo aborted; exit 1; }
fi

"$LIXD_HERE/stop.sh" || true

dropdb --if-exists "$LIXD_DB"
createdb "$LIXD_DB"

cd "$LIXD_ROOT/apps/api"
# Lane 1 — drizzle-kit, hash-tracked. This is `bun run db:migrate`; never
# `db:push`, which is destructive and untracked.
if [ -f "$LIXD_ENV_FILE" ]; then
  TMPDIR="$TMPDIR" "$LIXD_BUN" --env-file="$LIXD_ENV_FILE" run db:migrate
else
  DATABASE_URL="$LIXD_DB_URL" TMPDIR="$TMPDIR" "$LIXD_BUN" run db:migrate
fi
# Lane 2 — hand-written, idempotent, NOT run by the migrator above. Applying
# only lane 1 leaves the schema subtly incomplete.
# bauth_cutover.sql is skipped on purpose: it is a historical one-time cutover
# that truncates auth tables, and a freshly created database has nothing to cut.
for f in migrations/*.sql; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in bauth_cutover.sql) continue;; esac
  psql -q -v ON_ERROR_STOP=1 -d "$LIXD_DB" -f "$f" >/dev/null || echo "  warn: $(basename "$f") did not apply cleanly"
done

# The rig's own data directory and the identifiers that pointed into the old
# database. The generated env file is kept: its secrets are per-machine, not
# per-database, and regenerating them would invalidate nothing useful.
rm -rf "${LIXD_DATA_DIR:?}"
rm -f "$LIXD_KEY_FILE" "$LIXD_ORG_FILE" "$LIXD_VOLUME_FILE"
mkdir -p "$LIXD_DATA_DIR"

echo "database '$LIXD_DB' rebuilt (both lanes) and $LIXD_DATA_DIR cleared — run ./start.sh then ./seed.sh"
