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
 * maximum-run-time clock again, and clears a delete the expiry sweep left pending. Never during a
 * restart (metadata.restart: auto-heal and /restart start through /start too), and never on any
 * other way to running (a migration, crash recovery, a failed stop): those touch no claim here.
 */
export function clockRestartSql(): SQL {
  return sql`metadata = CASE WHEN jsonb_typeof(metadata -> ${LIFETIME_KEY}) = 'object' AND (metadata -> 'restart') IS NULL
      THEN jsonb_set(metadata #- ${`{${LIFETIME_KEY},delete_pending}`}::text[], ${`{${LIFETIME_KEY},started_ms}`}::text[],
                     to_jsonb(floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint))
      ELSE metadata END`;
}
