// The expiry sweep for max_duration_minutes (browsers/limits.ts): a browser whose sandbox has
// run past its policy is paused (on_expire "pause", the default) or deleted (on_expire "delete").
//
// Pause is a stop, the same claim-then-enqueue as auto-stop (reconciler.ts enforceIdleStop) and
// the spend-cap reaper (sandboxBudget.ts): only a sandbox still running and still past its
// policy is claimed, so a concurrent pause, delete or resume loses cleanly, and the stop keeps
// memory and disk. A stop that fails leaves the clock where it was (limits.ts CLOCK), so the
// next pass stops it again.
//
// Delete is what the owner asked for on the create, done exactly as DELETE /v1/browsers/:id
// does it (service.ts deleteBrowser): its sandbox is deleted through DELETE /v1/sandboxes/:id
// first, and the browser is marked deleted only once that answered (destruction.ts
// 'browser-expired-delete'). A sandbox the sandbox API will not delete while it has a live child
// (409 sandbox_has_children: a fork or child sandbox) is paused instead, so the cap still holds,
// and its delete is left pending (delete_pending: the epoch ms of the last try). Each pass retries
// the pending deletes of paused browsers, least recently tried first (a bounded batch), until the
// child is gone. Any start of the sandbox cancels the pending delete (lifetimeKey.ts
// clockRestartSql). A retry first takes the `deleting` mark, atomically, only on a sandbox still
// stopped or archived and still pending; the start claims refuse while that mark holds
// (notDeletingSql), so an owner's resume and the sweep's delete never both win. Any other refusal
// (a transient 409 such as memory_fork_in_progress, a 5xx) leaves the browser as it was, so the
// next pass tries again.
//
// A persist browser (persist.ts) saves into its profile before either: its save-then-stop runs off
// the pass (persist.ts startPersistStop), so one slow save never holds up the other browsers'
// expiry. The same pass stops idle persist browsers, which the reconciler's idle sweep leaves to it.
//
// Region leader only, every minute, one pass at a time: browsers and sandboxes are regional.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { auditRaw } from '../audit';
import type { AuthCtx } from '../auth';
import { BrowserError, deleteBrowser } from './service';
import { LIFETIME_KEY, expiredSql, readLifetime } from './limits';
import { deletingSql } from './lifetimeKey';
import { PERSIST_SAVE_BUDGET_MS, saveBeforeStop, startPersistStop, stopIdlePersistBrowsers } from './persist';

/** Expired browsers acted on per pass; the next pass takes the rest. */
const EXPIRY_BATCH = 500;
/** Paused browsers whose expiry delete waits on a child, retried per pass. */
const PENDING_BATCH = 100;
/** Test seams: the pending batch, and a step run between the pending read and each claim. */
export const __expiryTest: { pendingBatch: number; beforeTake?: (sandboxId: string) => Promise<void> } = { pendingBatch: PENDING_BATCH };
export const EXPIRY_SWEEP_MS = 60_000;
/** last_error of a browser the sweep deleted. */
export const EXPIRED_DELETE = 'deleted at its max_duration_minutes (on_expire "delete")';

type Expired = { id: string; org_id: string; sandbox_id: string; host_id: string | null; lifetime: unknown; persist?: boolean; profile_id?: string | null };
/** `persisting`: persist browsers whose save-then-stop (expiry, or the idle timeout) this pass started. */
export type ExpiryPass = { paused: string[]; deleted: string[]; persisting?: string[]; skipped?: true };

/** The browser's own org acting on its own browser: the sandbox route checks it as any caller. */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' });

let inFlight = false;

/** One pass. Returns the browsers it paused and deleted; `skipped` when a pass is still running. */
export async function reapExpiredBrowsers(): Promise<ExpiryPass> {
  if (inFlight) return { paused: [], deleted: [], skipped: true };
  inFlight = true;
  try {
    return await pass();
  } finally {
    inFlight = false;
  }
}

