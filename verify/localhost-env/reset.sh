#!/usr/bin/env bash
# Drop and rebuild ONLY this environment's database, then re-apply both
# migration lanes. Refuses to touch any database other than $UV_DB.
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
uv_require_bun

case "$UV_DB" in
  pt_unified_volumes|pt_uv_*) ;;
  *) echo "refusing to reset '$UV_DB' — only pt_unified_volumes / pt_uv_* are resettable" >&2; exit 1;;
esac

read -rp "drop and rebuild database '$UV_DB'? [y/N] " a
[ "$a" = y ] || { echo aborted; exit 1; }

"$(dirname "${BASH_SOURCE[0]}")/down.sh" || true
dropdb --if-exists "$UV_DB"
createdb "$UV_DB"

cd "$UV_ROOT/apps/api"
# Lane 1: drizzle-kit, hash-tracked.
TMPDIR="$TMPDIR" "$UV_BUN" --env-file=.env.local src/db/migrate.ts
# Lane 2: hand-written idempotent SQL, NOT run by the migrator above.
# bauth_cutover.sql is a historical one-time cutover that truncates auth tables;
# it is skipped because a freshly created database has nothing to cut over.
for f in migrations/*.sql; do
  case "$(basename "$f")" in bauth_cutover.sql) continue;; esac
  psql -q -v ON_ERROR_STOP=1 -d "$UV_DB" -f "$f" >/dev/null || echo "  warn: $(basename "$f")"
done
echo "database rebuilt — run ./up.sh"
