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
//   browsers, how many its pool fits (orgPool.ts, the cap every sandbox create checks), and how
//   many more a create would place now: the pool's room, and no more than the region's hosts
//   take one by one (capacity.ts). The limits also carry the prices a browser bills at now
//   (browserPrices): per GiB of its bytes, and per running hour of its size, so a client shows the
//   real price of a residential exit and of a run instead of a copy that drifts.
//
// The policy rides on the browser's sandbox, as metadata.browser_lifetime, written by the
// browser's own create and reserved to it (browsers/lifetimeKey.ts). A table column would need a
// migration that every open browser PR conflicts with; the sandbox row is read with the browser
// anyway (service.ts SBX_COLS). Only browsers rows join to it.
//
// CLOCK. The policy keeps its own start, started_ms, and nothing infers one. It is written by
// the browser becoming ready (service.ts initialize, so the cap excludes the create's wait) and by
// every explicit start of its sandbox: the start claims of POST /v1/sandboxes/:id/start and
// /resume (lifetimeKey.ts clockRestartSql), which the browsers API's resume and the edge's
// auto-resume (a CDP client connecting to a paused browser) both go through. Every other way to
// running moves nothing: a migration (a stop on the source, a start on the target), auto-heal and
// /restart (they start through /start, but with metadata.restart set), crash recovery, a failed
// stop (stopping -> running), a failed start. sandboxes.started_at is no clock: all of those
// re-stamp it. A failed expiry stop therefore leaves the clock where it was, and the next pass
// stops it again.

import { and, count, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers } from './schema';
import { BROWSER_SANDBOX, browserSpec } from './image';
import { K, browserDefaultPlatform, browserIdleTimeoutDefault, browserVcpuFor } from '../config';
import { meterPrice } from '../meterCharge';
import { quotedPrices } from '../billingFinalize';
import { effectiveOrgPool, orgPoolUsage, regionSupply } from '../orgPool';
import { regionBrowserRoom } from './capacity';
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

type ClockCols = { sandboxCreatedAt?: Date | null };

/** The clock's start (CLOCK above): started_ms, else (a policy written before it) the sandbox's creation. */
export function clockStart(lifetime: Lifetime, sbx: ClockCols): Date | null {
  return lifetime.startedMs !== null ? new Date(lifetime.startedMs) : sbx.sandboxCreatedAt ?? null;
}

/** When a browser in `status` is paused (or deleted) by its policy; null while its clock is not running. */
export function expiresAt(lifetime: Lifetime | null, status: string, sbx: ClockCols): Date | null {
  if (!lifetime || !RUNNING.has(status)) return null;
  const from = clockStart(lifetime, sbx);
  return from ? new Date(from.getTime() + lifetime.maxDurationMinutes * 60_000) : null;
}

