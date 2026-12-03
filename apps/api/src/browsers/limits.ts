// Cost guardrails for Platinum Browsers: a maximum run time, the org's default idle timeout, and
// how many browsers the org runs against how many its pool fits.
//
// A browser left running bills until someone stops it. Three guards bound that:
//
// - max_duration_minutes (create): the longest a browser runs in one go. Past expires_at the
//   expiry sweep (browsers/expiry.ts) pauses it (on_expire "pause", the default: memory, disk and
//   cookies kept) or deletes it (on_expire "delete"). expires_at is the clock's start plus the
//   duration while the browser runs, and null while it is paused. See CLOCK below.
// - the org's default idle timeout (config.ts browserIdleTimeoutDefault): what a create that
//   names no idle_timeout_minutes gets. 0 (never) unless config says otherwise.
// - GET /v1/browsers/limits and the X-Total-Running header on the list: the org's running
//   browsers, and how many its pool fits (orgPool.ts, the cap every sandbox create checks).
//
// The policy rides on the browser's sandbox, as metadata.browser_lifetime, written by the
// browser's own create and reserved to it (browsers/lifetimeKey.ts). A table column would need a
// migration that every open browser PR conflicts with; the sandbox row is read with the browser
// anyway (service.ts SBX_COLS). Only browsers rows join to it.
//
// CLOCK. The policy keeps its own start, started_ms: set by the create and by an explicit
// resume (resumeBrowser). sandboxes.started_at is no clock: it is re-stamped on every move to
// running, the end of a live migration, a stop that failed (stopping -> running), a re-start
// after a control-plane restart, so reading it would let any of those extend the cap without
// bound (reconciler.ts enforceIdleStop has the same story for auto-stop). The one start the
// policy cannot see is a wake from paused (a CDP client connecting, auto_resume): that is a start
// after a completed stop, so a sandbox whose stopped_at is past started_ms and which runs again
// counts from its started_at, and the sweep writes that into started_ms (advanceClocks), after
// which a re-stamp moves nothing. A stop that fails never stamps stopped_at, so a failed expiry
// stop leaves the clock where it was and the next pass stops it again.

import { and, count, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers } from './schema';
import { BROWSER_SANDBOX } from './image';
import { browserIdleTimeoutDefault } from '../config';
import { effectiveOrgPool, orgPoolUsage, regionSupply } from '../orgPool';
import type { AuthCtx } from '../auth';
import { LIFETIME_KEY, MAX_DURATION_MAX, MAX_DURATION_MIN } from './lifetimeKey';

export { LIFETIME_KEY, MAX_DURATION_MAX, MAX_DURATION_MIN };
export type OnExpire = 'pause' | 'delete';
export const ON_EXPIRE: readonly OnExpire[] = ['pause', 'delete'];

export type Lifetime = { maxDurationMinutes: number; onExpire: OnExpire; startedMs: number | null };

/** The policy as stored, or null when there is none or it is not one. */
export function readLifetime(raw: unknown): Lifetime | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = (raw as Record<string, unknown>).max_duration_minutes;
  if (typeof m !== 'number' || !Number.isInteger(m) || m < MAX_DURATION_MIN || m > MAX_DURATION_MAX) return null;
  const e = (raw as Record<string, unknown>).on_expire;
  const s = (raw as Record<string, unknown>).started_ms;
  return { maxDurationMinutes: m, onExpire: e === 'delete' ? 'delete' : 'pause',
    startedMs: typeof s === 'number' && Number.isSafeInteger(s) && s >= 0 ? s : null };
}

/** What a browser's sandbox create carries for its policy: nothing without a max_duration_minutes. */
export function lifetimeCreateBody(input: { max_duration_minutes?: number; on_expire?: OnExpire }, nowMs = Date.now()): { metadata?: Record<string, unknown> } {
  if (input.max_duration_minutes === undefined) return {};
  return { metadata: { [LIFETIME_KEY]: { max_duration_minutes: input.max_duration_minutes, on_expire: input.on_expire ?? 'pause', started_ms: nowMs } } };
}

/** Why a create's policy is refused, or null. on_expire alone has nothing to act on. */
export function lifetimeInputError(input: { max_duration_minutes?: number; on_expire?: OnExpire }): string | null {
  return input.on_expire !== undefined && input.max_duration_minutes === undefined
    ? 'on_expire needs max_duration_minutes'
    : null;
}

/** The statuses whose sandbox is running, so their clock runs. */
const RUNNING = new Set(['running', 'unresponsive']);