async function pass(): Promise<ExpiryPass> {
  const out: ExpiryPass = { paused: [], deleted: [] };
  // A browser that failed, never became ready, or is already deleted is left alone.
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, s.id AS sandbox_id, s.host_id, s.metadata -> ${LIFETIME_KEY} AS lifetime, b.persist, b.profile_id
      FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.ready_at IS NOT NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL
       AND s.deleted_at IS NULL AND s.state = 'running'
       AND ${expiredSql('s.')}
     ORDER BY b.id
     LIMIT ${EXPIRY_BATCH}`) as unknown as Expired[];
  for (const r of rows) {
    const lifetime = readLifetime(r.lifetime);
    if (!lifetime) continue;
    if (r.persist) {
      // The delete saves first itself (service.ts deleteBrowser); a pause is saved here.
      const b = { id: r.id, orgId: r.org_id, profileId: r.profile_id ?? null, persist: true, sandboxId: r.sandbox_id };
      const work = lifetime.onExpire === 'delete' ? () => expireByDelete(r, { saveBudgetMs: PERSIST_SAVE_BUDGET_MS }) : async () => {
        const release = await saveBeforeStop(b, PERSIST_SAVE_BUDGET_MS);
        try { await expireByPause(r); } finally { await release(); }
      };
      if (startPersistStop(r.id, r.org_id, work)) (out.persisting ??= []).push(r.id);
      continue;
    }
    try {
      if (lifetime.onExpire === 'delete') {
        const done = await expireByDelete(r);
        if (done === 'deleted') out.deleted.push(r.id);
        else if (done === 'paused') out.paused.push(r.id);
      } else if (await expireByPause(r)) {
        out.paused.push(r.id);
      }
    } catch (e: any) {
      console.warn(`[browsers] expiry of ${r.id} failed (retried next pass): ${e?.message ?? e}`);
    }
  }
  // Deletes that waited on a live child, on browsers the fallback paused.
  const pending = await db.execute(sql`
    SELECT b.id, b.org_id, s.id AS sandbox_id, s.host_id, s.metadata -> ${LIFETIME_KEY} AS lifetime
      FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.ready_at IS NOT NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL
       AND s.deleted_at IS NULL AND s.state IN ('stopped', 'archived')
       AND jsonb_typeof(s.metadata -> ${LIFETIME_KEY} -> 'delete_pending') = 'number'
       AND (s.metadata -> ${LIFETIME_KEY} ->> 'on_expire') = 'delete'
     ORDER BY (s.metadata -> ${LIFETIME_KEY} -> 'delete_pending')::text::numeric, b.id
     LIMIT ${__expiryTest.pendingBatch}`) as unknown as Expired[];
  for (const r of pending) {
    try {
      await __expiryTest.beforeTake?.(r.sandbox_id);
      if (!await takeDeleting(r.sandbox_id)) continue;   // resumed (or taken) since the read
      if (await expireByDelete(r, { pending: true }) === 'deleted') out.deleted.push(r.id);
    } catch (e: any) {
      await releaseDeleting(r.sandbox_id);
      console.warn(`[browsers] pending expiry delete of ${r.id} failed (retried next pass): ${e?.message ?? e}`);
    }
  }
  // Idle persist browsers: saved, then stopped (persist.ts).
  try {
    const idle = await stopIdlePersistBrowsers();
    if (idle.length) (out.persisting ??= []).push(...idle);
  } catch (e: any) {
    console.warn(`[browsers] idle persist browsers not swept (retried next pass): ${e?.message ?? e}`);
  }
  if (out.paused.length || out.deleted.length || out.persisting?.length) {
    console.log(`[browsers] max_duration_minutes reached: paused ${out.paused.length}, deleted ${out.deleted.length}; persist browsers saving then stopping ${out.persisting?.length ?? 0}`);
  }
  return out;
}

async function expireByPause(r: Expired, why?: string): Promise<boolean> {
  if (!r.host_id) return false;
  // Re-checked inside the claim: a resume or a new policy since the read wins.
  const commandId = await claimAndEnqueueSandboxStop(db, {
    sandboxId: r.sandbox_id, hostId: r.host_id, extraWhere: expiredSql(''),
  });
  if (!commandId) return false;
  await db.execute(sql`UPDATE browsers SET updated_at = now() WHERE id = ${r.id}`);
  void auditRaw({
    orgId: r.org_id, action: 'browser.expired_pause', resourceType: 'browser', resourceId: r.id,
    actorType: 'system', status: 'ok', metadata: { sandbox_id: r.sandbox_id, lifetime: r.lifetime, ...(why ? { why } : {}) },
  });
  return true;
}

const nowMs = sql`to_jsonb(floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)`;

/** The pending delete's mark, taken only on a sandbox still stopped or archived, still pending, and not held by another pass. */
async function takeDeleting(sandboxId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE sandboxes SET metadata = jsonb_set(metadata, ${`{${LIFETIME_KEY},deleting}`}::text[], ${nowMs})
     WHERE id = ${sandboxId} AND deleted_at IS NULL AND state IN ('stopped', 'archived')
       AND jsonb_typeof(metadata -> ${LIFETIME_KEY} -> 'delete_pending') = 'number'
       AND NOT ${deletingSql()}
    RETURNING id`) as unknown as { id: string }[];
  return rows.length > 0;
}
async function releaseDeleting(sandboxId: string): Promise<void> {
  await db.execute(sql`UPDATE sandboxes SET metadata = metadata #- ${`{${LIFETIME_KEY},deleting}`}::text[]
                        WHERE id = ${sandboxId} AND (metadata -> ${LIFETIME_KEY} -> 'deleting') IS NOT NULL`);
}

