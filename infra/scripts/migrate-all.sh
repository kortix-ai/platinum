#!/usr/bin/env bash
# Apply BOTH schema migration lanes, in order. Safe to run on every deploy.
#
#   1. apps/api/drizzle/migrations/*.sql   versioned, hash-tracked, applied by
#      `bun run db:migrate`.
#   2. apps/api/migrations/*.sql           hand-written, idempotent. NOT run by
#      db:migrate; applied by apply-hand-migrations.sh (the same runner the
#      deploy and CI use).
#
# Schema changes are expand-only and land BEFORE the code that reads them. Never
# use `drizzle-kit push` against a real database.
#
# Usage (inside the server image, or from a checkout with bun + psql + perl):
#   DATABASE_URL=postgres://user:pass@host:5432/platinum infra/scripts/migrate-all.sh
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
api_dir="$(cd "$here/../../apps/api" && pwd)"

echo "[migrate] lane 1/2: versioned migrations (bun run db:migrate)"
(cd "$api_dir" && bun run db:migrate)

echo "[migrate] lane 2/2: hand-written idempotent migrations (psql)"
PGAPPNAME=platinum-migrate bash "$here/apply-hand-migrations.sh" "$api_dir/migrations" psql "$DATABASE_URL"

echo "[migrate] done"
