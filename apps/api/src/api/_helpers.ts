// Shared API helpers — extract the patterns repeated across every
// resource handler so they stop drifting.
//
// Before this file existed:
//   - the "bare ADMIN_TOKEN bypasses org isolation, but session-scoped
//     super-admins do NOT" check appeared 41 times (`(auth.role === 'admin'
//     && !auth.sessionId) ? sqlExpr\`true\` : eq(table.orgId, auth.orgId)`)
//   - the "load by id + 404 if missing" snippet appeared 35+ times in
//     sandboxes.ts alone
//
// Centralising these:
//   1. shrinks the codebase (~150 LOC across handlers)
//   2. makes the security boundary explicit (one place to audit org-scope)
//   3. lets us change the policy in one diff if it shifts

import { eq, sql as sqlExpr } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { hostCommands } from '../db/schema';
import type { AuthCtx } from '../auth';

/**
 * The "is this caller allowed to see cross-org data?" predicate.
 *
 * Returns `sqlExpr\`true\`` for bare ADMIN_TOKEN (no session) — that's
 * the ops-script / SDK super-admin path. Session-scoped super-admins
 * (logged into the dashboard) get scoped to their active org so the
 * org-switcher actually changes the visible data.
 *
 * Usage:
 *   const [row] = await db.select().from(volumes).where(and(
 *     eq(volumes.id, id),
 *     orgScope(auth, volumes),
 *   )).limit(1);
 */
export function orgScope(auth: AuthCtx, table: { orgId: any }): SQL {
  return isCrossOrgActor(auth)
    ? sqlExpr`true`
    : eq(table.orgId, auth.orgId);
}

/**
 * The single definition of "this credential may see every org's rows".
 *
 * Bare ADMIN_TOKEN only. Host credentials are excluded twice over — by
 * role ('host' is not 'admin') and by the explicit !hostId — because they are
 * userless machine credentials living on hardware that runs untrusted guests,
 * and a cross-org `true` here is what turned a stolen host key into a reader
 * of (and, via the same predicate on write paths, an actor on) every tenant.
 *
 * Exported so the hand-rolled copies of this predicate stay in lockstep with
 * it; do not re-inline `role === 'admin' && !sessionId` anywhere.
 */
export function isCrossOrgActor(auth: AuthCtx): boolean {
  return auth.role === 'admin' && !auth.sessionId && !auth.hostId;
}

/**
 * Wait for a host_commands row to reach a terminal state ('done' or
 * 'failed'), or return null on timeout.
 *
 * Replaces the same 8-line poll loop that appeared 9 times across
 * sandboxes.ts and volumes.ts.
 *
 * Returns the command row (with status + result + errorMessage) when
 * it reaches terminal state, or null if the timeout elapses first.
 * Caller decides what to do on each branch — usually
 *   if (!cmd)              → 504 'op timed out'
 *   if (cmd.status==='failed') → 500 'op failed: '+cmd.errorMessage
 *   if (cmd.status==='done')   → use cmd.result
 */
/**
 * How long /start and /resume hold the HTTP request open waiting for a
 * sandbox.unarchive before handing the caller a retry instead.
 *
 * Ceiling is Caddy's `response_header_timeout 90s` in front of the API: hold
 * longer and the caller gets a 502 rather than our answer. 45 s leaves room
 * for the pool/capacity checks and the start enqueue that follow.
 *
 * It deliberately does NOT try to cover a whole unarchive — prod p50 is 111 s
 * (multi-GB S3 fetch + tar-zstd extract), p90 167 s. It covers the fast path,
 * where a still-cached local tarball lands in ~3 s. Anything slower converges
 * asynchronously through reconcileStuckArchive instead of racing the boot.
 */
export const UNARCHIVE_INLINE_WAIT_MS = 45_000;

export async function waitForCommand(
  cmdId: string,
  timeoutMs: number,
  pollMs: number = 50,
): Promise<typeof hostCommands.$inferSelect | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
    if (cmd?.status === 'done' || cmd?.status === 'failed') return cmd;
    await Bun.sleep(pollMs);
  }
  return null;
}

