// Central audit-event writer. One funnel for every audit_events row so actor
// attribution (actor_user_id/actor_type), outcome (status) and client source
// are stamped consistently, instead of each call-site hand-rolling an INSERT.
//
// Two write paths:
//   audit(c, action, opts)    — request-scoped: reads AuthCtx from the Hono
//                               context, derives ip/source, marks the request
//                               as audited (the safety net checks that flag).
//   auditRaw(row)             — context-free: for producers with no Hono
//                               context (Stripe webhook, admin-token throttle,
//                               better-auth hooks). Caller supplies the fields.
//
// Delivery: buffered by default — rows queue in-process and flush every ~2s
// or at 100 rows as ONE multi-row INSERT, so hot paths (exec, run_code) don't
// pay a per-request INSERT. Security/admin events that today commit before
// the response keep that guarantee via { sync: true }. Audit writes must
// never fail or block a request: every path swallows errors after logging.
//
// Shutdown: server.ts's gracefulShutdown() calls stopAuditFlush() +
// flushAudit() after the in-flight drain, before sql.end() — do NOT register
// a SIGTERM listener here; it would race the pool close and drop the tail
// buffer on every blue-green deploy.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { auditEvents, auditOutbox } from './db/schema';
import { ulid } from 'ulid';
import { retryIdempotentWrite } from './db/retry';
import { connectionAgeFields } from './dbErrors';
import { clientIp } from './rateLimit';
import type { AuthCtx } from './auth';
import { isAuditedBySender } from './internalRequest';

type AuditStatus = 'ok' | 'denied' | 'error';
type ActorType = 'user' | 'api_key' | 'admin_token' | 'system';

export type AuditRow = {
  /** Of an event that is seen again and again: written once under this id, when it commits before the response (sync). */
  id?: string;
  orgId: string | null;
  apiKeyId?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
  actorUserId?: string | null;
  actorType?: ActorType | null;
  status?: AuditStatus | null;
  source?: 'web' | 'sdk' | 'cli' | 'mcp' | null;
};

const FLUSH_INTERVAL_MS = 2_000;
const FLUSH_AT_ROWS = 100;
// Hard cap so a DB outage can't grow the buffer unboundedly — beyond this,
// oldest rows drop first (audit is best-effort by design; the alternative is
// OOMing the CP because Postgres blipped).
const BUFFER_CAP = 10_000;

type PendingRow = typeof auditEvents.$inferInsert;
let buffer: PendingRow[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
// Single in-flight flush promise. flushAudit() returns THIS when a flush is
// already running, so a caller (esp. gracefulShutdown) that awaits it truly
// blocks until the drain finishes instead of no-oping on the old boolean guard.
let flushInFlight: Promise<void> | null = null;
let droppedSinceLog = 0;

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => { void flushAudit(); }, FLUSH_INTERVAL_MS);
  timer.unref?.();
}

// Postgres jsonb (and text) input rejects U+0000; a single NUL in one buffered
// row's metadata/text would otherwise fail the whole multi-row INSERT and drop
// the batch (up to 499 unrelated rows) — an unauthenticated attacker can force
// this via a NUL in a failed-login email. Strip NUL at the boundary.
const stripNul = (s: string) => (s.indexOf('\0') === -1 ? s : s.replace(/\0/g, ''));

// Largest metadata one audit row stores, as UTF-8 JSON. Prod's largest over a
// day was 1,394 B; a caller-sized value (a key list, a long name) has no other
// bound, and every row is buffered in process and shipped to the global DB.
export const AUDIT_META_MAX_BYTES = 16 * 1024;
const AUDIT_META_SUMMARY_KEYS = 20;
const AUDIT_META_SUMMARY_KEY_CHARS = 128;

