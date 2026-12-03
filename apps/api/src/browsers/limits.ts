// Cost guardrails for Platinum Browsers: a maximum run time, the org's default idle timeout, and
// how many browsers the org runs against how many its pool fits.
//
// A browser left running bills until someone stops it. Three guards bound that:
//
// - max_duration_minutes (create): the longest a browser runs in one go. Its clock starts when
//   its sandbox starts (the create, a resume, or a CDP client waking it), so expires_at is that
//   start plus the duration while it runs, and null while it is paused. Past it the expiry sweep
//   (browsers/expiry.ts) pauses it (on_expire "pause", the default: memory, disk and cookies
//   kept) or deletes it (on_expire "delete").
// - the org's default idle timeout (config.ts browserIdleTimeoutDefault): what a create that
//   names no idle_timeout_minutes gets. 0 (never) unless config says otherwise.
// - GET /v1/browsers/limits and the X-Total-Running header on the list: the org's running
//   browsers, and how many its pool fits (orgPool.ts, the cap every sandbox create checks).
//
// The policy rides on the browser's sandbox, as metadata.browser_lifetime, written by the
// browser's own create. A table column would need a migration that every open browser PR
// conflicts with; the sandbox row is read with the browser anyway (service.ts SBX_COLS).
// Only browsers rows join to it, so a copy of the sandbox carrying the key expires nothing.

import { and, count, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers } from './schema';
import { BROWSER_SANDBOX } from './image';
import { browserIdleTimeoutDefault } from '../config';
import { effectiveOrgPool, orgPoolUsage, regionSupply } from '../orgPool';
import type { AuthCtx } from '../auth';

export const MAX_DURATION_MIN = 1;
/** Seven days: the longest max_duration_minutes a create takes. */
export const MAX_DURATION_MAX = 10_080;
export type OnExpire = 'pause' | 'delete';
export const ON_EXPIRE: readonly OnExpire[] = ['pause', 'delete'];

/** The sandbox metadata key the policy rides in. */
export const LIFETIME_KEY = 'browser_lifetime';
export type Lifetime = { maxDurationMinutes: number; onExpire: OnExpire };

/** The policy as stored, or null when there is none or it is not one (a caller can PATCH sandbox metadata). */
export function readLifetime(raw: unknown): Lifetime | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = (raw as Record<string, unknown>).max_duration_minutes;
  if (typeof m !== 'number' || !Number.isInteger(m) || m < MAX_DURATION_MIN || m > MAX_DURATION_MAX) return null;
  const e = (raw as Record<string, unknown>).on_expire;
  return { maxDurationMinutes: m, onExpire: e === 'delete' ? 'delete' : 'pause' };
}

/** What a browser's sandbox create carries for its policy: nothing without a max_duration_minutes. */
export function lifetimeCreateBody(input: { max_duration_minutes?: number; on_expire?: OnExpire }): { metadata?: Record<string, unknown> } {
  if (input.max_duration_minutes === undefined) return {};
  return { metadata: { [LIFETIME_KEY]: { max_duration_minutes: input.max_duration_minutes, on_expire: input.on_expire ?? 'pause' } } };
}

/** Why a create's policy is refused, or null. on_expire alone has nothing to act on. */
export function lifetimeInputError(input: { max_duration_minutes?: number; on_expire?: OnExpire }): string | null {
  return input.on_expire !== undefined && input.max_duration_minutes === undefined
    ? 'on_expire needs max_duration_minutes'
    : null;
}

/** The statuses whose sandbox is running, so their clock runs. */
const RUNNING = new Set(['running', 'unresponsive']);

/** When a browser in `status` is paused (or deleted) by its policy; null while its clock is not running. */
export function expiresAt(lifetime: Lifetime | null, status: string, startedAt: Date | null, sandboxCreatedAt: Date | null): Date | null {
  if (!lifetime || !RUNNING.has(status)) return null;
  const from = startedAt ?? sandboxCreatedAt;
  return from ? new Date(from.getTime() + lifetime.maxDurationMinutes * 60_000) : null;
}

/** The sandbox columns the view reads for the policy (service.ts SBX_COLS spreads these). */
export const LIFETIME_COLS = {
  startedAt: sandboxes.startedAt,
  sandboxCreatedAt: sandboxes.createdAt,
  lifetime: sql<unknown>`${sandboxes.metadata} -> ${LIFETIME_KEY}`,
};

