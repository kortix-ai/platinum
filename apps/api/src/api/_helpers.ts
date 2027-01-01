import { operationStart, noteOperationStage } from '../reliabilityMetrics';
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
import { commandNotifiedSince, waitForCommandRow, COMMAND_BACKSTOP_MS } from '../sandboxEvents';
import type { SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { isTransientDbConnectionError } from '../dbErrors';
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
 *   const [row] = await db.select().from(templates).where(and(
 *     eq(templates.id, id),
 *     orgScope(auth, templates),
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
 * Replaces the same 8-line poll loop that appeared several times across the
 * route modules.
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
  // The handle to poll ON. Defaults to the shared pool, which is right for
  // every caller that waits with no transaction open.
  //
  // A caller that IS inside a transaction MUST pass its own `tx`, and the
  // reason is a deadlock rather than a style preference: the transaction has
  // one connection checked out for its whole life, and polling the pool here
  // asks for a SECOND one while the first is still held. Once as many of those
  // waits are in flight as the pool has connections, every connection is owned
  // by a transaction that cannot finish without acquiring another — a circular
  // wait that no statement_timeout can break, because between polls no
  // statement is running. It takes out every handler on that pool, not just
  // the one that started it.
  //
  // Polling on the caller's own connection is sound under READ COMMITTED (the
  // default here): each statement takes a fresh snapshot, so the host's commit
  // on host_commands is visible from inside the open transaction.
  handle: { select: typeof db.select } = db,
): Promise<typeof hostCommands.$inferSelect | null> {
  const metric = operationStart();
  let metricOutcome: 'ok' | 'error' | 'deadline' = 'deadline';
  try {
    const deadline = Date.now() + timeoutMs;
    // `pollMs` is now the FLOOR of the backstop, not the tick: the wait parks on
    // the in-process completion event (sandboxEvents.ts) and re-reads once when
    // it fires; the backstop re-read only runs if no event arrives. A missed
    // event costs one backstop interval, never a lost completion.
    const backstop = Math.max(pollMs, COMMAND_BACKSTOP_MS);
    while (Date.now() < deadline) {
      const readAt = Date.now();
      let cmd: typeof hostCommands.$inferSelect | undefined;
      try {
        [cmd] = await handle.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
      } catch (e) {
        // A re-read that lost its pooled connection is retried at the next
        // backstop, not turned into the caller's 503: the command it waits on
        // was already enqueued, so failing here tells the client "not done"
        // about work that is (prod E2E, 2026-10-17: an attach whose mount had
        // landed answered 503, and its retry then hit 409 path_exists). Inside
        // a transaction the connection is gone with it, so that caller fails.
        if (handle !== db || !isTransientDbConnectionError(e)) throw e;
        await new Promise((r) => setTimeout(r, Math.min(backstop, Math.max(1, deadline - Date.now()))));
        continue;
      }
      if (cmd?.status === 'done' || cmd?.status === 'failed') { metricOutcome = cmd.status === 'done' ? 'ok' : 'error'; return cmd; }
      // Completed while the read was in flight: look again now, not a backstop later.
      if (commandNotifiedSince(cmdId, readAt)) continue;
      // The completion hands over the row it committed: no read back.
      const woke = await waitForCommandRow<typeof hostCommands.$inferSelect>(cmdId, Math.min(backstop, Math.max(1, deadline - Date.now())));
      const row = woke.payload;
      if (row?.id === cmdId && (row.status === 'done' || row.status === 'failed')) { metricOutcome = row.status === 'done' ? 'ok' : 'error'; return row; }
    }
    return null;
  } catch (e) { metricOutcome = 'error'; throw e; }
  finally { noteOperationStage(metric, 'host_command_wait', metricOutcome); }
}


/**
 * A 403 for an OAuth-app credential on an account-control route, else null.
 *
 * An OAuth `*` grant is "full account access" through a consent screen any
 * anonymously registered client can show (oauth.ts). It must not turn into a
 * credential that outlives the grant or changes who controls the org: a minted
 * `pt_live_` key survives OAuth and session revocation and carries the
 * `secrets`/`inference` reach OAuth never grants; an invite or role change
 * plants a permanent admin; a repointed webhook hands over the event stream.
 */
export function refuseOAuth(c: { get(k: 'auth'): AuthCtx | undefined; json(b: unknown, s: 403): Response }, what: string): Response | null {
  const auth = c.get('auth');
  if (!auth?.oauth) return null;
  return c.json({ error: `${what} needs an API key or a dashboard session, not an OAuth app's token`, code: 'oauth_forbidden' }, 403);
}

/**
 * A 403 for an API key without '*' on an account-control route, else null. The
 * /v1 scope gate (server.ts) already refuses such a key every account-level
 * route; this holds the rule in the handler too, as trustManagerRefusal does
 * (oidc/service.ts), so a change to the gate cannot open the route.
 */
export function refuseScopedKey(c: { get(k: 'auth'): AuthCtx | undefined; json(b: unknown, s: 403): Response }, what: string): Response | null {
  const scopes = c.get('auth')?.scopes;
  if (!Array.isArray(scopes) || scopes.includes('*')) return null;
  return c.json({ error: `${what} needs an API key with the '*' scope`, code: 'insufficient_scope', required: '*' }, 403);
}
