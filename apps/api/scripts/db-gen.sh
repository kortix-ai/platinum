#!/usr/bin/env bash
# `drizzle-kit generate`, but non-zero when it did not actually generate.
#
# WHY THIS WRAPPER EXISTS — a two-hour production outage, 2026-09-03.
#
# sandbox_idempotency_keys.expected was declared in schema.ts with no migration
# creating it. Every sandbox create carrying ?wait_for_state= returned
#
#   500 {"error":"column \"expected\" does not exist"}
#
# 182 of 185 creates in one hour, with callers failing over to a competitor.
#
# db-migrations.yml has a `drift` job for exactly this class: "db:gen must
# produce nothing — a schema.ts edit without its committed generated migration
# would ship a column read before the column exists." It was GREEN on the PR
# that shipped it.
#
# It was green because drizzle-kit prints its failure and exits 0:
#
#   Error: [drizzle/migrations/meta/0045_snapshot.json,
#           meta/0046_snapshot.json] are pointing to a parent snapshot:
#           .../0045_snapshot.json/snapshot.json which is a collision.
#
# `bun run db:gen` therefore "succeeded", generated nothing, left the worktree
# clean, and the job concluded there was no drift — having compared nothing at
# all. A generator that crashed was indistinguishable from a generator that
# found the tree correct.
#
# That the check would have worked is not a guess: repairing the collision
# locally makes the generator run, and among the first statements it emits is
#
#   ALTER TABLE "sandbox_idempotency_keys" ADD COLUMN "expected" jsonb;
#
# the exact missing migration.
#
# The fix lives HERE rather than in the workflow on purpose: every caller gets
# it — CI, and a human running `bun run db:gen` before committing, which is the
# moment the mistake is cheapest to catch.
#
# IT WILL FAIL TODAY, AND THAT IS THE POINT. The snapshot chain is genuinely
# broken (meta/0046_snapshot.json is a byte-identical duplicate of 0045 carrying
# the same id AND prevId, and 25 journal entries have no snapshot at all), so
# nothing can vouch for schema drift until it is repaired. Failing is the
# truthful state and is the same signal that would have stopped the outage.
# Repairing the chain is a separate piece of work: once unblocked the generator
# wants a 1085-line migration re-creating 28 tables and 57 ALTERs that already
# exist, and its ADD COLUMNs carry no IF NOT EXISTS, so it cannot simply be
# committed.
set -uo pipefail

out="$(bunx drizzle-kit generate "$@" 2>&1)"
status=$?
printf '%s\n' "$out"

if [ "$status" -ne 0 ]; then
  echo "db:gen: drizzle-kit exited $status" >&2
  exit "$status"
fi

# The failure modes drizzle-kit reports in prose while exiting 0. Anchored on
# its own wording; a healthy generate ("Your SQL migration file ...") and a
# clean run ("No schema changes, nothing to migrate") both pass untouched.
if printf '%s\n' "$out" | grep -qE '^Error:|are pointing to a parent snapshot|which is a collision'; then
  cat >&2 <<'MSG'

db:gen: drizzle-kit REPORTED A FAILURE AND EXITED 0, so nothing was compared.

Treat this as "the drift check could not run", not as "there is no drift" —
that confusion is what let a column reach production without its migration on
2026-09-03. Repair apps/api/drizzle/migrations/meta before trusting any drift
result.
MSG
  exit 1
fi
