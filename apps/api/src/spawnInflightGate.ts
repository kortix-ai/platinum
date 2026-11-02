// The per-org in-flight cap for a create that skips the per-org spawn lock.
//
// THE BUG THIS CLOSES. The create transaction enforces orgLimits().inflight by
// counting the org's provisioning/starting sandboxes and refusing at the cap.
// That count is only race-free while the transaction holds
// pg_advisory_xact_lock('sbx-spawn:<org>:<region>'). With
// limits.spawn_skip_lock_unlimited_orgs on, an unlimited-pool org skips that
// lock (shouldSkipSpawnLock), and under READ COMMITTED a concurrent create's
// sandbox row is invisible until it commits, so every concurrent create counts
// the same number and passes. The giga load lane admitted 40 of 40 against a
// cap of 20 (L19, 2026-10-18).
//
// THE FIX, AND WHY THIS SHAPE. Taking the old lock back would serialize the
// whole create transaction per org (~10 round trips), which is what the flag
// removed. Instead the admission is its own short statement, run before the
// create transaction, on its own connection:
//
//   sandbox_spawn_admit(id, org, cap, ttl)   (drizzle migration 0142)
//
// It takes a per-org advisory lock, counts the org's provisioning/starting rows
// plus its live admission rows, and inserts one admission row when the count is
// below the cap, all server side in one autocommit statement. The lock is held
// for a count and an insert, never across a network round trip, so same-org
// creates serialize for well under a millisecond each instead of for a whole
// transaction.
//
// A plain conditional INSERT ... WHERE (SELECT count(*) ...) < cap would not
// do: its snapshot is taken before it could wait for anything, so concurrent
// ones still all see the same count. A free-standing counter row
// (UPDATE ... SET n = n + 1 WHERE n < cap) would need a decrement on every way
// a sandbox leaves provisioning/starting (host completions, the reconciler,
// deletes, starts of stopped boxes), and one missed path leaks the cap forever.
// Here the sandbox rows stay the source of truth; an admission row only covers
// the seconds between admission and the create's commit.
//
// HOW A SLOT IS GIVEN BACK, ON EVERY EXIT.
//   - success: consumeInflight() deletes the admission inside the create
//     transaction, pipelined with the sandbox INSERT. The commit swaps the
//     admission for the provisioning row atomically: no gap, no double count.
//   - any refusal or error after admission (pool, capacity, name, policy,
//     shed, exception): releaseInflight() deletes it right after.
//   - a crash or a failed release: the row stops counting at expires_at
//     (ADMISSION_TTL_S) and is deleted by the org's next admission, and by the
//     reconciler's hourly sweep for orgs that never create again.

import { and, eq, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { sandboxSpawnAdmissions } from './db/schema';

/**
 * How long an admission counts without its create committing or giving it back.
 *
 * Long enough to cover a legitimate create from admission to commit: the spawn
 * slot wait (750 ms, spawnAdmission.ts), a spawn transaction (~170 ms from an EU
 * control plane, ~900 ms from the US), withRetry's backoffs and one deferred
 * capacity recompute and retry, which together stay in single-digit seconds.
 * Short enough that a control plane dying mid-create holds the slot for a
 * minute, not until someone notices.
 */
export const ADMISSION_TTL_S = 60;

export type InflightAdmission =
  // gated=false: the admission statement failed and this create was let
  // through without it (see admitInflight); the caller keeps its old count.
  | { admitted: true; id: string; inflight: number; gated: boolean }
  | { admitted: false; inflight: number; cap: number };

let lastFailLogAt = 0;

/**
 * Admit one create against the org's in-flight cap, or refuse it.
 *
 * FAILS OPEN on a database error: the create proceeds as it did before this
 * gate existed (gated=false, so the caller falls back to its in-transaction
 * count), with a rate-limited error. The in-flight cap is a stampede
 * guard, not a resource or billing cap, and a create path that refuses every
 * create when this one statement fails would turn a guard into an outage. The
 * admission id is still returned, so a statement that committed but lost its
 * answer is consumed or given back like any other.
 */
export async function admitInflight(orgId: string, cap: number): Promise<InflightAdmission> {
  const id = `spa_${ulid()}`;
  try {
    const rows = await db.execute(sql`
      SELECT admitted, inflight FROM sandbox_spawn_admit(${id}, ${orgId}, ${cap}, ${ADMISSION_TTL_S})
    `) as unknown as Array<{ admitted: boolean; inflight: number }>;
    const r = rows[0];
    if (!r) throw new Error('sandbox_spawn_admit returned no row');
    return r.admitted
      ? { admitted: true, id, inflight: Number(r.inflight), gated: true }
      : { admitted: false, inflight: Number(r.inflight), cap };
  } catch (e: any) {
    if (Date.now() - lastFailLogAt > 10_000) {
      lastFailLogAt = Date.now();
      console.error(`[spawn] in-flight admission failed for org=${orgId}, falling back to the in-transaction count: ${e?.message ?? e}`);
    }
    return { admitted: true, id, inflight: -1, gated: false };
  }
}

/**
 * Delete the admission inside the create transaction, in the same commit as the
 * sandbox INSERT. Returns the query (lazy) so the caller can pipeline it with
 * that INSERT on the transaction's connection.
 */
export function consumeInflight(tx: any, orgId: string, id: string) {
  return tx.delete(sandboxSpawnAdmissions)
    .where(and(eq(sandboxSpawnAdmissions.id, id), eq(sandboxSpawnAdmissions.orgId, orgId)));
}

/** Give the slot back after a create that did not commit a sandbox. Never throws. */
export async function releaseInflight(id: string): Promise<void> {
  try {
    await db.delete(sandboxSpawnAdmissions).where(eq(sandboxSpawnAdmissions.id, id));
  } catch (e: any) {
    // The row expires on its own (ADMISSION_TTL_S); this only shortens that.
    console.warn(`[spawn] in-flight admission ${id} not released (expires in <= ${ADMISSION_TTL_S}s): ${e?.message ?? e}`);
  }
}