type ClockCols = { startedAt?: Date | null; stoppedAt?: Date | null; sandboxCreatedAt?: Date | null };

/** The clock's start (CLOCK above): started_ms, unless the sandbox completed a stop since and runs again. */
export function clockStart(lifetime: Lifetime, sbx: ClockCols): Date | null {
  const own = lifetime.startedMs !== null ? new Date(lifetime.startedMs) : sbx.sandboxCreatedAt ?? null;
  const { startedAt, stoppedAt } = sbx;
  if (own && startedAt && stoppedAt && stoppedAt > own && startedAt > stoppedAt) return startedAt;
  return own;
}

/** When a browser in `status` is paused (or deleted) by its policy; null while its clock is not running. */
export function expiresAt(lifetime: Lifetime | null, status: string, sbx: ClockCols): Date | null {
  if (!lifetime || !RUNNING.has(status)) return null;
  const from = clockStart(lifetime, sbx);
  return from ? new Date(from.getTime() + lifetime.maxDurationMinutes * 60_000) : null;
}

/** The sandbox columns the view reads for the policy (service.ts SBX_COLS spreads these). */
export const LIFETIME_COLS = {
  startedAt: sandboxes.startedAt,
  stoppedAt: sandboxes.stoppedAt,
  sandboxCreatedAt: sandboxes.createdAt,
  lifetime: sql<unknown>`${sandboxes.metadata} -> ${LIFETIME_KEY}`,
};

/** The fields every browser read carries for its policy. */
export function lifetimeView(
  sbx: (ClockCols & { lifetime?: unknown }) | null, status: string,
): { max_duration_minutes: number | null; on_expire: OnExpire | null; expires_at: string | null } {
  const lifetime = readLifetime(sbx?.lifetime);
  const at = expiresAt(lifetime, status, sbx ?? {});
  return { max_duration_minutes: lifetime?.maxDurationMinutes ?? null, on_expire: lifetime?.onExpire ?? null, expires_at: at?.toISOString() ?? null };
}

// The policy's fields as SQL over the sandboxes columns, `p` qualifying them ('s.' in a join, ''
// inside the stop claim's UPDATE). Each is read only when it is a JSON number, and clamped, so no
// stored value can fail a sweep's query.
const col = (p: '' | 's.', c: string) => sql.raw(`${p}${c}`);
const field = (p: '' | 's.', f: string) => sql`(${col(p, 'metadata')} -> ${LIFETIME_KEY} -> ${f})`;
/** started_ms as a timestamp, else the sandbox's creation (CLOCK). */
const ownStartSql = (p: '' | 's.') => sql`(CASE WHEN jsonb_typeof(${field(p, 'started_ms')}) = 'number'
      THEN to_timestamp(LEAST(GREATEST((${field(p, 'started_ms')})::text::numeric, 0), 32503680000000) / 1000.0)
      ELSE ${col(p, 'created_at')} END)`;
/** SQL true when the sandbox completed a stop after started_ms and runs again: a wake from paused. */
export function wokeSql(p: '' | 's.'): SQL {
  return sql`(${col(p, 'stopped_at')} IS NOT NULL AND ${col(p, 'started_at')} IS NOT NULL
      AND ${col(p, 'stopped_at')} > ${ownStartSql(p)} AND ${col(p, 'started_at')} > ${col(p, 'stopped_at')})`;
}
/** The clock's start as SQL: clockStart. */
const clockStartSql = (p: '' | 's.') => sql`(CASE WHEN ${wokeSql(p)} THEN ${col(p, 'started_at')} ELSE ${ownStartSql(p)} END)`;

/** SQL true when a running sandbox has run past its policy. */
export function expiredSql(p: '' | 's.'): SQL {
  const minutes = field(p, 'max_duration_minutes');
  return sql`(CASE WHEN jsonb_typeof(${minutes}) = 'number'
      THEN EXTRACT(EPOCH FROM (now() - ${clockStartSql(p)}))
           >= 60 * LEAST(GREATEST((${minutes})::text::numeric, ${MAX_DURATION_MIN}), ${MAX_DURATION_MAX})
      ELSE false END)`;
}

/** An explicit resume starts the clock again: started_ms := now, on a sandbox that carries a policy. */
export async function restartClock(sandboxId: string): Promise<void> {
  await db.execute(sql`
    UPDATE sandboxes SET metadata = jsonb_set(metadata, ${`{${LIFETIME_KEY},started_ms}`}::text[],
                                              to_jsonb(floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint))
     WHERE id = ${sandboxId} AND jsonb_typeof(metadata -> ${LIFETIME_KEY}) = 'object'`);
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