/** The fields every browser read carries for its policy. */
export function lifetimeView(
  sbx: { startedAt?: Date | null; sandboxCreatedAt?: Date | null; lifetime?: unknown } | null, status: string,
): { max_duration_minutes: number | null; on_expire: OnExpire | null; expires_at: string | null } {
  const lifetime = readLifetime(sbx?.lifetime);
  const at = expiresAt(lifetime, status, sbx?.startedAt ?? null, sbx?.sandboxCreatedAt ?? null);
  return { max_duration_minutes: lifetime?.maxDurationMinutes ?? null, on_expire: lifetime?.onExpire ?? null, expires_at: at?.toISOString() ?? null };
}

/**
 * SQL true when a running sandbox has run past its policy. `p` qualifies the sandboxes columns
 * ('s.' in a join, '' inside the stop claim's UPDATE). The minutes are read only when they are a
 * JSON number, and clamped, so a value a caller PATCHed in can never fail the sweep's query.
 */
export function expiredSql(p: '' | 's.'): SQL {
  const col = (c: string) => sql.raw(`${p}${c}`);
  const minutes = sql`(${col('metadata')} -> ${LIFETIME_KEY} -> 'max_duration_minutes')`;
  return sql`(CASE WHEN jsonb_typeof(${minutes}) = 'number'
      THEN EXTRACT(EPOCH FROM (now() - COALESCE(${col('started_at')}, ${col('created_at')})))
           >= 60 * LEAST(GREATEST((${minutes})::text::numeric, ${MAX_DURATION_MIN}), ${MAX_DURATION_MAX})
      ELSE false END)`;
}

// ── org default idle timeout ────────────────────────────────────────────────

/** The idle timeout a create gets: its own, else the org's default (0 = never). */
export function idleTimeoutFor(auth: AuthCtx, asked: number | undefined): number {
  return asked ?? browserIdleTimeoutDefault(auth.orgId);
}

// ── running count and the org's limit ───────────────────────────────────────

/** The org's browsers whose sandbox runs here now: what a list shows as `running` (or `unresponsive`). */
export async function runningBrowsers(orgId: string): Promise<number> {
  const [{ n }] = await db.select({ n: count() }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(eq(browsers.orgId, orgId), isNull(browsers.deletedAt), isNull(browsers.failedAt), isNotNull(browsers.readyAt),
      isNull(sandboxes.deletedAt), eq(sandboxes.state, 'running')));
  return Number(n);
}

/** Browsers of one size that fit in `room` of each resource. */
const fit = (room: { cpu: number; ramMb: number; diskGb: number }) => Math.max(0, Math.min(
  Math.floor(room.cpu / BROWSER_SANDBOX.cpu),
  Math.floor(room.ramMb / BROWSER_SANDBOX.ram_mb),
  Math.floor(room.diskGb / BROWSER_SANDBOX.disk_gb),
));

/**
 * GET /v1/browsers/limits. A browser is a sandbox, so its limit is the org pool every sandbox
 * create is checked against (orgPool.ts effectiveOrgPool, from the tiers in config.ts):
 * `max_running` is how many browsers that pool fits, `available` how many more fit beside
 * everything the org holds now (its other sandboxes included). Both are this region's, as the
 * pool is.
 */
export async function browserLimits(auth: AuthCtx) {
  const [running, used, supply] = await Promise.all([runningBrowsers(auth.orgId), orgPoolUsage(db, auth.orgId), regionSupply()]);
  const pool = effectiveOrgPool(auth.orgId, supply);
  const cap = { cpu: pool.maxTotalCpu, ramMb: pool.maxTotalRamMb, diskGb: pool.maxTotalDiskGb };
  return {
    running,
    max_running: fit(cap),
    available: fit({ cpu: cap.cpu - used.cpu, ramMb: cap.ramMb - used.ramMb, diskGb: cap.diskGb - used.diskGb }),
    browser_size: { cpu: BROWSER_SANDBOX.cpu, ram_mb: BROWSER_SANDBOX.ram_mb, disk_gb: BROWSER_SANDBOX.disk_gb },
    pool: {
      cpu: { used: used.cpu, cap: cap.cpu },
      ram_mb: { used: used.ramMb, cap: cap.ramMb },
      disk_gb: { used: used.diskGb, cap: cap.diskGb },
    },
    default_idle_timeout_minutes: browserIdleTimeoutDefault(auth.orgId),
    max_duration_minutes_max: MAX_DURATION_MAX,
  };
}