export function sanitizeMeta(m: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!m) return {};
  try {
    const json = JSON.stringify(m, (_k, v) => (typeof v === 'string' ? stripNul(v) : v));
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes <= AUDIT_META_MAX_BYTES) return JSON.parse(json);
    // Over the cap: say so and keep the shape, never the contents. Keys are
    // trimmed too (one key can be as large as the value it names), and the
    // impersonation stamp audit() adds survives: it is who acted, not payload.
    const summary: Record<string, unknown> = {
      truncated: true,
      bytes,
      keys: Object.keys(m).slice(0, AUDIT_META_SUMMARY_KEYS).map((k) => stripNul(k).slice(0, AUDIT_META_SUMMARY_KEY_CHARS)),
    };
    if (typeof m.impersonated_by === 'string') summary.impersonated_by = stripNul(m.impersonated_by).slice(0, AUDIT_META_SUMMARY_KEY_CHARS);
    return summary;
  } catch { return {}; }
}

// Distinguish a transient DB fault (connection dropped/refused — retry the
// whole batch next tick) from a permanent per-row fault (constraint/data error
// like a bad FK or an un-strippable value — drop just that row).
function isTransient(e: any): boolean {
  const code = String(e?.code ?? '');
  return /CONNECT|ECONNREFUSED|ETIMEDOUT|CONNECTION|CLOSED/i.test(code) || code.startsWith('08');
}

