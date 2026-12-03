// The expiry sweep for max_duration_minutes (browsers/limits.ts): a browser whose sandbox has
// run past its policy is paused (on_expire "pause", the default) or deleted (on_expire "delete").
//
// Pause is a stop, the same claim-then-enqueue as auto-stop (reconciler.ts enforceIdleStop) and
// the spend-cap reaper (sandboxBudget.ts): only a sandbox still running and still past its
// policy is claimed, so a concurrent pause, delete or resume loses cleanly, and the stop keeps
// memory and disk. A CDP client that connects later wakes the browser (auto_resume), and its
// clock starts again from that start.
//
// Delete is what the owner asked for on the create. It marks the browsers row, then deletes
// its sandbox through DELETE /v1/sandboxes/:id, exactly as DELETE /v1/browsers/:id does
// (destruction.ts 'browser-expired-delete'). A sandbox delete that fails leaves the sandbox
// running and past its policy, so the next pass tries again.
//
// Region leader only, every minute: browsers and sandboxes are regional.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { auditRaw } from '../audit';
import type { AuthCtx } from '../auth';
import { deleteBrowser } from './service';
import { LIFETIME_KEY, expiredSql, readLifetime } from './limits';

/** Expired browsers acted on per pass; the next pass takes the rest. */
const EXPIRY_BATCH = 500;
export const EXPIRY_SWEEP_MS = 60_000;
/** last_error of a browser the sweep deleted. */
export const EXPIRED_DELETE = 'deleted at its max_duration_minutes (on_expire "delete")';

type Expired = { id: string; org_id: string; sandbox_id: string; host_id: string | null; lifetime: unknown; deleted_at: Date | null };

/** The browser's own org acting on its own browser: the sandbox route checks it as any caller. */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' });

/** One pass. Returns the browsers it paused and deleted. */
export async function reapExpiredBrowsers(): Promise<{ paused: string[]; deleted: string[] }> {
  const out = { paused: [] as string[], deleted: [] as string[] };
  // A browser that failed or never became ready is left alone; a row the sweep already marked
  // deleted comes back only while its sandbox still runs (its sandbox delete failed).
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, s.id AS sandbox_id, s.host_id, s.metadata -> ${LIFETIME_KEY} AS lifetime, b.deleted_at
      FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
     WHERE b.ready_at IS NOT NULL AND b.failed_at IS NULL
       AND (b.deleted_at IS NULL OR b.last_error = ${EXPIRED_DELETE})
       AND s.deleted_at IS NULL AND s.state = 'running'
       AND ${expiredSql('s.')}
     ORDER BY b.id
     LIMIT ${EXPIRY_BATCH}`) as unknown as Expired[];
  for (const r of rows) {
    const lifetime = readLifetime(r.lifetime);
    if (!lifetime) continue;
    try {
      if (lifetime.onExpire === 'delete') {
        if (await expireByDelete(r)) out.deleted.push(r.id);
      } else if (r.deleted_at === null && await expireByPause(r)) {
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

async function expireByPause(r: Expired): Promise<boolean> {
  if (!r.host_id) return false;
  // Re-checked inside the claim: a resume or a new policy since the read wins.
  const commandId = await claimAndEnqueueSandboxStop(db, {
    sandboxId: r.sandbox_id, hostId: r.host_id, extraWhere: expiredSql(''),
  });
  if (!commandId) return false;
  await db.execute(sql`UPDATE browsers SET updated_at = now() WHERE id = ${r.id}`);
  void auditRaw({
    orgId: r.org_id, action: 'browser.expired_pause', resourceType: 'browser', resourceId: r.id,
    actorType: 'system', status: 'ok', metadata: { sandbox_id: r.sandbox_id, lifetime: r.lifetime },
  });
  return true;
}

async function expireByDelete(r: Expired): Promise<boolean> {
  // DESTROY(browser-expired-delete): the owner's on_expire "delete"; the sandbox goes through the sandbox route below.
  await db.execute(sql`
    UPDATE browsers SET deleted_at = now(), updated_at = now(), last_error = COALESCE(last_error, ${EXPIRED_DELETE})
     WHERE id = ${r.id} AND deleted_at IS NULL`);
  // The row is marked, so this only deletes its live sandboxes, through DELETE /v1/sandboxes/:id.
  await deleteBrowser(ownerOf(r.org_id), r.id);
  void auditRaw({
    orgId: r.org_id, action: 'browser.expired_delete', resourceType: 'browser', resourceId: r.id,
    actorType: 'system', status: 'ok', metadata: { sandbox_id: r.sandbox_id, lifetime: r.lifetime },
  });
  return true;
}

let started = false;
/** Region leader only, every EXPIRY_SWEEP_MS. */
export function startBrowserExpirySweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapExpiredBrowsers().catch((e: any) => console.warn(`[browsers] expiry sweep failed: ${e?.message ?? e}`));
  }, EXPIRY_SWEEP_MS).unref?.();
}
