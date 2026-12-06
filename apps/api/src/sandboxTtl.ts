// A sandbox's hard lifetime: `ttl_seconds` on POST /v1/sandboxes and PATCH
// /v1/sandboxes/:id, stored as sandboxes.expires_at. Past it the sandbox is
// DELETED (not stopped): its compute, disk and billing end, whatever its state.
//
//   create   expires_at = the create's start + ttl_seconds, written by the
//            create's own INSERT (api/sandboxes.ts), so it commits with the
//            sandbox: no committed sandbox that asked for a lifetime is without
//            one. A replay answers the row's current value.
//   PATCH    expires_at = now() + ttl_seconds (expiresAtSql), in the same
//            UPDATE as every other field of that PATCH, on a live row only: a
//            refused PATCH changes nothing, and a deleted sandbox is a 404.
//            A new lifetime from now, so a caller extends (or shortens) what
//            is left, never past TTL_MAX_S from the moment it asks.
//   sweep    the region leader deletes every live sandbox past its expires_at
//            through DELETE /v1/sandboxes/:id, in-process, as the org's owner
//            (reapExpiredSandboxes): the same delete the owner would send, so
//            billing, volumes, secrets and audit close the way they always do.
//            Each delete names the expires_at the sweep read, and the route
//            admits it only while the row still holds that value (row-locked):
//            a lifetime extended after the read is never deleted. A delete the
//            route refuses (a live child, a transition in flight, a changed
//            lifetime) is tried again on a later pass. Passes walk the expired
//            set in (expires_at, id) order from where the previous pass
//            stopped, wrapping round, so refused rows cannot hold the batch.
//
// The column is nullable: a sandbox that never set ttl_seconds has no lifetime.

import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client';
import { auditRaw } from './audit';
import type { AuthCtx } from './auth';

export const TTL_MIN_S = 60;
/** One day: the longest lifetime one create or PATCH sets. */
export const TTL_MAX_S = 86_400;
export const ttlSecondsSchema = z.number().int().min(TTL_MIN_S).max(TTL_MAX_S);
/** How often the leader looks for expired sandboxes. */
export const TTL_SWEEP_MS = 30_000;
/** Deletes per pass; the next pass takes the rest. */
const TTL_BATCH = 200;
/** Deletes in flight at once within a pass. */
const TTL_CONCURRENCY = 8;

/** Why a ttl_seconds value is refused, or null. Absent (undefined) is no lifetime and never refused. */
export function ttlRefusal(v: unknown): string | null {
  if (v === undefined) return null;
  return ttlSecondsSchema.safeParse(v).success ? null : `ttl_seconds must be an integer from ${TTL_MIN_S} to ${TTL_MAX_S}`;
}

/** expires_at for a lifetime of `ttlSeconds` starting at `fromMs` (the create's). */
export const expiresAtFor = (ttlSeconds: number, fromMs = Date.now()) => new Date(fromMs + ttlSeconds * 1000);

/** expires_at for a lifetime of `ttlSeconds` from now, on the database's clock (the sweep's): PATCH's. */
export const expiresAtSql = (ttlSeconds: number): SQL => sql`now() + make_interval(secs => ${ttlSeconds})`;

/** The wire form of expires_at. */
export const expiresAtJson = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

// ── the sweep ───────────────────────────────────────────────────────────────

/** The org itself, its owner: the delete it would send. */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] } as AuthCtx);

/**
 * Deletes one expired sandbox. `observed` is expires_at as the sweep read it,
 * as full-precision text (a JS Date would drop the microseconds now() has).
 */
type Deleter = (auth: AuthCtx, sandboxId: string, observed: string) => Promise<{ status: number; body: any }>;
/** DELETE /v1/sandboxes/:id in-process (compat/core/dispatch.ts), admitted only while expires_at is still `observed`. Loaded lazily: the dispatcher mounts the whole sandbox route. */
const routeDelete: Deleter = async (auth, id, observed) => {
  const { internalRequest } = await import('./compat/core/dispatch');
  // DESTROY(sandbox-ttl-expiry): the lifetime its owner set at create (ttl_seconds), admitted only while expires_at is still `observed`.
  return internalRequest<any>(auth, 'DELETE', `/${id}`, undefined, undefined, undefined, { deleteIfExpiresAt: observed });
};
/** Test seam: the delete the sweep sends. */
export const __ttlTest: { deleter: Deleter } = { deleter: routeDelete };