/** Drain the buffer. Single-flight; never throws. */
export function flushAudit(): Promise<void> {
  if (flushInFlight) return flushInFlight;
  if (buffer.length === 0) return Promise.resolve();
  flushInFlight = (async () => {
    try {
      while (buffer.length > 0) {
        const batch = buffer.splice(0, 500);
        try {
          await dbGlobal.insert(auditEvents).values(batch);
        } catch {
          // The batch failed as a unit. Retry per-row so one poison/constraint
          // row can't take out its 499 neighbours; on a connection-level fault
          // requeue the remainder and stop (next tick retries, BUFFER_CAP sheds
          // if the outage is long).
          let dropped = 0;
          for (let i = 0; i < batch.length; i++) {
            try { await dbGlobal.insert(auditEvents).values(batch[i]); }
            catch (e2: any) {
              if (isTransient(e2)) { buffer.unshift(...batch.slice(i)); return; }
              dropped++;
            }
          }
          if (dropped) console.warn(`[audit] dropped ${dropped}/${batch.length} unwritable rows`);
        }
      }
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

/** Stop the periodic flush. Called from gracefulShutdown before the final flush. */
export function stopAuditFlush(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

function enqueue(row: PendingRow) {
  if (buffer.length >= BUFFER_CAP) {
    buffer.shift();
    if (++droppedSinceLog % 500 === 1) {
      console.warn(`[audit] buffer at cap (${BUFFER_CAP}), shedding oldest rows (${droppedSinceLog} dropped)`);
    }
  }
  buffer.push(row);
  ensureTimer();
  if (buffer.length >= FLUSH_AT_ROWS) void flushAudit();
}

function toInsert(r: AuditRow): PendingRow {
  return {
    id: r.id ?? `aud_${ulid()}`,
    orgId: r.orgId,
    apiKeyId: r.apiKeyId ?? null,
    action: stripNul(r.action),
    resourceType: r.resourceType ?? null,
    resourceId: r.resourceId ? stripNul(r.resourceId) : null,
    metadata: sanitizeMeta(r.metadata),
    ip: r.ip ?? null,
    actorUserId: r.actorUserId ?? null,
    actorType: r.actorType ?? null,
    status: r.status ?? null,
    source: r.source ?? null,
    // Stamp event time at enqueue, NOT flush time — otherwise buffered rows all
    // get the flush timestamp and can sort AFTER a later sync row, inverting the
    // timeline in /v1/audit.
    createdAt: new Date(),
  };
}

/** Context-free write. Buffered unless sync. Never throws. */
export async function auditRaw(row: AuditRow, opts?: { sync?: boolean }): Promise<void> {
  const insert = toInsert(row);
  if (opts?.sync) {
    // The guarantee a sync audit buys is "durably recorded before the response".
    // In the home region that is one local INSERT. In ANY OTHER region the same
    // INSERT is a transatlantic round trip on the request path — ~90 ms per
    // create/stop/start/delete when the link is healthy, and a 5 s stall per
    // call when it is not (us-east, 2026-09-17, Frankfurt firewalled off:
    // create 50 s, stop 5.1 s). So keep the guarantee and move where it is
    // paid: commit the row HERE, durably, and let auditOutboxShip.ts carry it
    // to the global audit_events. The id travels with it, so shipping is
    // idempotent and the event can be neither lost nor duplicated.
    if (GLOBAL_DB_IS_SEPARATE) {
      try {
        await db.insert(auditOutbox).values({ id: insert.id as string, payload: insert as unknown as Record<string, unknown> }).onConflictDoNothing({ target: auditOutbox.id });
        nudgeAuditShipper();
        return;
      } catch (e: any) {
        // The REGIONAL database failing is this region's own outage; fall
        // through to the global write rather than dropping a security event.
        console.warn('[audit] regional outbox write failed, trying the global database:', e?.message);
      }
    }
    // The id was minted in toInsert, before the first attempt, so a repeat after
    // a dropped connection (the first may have committed) lands one row.
    try {
      await retryIdempotentWrite(() => dbGlobal.insert(auditEvents).values(insert).onConflictDoNothing({ target: auditEvents.id }));
    } catch (e: any) { console.warn(`[audit] sync write failed:${connectionAgeFields(e)}`, e?.message); }
    return;
  }
  enqueue(insert);
}

/** A synchronous create audit that can follow COMMIT on its owned connection.
 * The unpredictable marker is set inside the creation transaction. PostgreSQL
 * rolls it back on every failed/aborted COMMIT; a previous checkout's marker
 * cannot authorize this row. The same row ID is used by the idempotent fallback.
 * This never buffers and is only completed by the route AFTER creation commits. */
export function createAuditTail(c: any, resourceId: string) {
  return lifecycleAuditTail(c, resourceId, 'sandbox.create');
}

/** DELETE uses the identical post-COMMIT event contract, outside its independent
 * financial transaction so either tail can fail without erasing the other. */
export function deleteAuditTail(c: any, resourceId: string) {
  return lifecycleAuditTail(c, resourceId, 'sandbox.delete', sql`nullif(current_setting('pt.delete_terminal_facts',true),'')::jsonb->>'id'=${resourceId}`);
}

function lifecycleAuditTail(c: any, resourceId: string, action: string, admitted = sql`true`) {
  // Its sender has its own record of it: no row, as with audit().
  if (c.req?.raw && isAuditedBySender(c.req.raw)) {
    return { token: crypto.randomUUID(), query: sql`SELECT 1 WHERE false`, async finish(_replies: Promise<PromiseSettledResult<any>[]>) { c.set('audited', true); } };
  }
  const auth = c.get('auth') as AuthCtx;
  const actor = ctxActor(c);
  const row = toInsert({
    orgId: auth.orgId, apiKeyId: auth.apiKeyId, action,
    resourceType: 'sandbox', resourceId, status: 'ok',
    metadata: auth.impersonatedBy ? { impersonated_by: auth.impersonatedBy } : {},
    ip: actor.ip, actorUserId: actor.actorUserId, actorType: actor.actorType, source: actor.source,
  });
  const token = crypto.randomUUID();
  const guard = sql`current_setting('pt.committed_audit', true) = ${token} AND ${admitted}`;
  const query = GLOBAL_DB_IS_SEPARATE
    ? sql`INSERT INTO ${auditOutbox} (id, payload)
        SELECT ${row.id}, ${JSON.stringify(row)}::jsonb WHERE ${guard}
        ON CONFLICT (id) DO NOTHING`
    : sql`INSERT INTO ${auditEvents}
        (id, org_id, api_key_id, action, resource_type, resource_id, metadata, ip,
         actor_user_id, actor_type, status, source, created_at)
        SELECT ${row.id}, ${row.orgId}, ${row.apiKeyId}, ${row.action}, ${row.resourceType},
          ${row.resourceId}, ${JSON.stringify(row.metadata)}::jsonb, ${row.ip},
          ${row.actorUserId}, ${row.actorType}, ${row.status}, ${row.source}, ${row.createdAt!.toISOString()}
        WHERE ${guard} ON CONFLICT (id) DO NOTHING`;
  return {
    token, query,
    async finish(replies: Promise<PromiseSettledResult<any>[]>) {
      c.set('audited', true);
      const [reply] = await replies;
      if (reply?.status === 'fulfilled' && reply.value.count === 1) {
        if (GLOBAL_DB_IS_SEPARATE) nudgeAuditShipper();
        return;
      }
      // Tail failure does not undo success. Retry exactly the same event ID,
      // including when its acknowledgement went away after the INSERT landed.
      if (GLOBAL_DB_IS_SEPARATE) {
        try {
          await retryIdempotentWrite(() => db.insert(auditOutbox).values({
            id: row.id as string, payload: row as unknown as Record<string, unknown>,
          }).onConflictDoNothing({ target: auditOutbox.id }));
          nudgeAuditShipper();
          return;
        } catch (e: any) { console.warn('[audit] regional outbox write failed, trying the global database:', e?.message); }
      }
      try {
        await retryIdempotentWrite(() => dbGlobal.insert(auditEvents).values(row).onConflictDoNothing({ target: auditEvents.id }));
      } catch (e: any) { console.warn(`[audit] sync write failed:${connectionAgeFields(e)}`, e?.message); }
    },
  };
}

// Set by auditOutboxShip.startAuditOutboxShipper() so a sync audit can wake the
// shipper instead of waiting up to its poll interval. A no-op on a control
// plane that is not the region leader, and before the shipper starts.
let nudgeAuditShipper: () => void = () => {};
export function setAuditShipperNudge(fn: () => void) { nudgeAuditShipper = fn; }

export function actorTypeOf(auth: AuthCtx): ActorType {
  if (auth.sessionId) return 'user';
  if (auth.apiKeyId?.startsWith('bootstrap:')
    || auth.apiKeyId?.startsWith('bootstrap-cache:')) return 'system';
  if (auth.hostId || auth.cacheNodeId) return 'system';
  if (auth.apiKeyId) return 'api_key';
  if (auth.role === 'admin') return 'admin_token';
  return 'system';
}

// Best-effort client classification. Sessions are browsers ('web'); for
// bearer callers we only claim 'cli'/'sdk' when the User-Agent says so —
// anything else stays NULL rather than guessing.
export function sourceOf(auth: AuthCtx, headers: Headers): AuditRow['source'] {
  if (auth.sessionId) return 'web';
  const ua = (headers.get('user-agent') ?? '').toLowerCase();
  if (!ua) return null;
  // pt-mcp/ MUST be checked before the cli branch: the cli regex requires `pt/`
  // or `pt-cli/` (a `/` immediately after the optional `-cli`), so `pt-mcp/`
  // does not match it — but keep mcp first so the ordering is intentional, not
  // incidental, if either regex is ever loosened.
  if (/\bpt-mcp\//.test(ua)) return 'mcp';
  if (/\bpt(-cli)?\/|platinum-cli/.test(ua)) return 'cli';
  if (/platinum-sdk|platinum-python|platinum-ts/.test(ua)) return 'sdk';
  return null;
}

// Derive the actor/source/ip fields from a Hono context for the handful of
// call-sites that write via auditRaw with an explicit orgId (org create,
// invite accept — where the audited org differs from auth.orgId).
export function ctxActor(c: any): {
  actorUserId: string | null; actorType: ActorType; source: AuditRow['source'];
  ip: string; apiKeyId: string | null; impersonatedBy?: string;
} {
  const auth = c.get('auth') as AuthCtx;
  const headers: Headers = c.req.raw.headers;
  return {
    actorUserId: auth.userId ?? null,
    actorType: actorTypeOf(auth),
    source: sourceOf(auth, headers),
    ip: clientIp(headers),
    apiKeyId: auth.apiKeyId,
    impersonatedBy: auth.impersonatedBy,
  };
}

type AuditOpts = {
  /** See AuditRow. */
  id?: string;
  /** Owner-org override for internal admin operations on another org's resource. */
  orgId?: string;
  resourceType?: string;
  resourceId?: string | null;
  status?: AuditStatus;
  metadata?: Record<string, unknown>;
  /** Commit before returning — for security/admin events that must not sit
   *  in the lossy buffer (matches the pre-helper awaited-INSERT semantics). */
  sync?: boolean;
  /** Written also for a request whose sender has its own record of it (internalRequest.ts): something counts these rows. */
  always?: boolean;
};

/**
 * Request-scoped audit write. Reads AuthCtx from the context, stamps
 * actor/ip/source, and marks the request audited so the safety net skips it.
 * Buffered by default; pass { sync: true } to commit before the response.
 */
export async function audit(c: any, action: string, opts: AuditOpts = {}): Promise<void> {
  try {
    c.set('audited', true);
    // An in-process request whose sender writes the row for it (internalRequest.ts).
    if (!opts.always && c.req?.raw && isAuditedBySender(c.req.raw)) return;
    const auth = c.get('auth') as AuthCtx | undefined;
    if (!auth) return; // public-path callers have nothing to attribute
    await auditAs(auth, c.req.raw.headers, action, opts);
  } catch (e: any) {
    console.warn('[audit] write failed:', e?.message);
  }
}

/** audit() for a caller with the identity and the client's headers but no request context. Never throws. */
export async function auditAs(auth: AuthCtx, headers: Headers, action: string, opts: AuditOpts = {}): Promise<void> {
  try {
    const metadata = { ...(opts.metadata ?? {}) };
    if (auth.impersonatedBy) metadata.impersonated_by = auth.impersonatedBy;
    await auditRaw({
      id: opts.id,
      orgId: opts.orgId ?? auth.orgId,
      apiKeyId: auth.apiKeyId,
      action,
      resourceType: opts.resourceType ?? null,
      resourceId: opts.resourceId ?? null,
      metadata,
      ip: clientIp(headers),
      actorUserId: auth.userId ?? null,
      actorType: actorTypeOf(auth),
      status: opts.status ?? 'ok',
      source: sourceOf(auth, headers),
    }, { sync: opts.sync });
  } catch (e: any) {
    console.warn('[audit] write failed:', e?.message);
  }
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Per-operation data-plane surfaces (in-guest file I/O). These are NOT
// control-plane actions — the audit boundary excludes them (a busy sandbox
// does thousands of file ops), so the safety net must not emit one
// unaudited_mutation row per call and bury the real events. exec/run_code DO
// audit themselves and never reach the net.
//
// expose/start/stop/pause/resume are added for the same reason: they audit a
// clean event (sandbox.expose / .start / .stop / .pause) on a REAL state change,
// but agents re-call them idempotently thousands of times (a no-op re-expose of
// an already-exposed port, a re-start of an already-running box) and those
// no-ops return early BEFORE the audit(), so each one was landing as an
// unaudited_mutation. At kortix's rate that was ~88% of the audit log and
// crushed real retention to ~90 min. Skipping the net here keeps every genuine
// lifecycle/expose event (handler-audited) and drops only the duplicate no-ops.
// /v1/inference: one row per model call would drown the log; usage is in billing_events.
const NET_SKIP = /^\/v1\/(sandboxes\/[^/]+\/(files|watch|fs|expose|start|stop|pause|resume)\b|inference\/)/;

/**
 * Safety net: any mutating /v1/* request that completes without an audit()
 * call gets a generic `unaudited_mutation` row, so a new endpoint can't
 * silently skip auditing. Register IMMEDIATELY after authMiddleware and
 * BEFORE the spend gate — the gate's 402s must land here as 'denied'.
 * Skips: unauthenticated requests (public paths / 401s — nothing to
 * attribute, and org_id NULL rows from anonymous spam are worse than
 * nothing), redirects (the /v1/orgs 308 aliases replay onto the canonical
 * path, which audits for real), and 404/405 (path noise, not actions).
 */
export async function auditSafetyNet(c: any, next: any): Promise<void> {
  await next();
  try {
    if (!MUTATING.has(c.req.method)) return;
    if (c.get('audited')) return;
    if (isAuditedBySender(c.req.raw)) return;
    const auth = c.get('auth') as AuthCtx | undefined;
    if (!auth) return;
    const status: number = c.res?.status ?? 0;
    if (status >= 300 && status < 400) return;
    if (status === 405) return;
    // A REFUSAL IS NOT AN UNAUDITED MUTATION.
    //
    // This net exists so a new endpoint cannot silently skip auditing. 409 and
    // 429 are the two statuses that categorically mean the opposite: the
    // request was turned away and nothing changed. 429 never reaches a handler
    // at all (the limiter answers first); 409 is a guard-clause refusal that
    // returns before any write.
    //
    // MEASURED ON PROD, 24 h to 2026-09-23 — 1,846 rows under this action:
    //
    //     429  1,012  54.8%   rate limited / org_template_quota_exceeded
    //     409    785  42.5%   state conflict (archive an archiving box, …)
    //     404     22          202      6      400/422/503/504  17
    //
    // Not one of them mutated anything, and the six 202s were the template
    // admission dedup returning an EXISTING template early. So the action's own
    // name was wrong for 100% of what it recorded, while the thing it is for —
    // a handler that writes and forgets to audit — would have been one row in a
    // thousand.
    //
    // This is the second time this net has drowned itself: the NET_SKIP comment
    // below records the last round at "~88% of the audit log", which "crushed
    // real retention to ~90 min". Retention is the reason to care. An audit log
    // that rolls over in 90 minutes cannot answer a question asked tomorrow.
    //
    // 401/402/403 stay — the docstring above promises the spend gate's 402s land
    // here as 'denied', and an authorization refusal on a mutating path is a
    // security signal even though it, too, changed nothing.
    if (status === 409 || status === 429) return;
    // A 404 from a route MISS (app.notFound sets route_miss) is path noise; a
    // 404 from a matched handler is a real outcome — often a cross-tenant probe
    // disguised as not-found by org-scoping — which we DO want to capture.
    if (status === 404 && c.get('route_miss')) return;
    const path = new URL(c.req.url).pathname;
    if (NET_SKIP.test(path)) return;
    const headers: Headers = c.req.raw.headers;
    const metadata: Record<string, unknown> = { method: c.req.method, path, http_status: status };
    if (auth.impersonatedBy) metadata.impersonated_by = auth.impersonatedBy;
    await auditRaw({
      orgId: auth.orgId,
      apiKeyId: auth.apiKeyId,
      action: 'unaudited_mutation',
      resourceType: 'http',
      resourceId: `${c.req.method} ${path}`,
      metadata,
      ip: clientIp(headers),
      actorUserId: auth.userId ?? null,
      actorType: actorTypeOf(auth),
      status: status < 400 ? 'ok' : (status === 401 || status === 402 || status === 403 ? 'denied' : 'error'),
      source: sourceOf(auth, headers),
    });
  } catch (e: any) {
    console.warn('[audit] safety net failed:', e?.message);
  }
}

// Test hooks — the buffer is module state; tests need to inspect/drain it
// without a DB. Not for production use.
export const _test = {
  bufferSize: () => buffer.length,
  drain: () => { const b = buffer; buffer = []; return b; },
  stop: stopAuditFlush,
};
