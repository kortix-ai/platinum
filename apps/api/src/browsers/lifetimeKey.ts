// The sandbox metadata key a browser's maximum run time rides in (browsers/limits.ts), the two
// rules that make it the browsers service's alone, and the start claims' clock restart. A leaf
// module (drizzle only) so the sandbox route can use it without loading the browsers code.
//
// - A caller's `browser_lifetime` is dropped on every create, fork and clone (the create's
//   metadata transform, api/sandboxes.ts), and a copy never carries the source's
//   (UNCARRIED_METADATA): a copy is no browser.
// - Only a create sent through the in-process dispatcher by the browsers service (one that
//   carries the service channel, sandboxes.ts serviceMetadataOf) keeps the one in its body, and
//   only in the shape limits.ts writes. PATCH writes no metadata.

import { sql, type SQL } from 'drizzle-orm';

export const LIFETIME_KEY = 'browser_lifetime';
export const MAX_DURATION_MIN = 1;
/** Seven days: the longest max_duration_minutes a create takes. */
export const MAX_DURATION_MAX = 10_080;

/** The metadata without a caller's browser_lifetime. */
export function dropLifetime(m: Record<string, unknown>): Record<string, unknown> {
  const { [LIFETIME_KEY]: _dropped, ...rest } = m;
  return rest;
}

/** The policy a service create's body carries, in its exact shape, or null. `json` is the raw create body. */
export function serviceLifetime(json: unknown): { max_duration_minutes: number; on_expire: 'pause' | 'delete'; started_ms: number } | null {
  const v = (json as { metadata?: Record<string, unknown> } | null)?.metadata?.[LIFETIME_KEY] as Record<string, unknown> | undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const { max_duration_minutes: m, on_expire: e, started_ms: s } = v;
  if (typeof m !== 'number' || !Number.isInteger(m) || m < MAX_DURATION_MIN || m > MAX_DURATION_MAX) return null;
  if (e !== 'pause' && e !== 'delete') return null;
  if (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 0) return null;
  return { max_duration_minutes: m, on_expire: e, started_ms: s };
}

/**
 * The SET clause the sandbox start claims add (api/sandboxes.ts: POST /:id/start, and POST
 * /:id/resume, which the edge's auto-resume calls): an explicit start starts a browser's
 * maximum-run-time clock again, and cancels a delete the expiry sweep left pending. Never during
 * an active restart (metadata.restart.phase stopping or starting: auto-heal and /restart start
 * through /start too; a finished record stays and blocks nothing), and never on any other way to
 * running (a migration, crash recovery, a failed stop): those touch no claim here.
 */
export function clockRestartSql(): SQL {
  return sql`metadata = CASE WHEN jsonb_typeof(metadata -> ${LIFETIME_KEY}) = 'object'
           AND (metadata -> 'restart' ->> 'phase') IS DISTINCT FROM 'stopping' AND (metadata -> 'restart' ->> 'phase') IS DISTINCT FROM 'starting'
      THEN jsonb_set(metadata #- ${`{${LIFETIME_KEY},delete_pending}`}::text[], ${`{${LIFETIME_KEY},started_ms}`}::text[],
                     to_jsonb(floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint))
      ELSE metadata END`;
}

/** How long the sweep's delete mark holds off starts: a mark older than this was left by a pass that died. */
export const DELETING_HOLD_MS = 5 * 60_000;
/** How far ahead of the database clock a mark may be and still count: past it, a mark is no mark. */
export const DELETING_SKEW_MS = 60_000;

/**
 * True while the expiry sweep holds a pending delete of the browser: metadata.browser_lifetime.deleting,
 * the epoch ms it took the mark (browsers/expiry.ts), for DELETING_HOLD_MS. A mark from more than
 * DELETING_SKEW_MS ahead of the database clock holds nothing, so no stored value can block starts
 * for good. `p` qualifies the columns.
 */
export function deletingSql(p: '' | 's.' = ''): SQL {
  const mark = sql`(${sql.raw(`${p}metadata`)} -> ${LIFETIME_KEY} -> 'deleting')`;
  const nowMs = sql`EXTRACT(EPOCH FROM clock_timestamp()) * 1000`;
  return sql`(CASE WHEN jsonb_typeof(${mark}) = 'number'
      THEN (${mark})::text::numeric >= ${nowMs} - ${DELETING_HOLD_MS}
       AND (${mark})::text::numeric <= ${nowMs} + ${DELETING_SKEW_MS}
      ELSE false END)`;
}

/**
 * Whether a start claim lost to the sweep's delete mark: the start and resume routes then answer
 * 409 sandbox_deleting instead of in_progress (the edge's auto-resume stops on it). `ex` runs the read.
 */
export async function browserDeleting(ex: { execute: (q: SQL) => Promise<unknown> }, sandboxId: string): Promise<boolean> {
  const rows = await ex.execute(sql`SELECT ${deletingSql()} AS deleting FROM sandboxes WHERE id = ${sandboxId}`) as Array<{ deleting?: unknown }>;
  return Array.isArray(rows) && rows[0]?.deleting === true;
}

/** The 409 a start or resume answers while the sweep deletes the browser. */
export const SANDBOX_DELETING = {
  error: 'this browser sandbox is being deleted: at its max_duration_minutes (on_expire "delete"), or at the end of an idle Kernel or Anchor session',
  code: 'sandbox_deleting',
} as const;

/**
 * The WHERE term the sandbox start claims add: no start while the expiry sweep holds a pending
 * delete of the browser. The sweep takes that mark only on a stopped or archived sandbox whose
 * delete is still pending, then deletes. A start that came first cancelled the pending delete
 * (clockRestartSql), so the mark is never taken; a start that comes second loses its claim.
 */
export function notDeletingSql(): SQL {
  return sql`NOT ${deletingSql()}`;
}