export type TtlPass = { deleted: string[]; refused: Array<{ id: string; status: number; code?: string }>; skipped?: true };
/** `exact`: expires_at as Postgres text, full precision, for the delete's guard and the cursor. */
type ExpiredRow = { id: string; org_id: string; expires_at: Date | string; exact: string };
let inFlight = false;
/** Where the last full pass stopped: the next one starts after it. Null = from the start. */
let cursor: { at: string; id: string } | null = null;

const EXPIRED = sql`expires_at IS NOT NULL AND deleted_at IS NULL AND expires_at <= now() AND state <> 'deleted'`;
const readExpired = async (where: SQL, limit: number) => await db.execute(sql`
  SELECT id, org_id, expires_at, expires_at::text AS exact FROM sandboxes
   WHERE ${EXPIRED} AND ${where}
   ORDER BY expires_at, id
   LIMIT ${limit}`) as unknown as ExpiredRow[];

/**
 * The next `limit` expired sandboxes in (expires_at, id) order, starting after
 * the previous pass's last row and wrapping round to the oldest. Every expired
 * row is reached within ceil(expired / limit) passes, however many are refused.
 */
async function nextExpired(limit: number): Promise<ExpiredRow[]> {
  const from = cursor;
  const rows = from
    ? await readExpired(sql`(expires_at, id) > (${from.at}::timestamptz, ${from.id})`, limit)
    : await readExpired(sql`true`, limit);
  if (from && rows.length < limit) {
    rows.push(...await readExpired(sql`(expires_at, id) <= (${from.at}::timestamptz, ${from.id})`, limit - rows.length));
  }
  const last = rows[rows.length - 1];
  cursor = rows.length === limit && last ? { at: last.exact, id: last.id } : null;
  return rows;
}

/** One pass: delete up to `limit` live sandboxes past expires_at. */
export async function reapExpiredSandboxes(limit = TTL_BATCH): Promise<TtlPass> {
  if (inFlight) return { deleted: [], refused: [], skipped: true };
  inFlight = true;
  try {
    const rows = await nextExpired(limit);
    const out: TtlPass = { deleted: [], refused: [] };
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const r = rows[next++]!;
        try {
          const res = await __ttlTest.deleter(ownerOf(r.org_id), r.id, r.exact);
          // 404: gone already (its owner deleted it first). Nothing left to do.
          if (res.status < 300 || res.status === 404) {
            out.deleted.push(r.id);
            if (res.status < 300) void auditRaw({
              orgId: r.org_id, action: 'sandbox.expired_delete', resourceType: 'sandbox', resourceId: r.id,
              actorType: 'system', status: 'ok', metadata: { expires_at: expiresAtJson(r.expires_at) },
            });
          } else {
            out.refused.push({ id: r.id, status: res.status, code: res.body?.code });
          }
        } catch (e: any) {
          out.refused.push({ id: r.id, status: 0, code: String(e?.message ?? e).slice(0, 120) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(TTL_CONCURRENCY, rows.length) }, worker));
    if (out.deleted.length || out.refused.length) {
      console.log(`[ttl] expired sandboxes: deleted ${out.deleted.length}, refused ${out.refused.length}`
        + (out.refused.length ? ` (${out.refused.slice(0, 5).map((x) => `${x.id} ${x.status}${x.code ? ` ${x.code}` : ''}`).join(', ')})` : ''));
    }
    return out;
  } finally {
    inFlight = false;
  }
}

let started = false;
/** Region leader only (sandboxes are regional), every TTL_SWEEP_MS; a pass still running makes the next one a no-op. */
export function startSandboxExpirySweep(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapExpiredSandboxes().catch((e: any) => console.warn(`[ttl] expiry sweep failed: ${e?.message ?? e}`));
  }, TTL_SWEEP_MS).unref?.();
}