async function expireByDelete(r: Expired, opts: { pending?: boolean; saveBudgetMs?: number } = {}): Promise<'deleted' | 'paused' | null> {
  // deleteBrowser stamps deleted_at with this process's clock, after its sandbox delete answered.
  const before = new Date();
  try {
    // DESTROY(browser-expired-delete): the owner's on_expire "delete"; the sandbox goes through DELETE /v1/sandboxes/:id first.
    await deleteBrowser(ownerOf(r.org_id), r.id, opts.saveBudgetMs);
  } catch (e) {
    if (!(e instanceof BrowserError) || e.code !== 'sandbox_has_children') throw e;
    // A live child keeps the sandbox: the delete stays pending, stamped with this try, only while
    // the sandbox is still in the state this path read (a resume since then cancelled it), and a
    // running one is paused so the cap holds.
    await db.execute(sql`
      UPDATE sandboxes
         SET metadata = CASE WHEN state IN ${opts.pending ? sql`('stopped', 'archived')` : sql`('running', 'stopping')`}
               THEN jsonb_set(metadata #- ${`{${LIFETIME_KEY},deleting}`}::text[], ${`{${LIFETIME_KEY},delete_pending}`}::text[], ${nowMs})
               ELSE metadata #- ${`{${LIFETIME_KEY},deleting}`}::text[] END
       WHERE id = ${r.sandbox_id} AND jsonb_typeof(metadata -> ${LIFETIME_KEY}) = 'object'`);
    if (opts.pending) return null;
    return await expireByPause(r, 'delete refused: sandbox_has_children') ? 'paused' : null;
  }
  // Only a row this pass marked deleted gets the reason, the count and the audit row.
  const marked = await db.execute(sql`
    UPDATE browsers SET last_error = ${EXPIRED_DELETE}
     WHERE id = ${r.id} AND deleted_at >= ${before.toISOString()}::timestamptz AND last_error IS NULL
    RETURNING id`) as unknown as { id: string }[];
  if (!marked.length) return null;
  void auditRaw({
    orgId: r.org_id, action: 'browser.expired_delete', resourceType: 'browser', resourceId: r.id,
    actorType: 'system', status: 'ok', metadata: { sandbox_id: r.sandbox_id, lifetime: r.lifetime },
  });
  return 'deleted';
}

let started = false;
/** Region leader only, every EXPIRY_SWEEP_MS; a pass still running makes the next one a no-op. */
export function startBrowserExpirySweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapExpiredBrowsers().catch((e: any) => console.warn(`[browsers] expiry sweep failed: ${e?.message ?? e}`));
  }, EXPIRY_SWEEP_MS).unref?.();
}
