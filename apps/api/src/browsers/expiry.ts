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
// first, and the browser is marked deleted only once that answered. A sandbox the sandbox API
// will not delete (409 sandbox_has_children: a live fork or child) is paused instead, so the cap
// still holds, and the browser stays as it was.
//
// Region leader only, every minute, one pass at a time: browsers and sandboxes are regional.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { auditRaw } from '../audit';
import type { AuthCtx } from '../auth';
import { BrowserError, deleteBrowser } from './service';
import { LIFETIME_KEY, expiredSql, readLifetime, wokeSql } from './limits';

/** Expired browsers acted on per pass; the next pass takes the rest. */
const EXPIRY_BATCH = 500;
export const EXPIRY_SWEEP_MS = 60_000;
/** last_error of a browser the sweep deleted. */
export const EXPIRED_DELETE = 'deleted at its max_duration_minutes (on_expire "delete")';

type Expired = { id: string; org_id: string; sandbox_id: string; host_id: string | null; lifetime: unknown };
export type ExpiryPass = { paused: string[]; deleted: string[]; skipped?: true };

/** The browser's own org acting on its own browser: the sandbox route checks it as any caller. */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' });

/**
 * A wake from paused (a start after a completed stop the policy did not see) becomes the clock's
 * start, written into started_ms, so a later re-stamp of started_at moves nothing (limits.ts CLOCK).
 */
export async function advanceClocks(): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE sandboxes s
       SET metadata = jsonb_set(s.metadata, ${`{${LIFETIME_KEY},started_ms}`}::text[],
                                to_jsonb(floor(EXTRACT(EPOCH FROM s.started_at) * 1000)::bigint))
      FROM browsers b
     WHERE b.sandbox_id = s.id AND b.deleted_at IS NULL
       AND s.deleted_at IS NULL AND s.state = 'running'
       AND jsonb_typeof(s.metadata -> ${LIFETIME_KEY}) = 'object'
       AND ${wokeSql('s.')}
    RETURNING s.id`) as unknown as { id: string }[];
  return rows.length;
}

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
  await advanceClocks();
  // A browser that failed, never became ready, or is already deleted is left alone.
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, s.id AS sandbox_id, s.host_id, s.metadata -> ${LIFETIME_KEY} AS lifetime
      FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.ready_at IS NOT NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL
       AND s.deleted_at IS NULL AND s.state = 'running'
       AND ${expiredSql('s.')}
     ORDER BY b.id
     LIMIT ${EXPIRY_BATCH}`) as unknown as Expired[];
  for (const r of rows) {
    const lifetime = readLifetime(r.lifetime);
    if (!lifetime) continue;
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
  if (out.paused.length || out.deleted.length) {
    console.log(`[browsers] max_duration_minutes reached: paused ${out.paused.length}, deleted ${out.deleted.length}`);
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

async function expireByDelete(r: Expired): Promise<'deleted' | 'paused' | null> {
  // deleteBrowser stamps deleted_at with this process's clock, after its sandbox delete answered.
  const before = new Date();
  try {
    await deleteBrowser(ownerOf(r.org_id), r.id);
  } catch (e) {
    if (e instanceof BrowserError && e.status === 409) {
      // The sandbox API refuses (a live child): pause it, so the cap holds; the browser stays.
      return await expireByPause(r, `delete refused: ${e.code}`) ? 'paused' : null;
    }
    throw e;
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