/** The sandbox columns the view reads for the policy (service.ts SBX_COLS spreads these). */
export const LIFETIME_COLS = {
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
/** The clock's start as SQL: started_ms as a timestamp, else the sandbox's creation (CLOCK). */
const clockStartSql = (p: '' | 's.') => sql`(CASE WHEN jsonb_typeof(${field(p, 'started_ms')}) = 'number'
      THEN to_timestamp(LEAST(GREATEST((${field(p, 'started_ms')})::text::numeric, 0), 32503680000000) / 1000.0)
      ELSE ${col(p, 'created_at')} END)`;

/** SQL true when a running sandbox has run past its policy. */
export function expiredSql(p: '' | 's.'): SQL {
  const minutes = field(p, 'max_duration_minutes');
  return sql`(CASE WHEN jsonb_typeof(${minutes}) = 'number'
      THEN EXTRACT(EPOCH FROM (now() - ${clockStartSql(p)}))
           >= 60 * LEAST(GREATEST((${minutes})::text::numeric, ${MAX_DURATION_MIN}), ${MAX_DURATION_MAX})
      ELSE false END)`;
}

/** started_ms := now, on a sandbox that carries a policy: the browser became ready (service.ts initialize). */
export async function restartClock(sandboxId: string): Promise<void> {
  await db.execute(restartClockSql(sandboxId));
}

/** restartClock as a statement, for a caller that sends it in its own transaction (service.ts handOutInOneTrip). */
export const restartClockSql = (sandboxId: string): SQL => sql`
    UPDATE sandboxes SET metadata = jsonb_set(metadata, ${`{${LIFETIME_KEY},started_ms}`}::text[],
                                              to_jsonb(floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint))
     WHERE id = ${sandboxId} AND jsonb_typeof(metadata -> ${LIFETIME_KEY}) = 'object'`;

// ── org default idle timeout ────────────────────────────────────────────────

/** The idle timeout a create gets: its own, else the org's default (0 = never). */
export function idleTimeoutFor(auth: AuthCtx, asked: number | undefined): number {
  return asked ?? browserIdleTimeoutDefault(auth.orgId);
}

// ── per-GiB prices ──────────────────────────────────────────────────────────

/**
 * What a browser bills at now, in dollars. Bytes per GiB: the same config reads the egress meter
 * settles with (egressMetering.ts) and usage.ts estimates with. A managed (residential) proxy's
 * bytes are counted in both directions and charged on top of egress. running_hour_usd is one
 * running browser of BROWSER_SANDBOX's size for an hour, at the prices billing settles a sandbox's
 * running time with (billingFinalize.ts quotedPrices): its vCPUs and memory per second, and its
 * disk per GB-hour, which a paused browser keeps paying, but only while flags.bill_storage meters
 * disk (off, disk is free and quotedPrices prices it at 0). A client multiplies it by a run time to
 * show what a browser costs.
 */
export function browserPrices(size: { cpu: number; ram_mb: number; disk_gb: number } = BROWSER_SANDBOX): { residential_gib_usd: number; egress_gib_usd: number; running_hour_usd: number } {
  const p = quotedPrices();
  // `size`: the org's browser (image.ts browserSpec at config.ts browserVcpuFor), billed as the sandbox it is.
  const perSecond = size.cpu * p.cpu + (size.ram_mb / 1024) * p.ram;
  const microsPerHour = perSecond * 3600 + size.disk_gb * p.storage;
  return {
    residential_gib_usd: meterPrice(K.RESIDENTIAL_PRICE) / 1_000_000,
    egress_gib_usd: meterPrice(K.EGRESS_PRICE) / 1_000_000,
    running_hour_usd: microsPerHour / 1_000_000,
  };
}

// ── running count and the org's limit ───────────────────────────────────────

/** The org's browsers whose sandbox runs here now: what a list shows as `running` (or `unresponsive`). */
export async function runningBrowsers(orgId: string): Promise<number> {
  const [{ n }] = await db.select({ n: count() }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    // A pooled browser (warmPool.ts) is not one of the org's running browsers until a create claims it.
    .where(and(eq(browsers.orgId, orgId), isNull(browsers.deletedAt), isNull(browsers.failedAt), isNotNull(browsers.readyAt),
      isNull(browsers.poolKey), isNull(sandboxes.deletedAt), eq(sandboxes.state, 'running')));
  return Number(n);
}

/** Browsers of one size (the org's, default BROWSER_SANDBOX) that fit in `room` of each resource. */
const fit = (room: { cpu: number; ramMb: number; diskGb: number }, size: { cpu: number; ram_mb: number; disk_gb: number } = BROWSER_SANDBOX) => Math.max(0, Math.min(
  Math.floor(room.cpu / size.cpu),
  Math.floor(room.ramMb / size.ram_mb),
  Math.floor(room.diskGb / size.disk_gb),
));

/** `available`: what the org's pool has room for, and no more than the region's hosts take now
 *  (null: the region's room could not be read, and the pool's room stands alone). */
export const availableBrowsers = (poolRoom: number, regionRoom: number | null): number =>
  Math.max(0, regionRoom === null ? poolRoom : Math.min(poolRoom, regionRoom));

const REGION_ROOM_TTL_MS = 30_000;
let regionRoomCache: { at: number; value: number | null } | null = null;

/**
 * The region's room for browsers (capacity.ts), read at most every 30 s, as the org pool reads the
 * region's supply (orgPool.ts regionSupply). A failed read is logged and is null: `available` is
 * then the pool's room alone, as before this bound existed, and the limits still answer.
 */
export async function regionRoom(now = Date.now()): Promise<number | null> {
  if (regionRoomCache && now - regionRoomCache.at < REGION_ROOM_TTL_MS) return regionRoomCache.value;
  let value: number | null = null;
  try { value = await regionBrowserRoom(); }
  catch (e) { console.warn(`[browsers] region room unavailable, available is the pool's room alone: ${(e as Error)?.message ?? e}`); }
  regionRoomCache = { at: now, value };
  return value;
}

/** Test seam: forget the cached region room. */
export function resetRegionRoomCache(): void { regionRoomCache = null; }

/**
 * GET /v1/browsers/limits. A browser is a sandbox, so its limit is the org pool every sandbox
 * create is checked against (orgPool.ts effectiveOrgPool, from the tiers in config.ts):
 * `max_running` is how many browsers that pool fits, a ceiling and no promise of room.
 * `available` is how many more a create would place now: the browsers that fit in the pool
 * beside everything the org holds (its other sandboxes included), and no more than the region's
 * hosts take, each on its own (capacity.ts; read at most every 30 s, and the pool's room alone
 * when it cannot be read). Both are this region's, as the pool is.
 */
export async function browserLimits(auth: AuthCtx) {
  const [running, used, supply, room] = await Promise.all([
    runningBrowsers(auth.orgId), orgPoolUsage(db, auth.orgId), regionSupply(), regionRoom(),
  ]);
  const pool = effectiveOrgPool(auth.orgId, supply);
  const cap = { cpu: pool.maxTotalCpu, ramMb: pool.maxTotalRamMb, diskGb: pool.maxTotalDiskGb };
  // The org's browser size (config.ts browserVcpuFor: 2 vCPU, or 4 for an org granted it).
  const size = browserSpec('headless', browserVcpuFor(auth.orgId)).sandbox;
  return {
    running,
    max_running: fit(cap, size),
    // The region's room is counted in default-size browsers (capacity.ts): a bigger one takes that many of them.
    available: availableBrowsers(fit({ cpu: cap.cpu - used.cpu, ramMb: cap.ramMb - used.ramMb, diskGb: cap.diskGb - used.diskGb }, size),
      room === null ? null : Math.floor((room * BROWSER_SANDBOX.cpu) / size.cpu)),
    browser_size: { cpu: size.cpu, ram_mb: size.ram_mb, disk_gb: size.disk_gb },
    pool: {
      cpu: { used: used.cpu, cap: cap.cpu },
      ram_mb: { used: used.ramMb, cap: cap.ramMb },
      disk_gb: { used: used.diskGb, cap: cap.diskGb },
    },
    default_idle_timeout_minutes: browserIdleTimeoutDefault(auth.orgId),
    // What a create's fingerprint presents when neither it nor its profile names a platform.
    default_platform: browserDefaultPlatform(),
    max_duration_minutes_max: MAX_DURATION_MAX,
    prices: browserPrices(size),
  };
}
