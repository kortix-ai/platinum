// Per-USER spend limits — a HARD monthly cap on what a single member may spend
// within an org. Mirrors the per-org machinery in spendLimits.ts, but keyed by
// (orgId, userId) and stored in the user_spend_limits table. Over the cap, that
// user's spend-increasing API calls 402 (same gate as the org limit, in
// server.ts). Period is calendar-month-UTC, identical to the org limit.
//
// Pieces (mirror spendLimits.ts):
//   1. evaluateUserSpendLimits() — per-cycle sweep from billing.ts's 60s sampler:
//      computes each capped user's period spend, refreshes the gate cache,
//      advances the period at month rollover, fires 50/80/90/100% emails (deduped).
//   2. isUserOverLimit(orgId, userId) — O(1) gate lookup. Fail-OPEN: a user with
//      no cap row is never in the cache, so never blocked.
//   3. getUserLimit / setUserLimit / listUserLimits — read/write for the
//      /v1/billing/user-limits endpoints; setUserLimit refreshes the cache inline.
//   4. sumOtherUserLimitMicros — for the set-time validation that the sum of
//      per-member caps can't exceed the org's usage_limit.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { getUserSpendMicros } from './billing';
import { volumeUserPeriodSpend, volumeUserPeriodSql } from './volumeMeteringUsage';
import { usagePeriod, usageMicros } from './usageSource';
import type { Executor } from './billingFinalize';
import { monthStartMs } from './spendLimits';
import { CLAIM_CHECK_UNJOINED } from './settlementClaimCheck';
import { GATE_MAX_AGE_MS, staleGatePolicy, warnStaleGate, verdictWithoutRead, type GateVerdict } from './spendGatePolicy';
import { cachedLocal, localIsGuardOnly } from './spendLocalCache';
import { sendEmail, appBaseUrl } from './email/client';
import { renderUsageEmail } from './email/templates/usageLimit';

const LIMIT_THRESHOLDS: { pct: number; bit: number }[] = [
  { pct: 50, bit: 1 },
  { pct: 80, bit: 2 },
  { pct: 90, bit: 4 },
  { pct: 100, bit: 8 },
];

// Gate cache: "orgId:userId" → over-limit flag. Only capped users ever land here
// (the sweep + setUserLimit populate it), so a missing key == "no cap, never
// block". Same fail-open contract as spendLimits.overLimitCache.
type GateEntry = GateVerdict;
const userOverLimitCache = new Map<string, GateEntry>();
const ck = (orgId: string, userId: string) => `${orgId}:${userId}`;

/** Bounded-cardinality gate health, for /metrics. Never per-member. */
export function userSpendGateDiagnostics(now = Date.now()) {
  const period = monthStartMs(now);
  let blocked = 0, stale = 0, oldestMs = 0;
  for (const e of userOverLimitCache.values()) {
    if (e.over) blocked++;
    if (e.periodStart !== period || now - e.at > GATE_MAX_AGE_MS) stale++;
    oldestMs = Math.max(oldestMs, now - e.at);
  }
  return { entries: userOverLimitCache.size, blocked, stale, oldestMs,
           staleOpenedByAge: gateCounters.staleAge, staleOpenedByPeriod: gateCounters.stalePeriod };
}

const gateCounters = { staleAge: 0, stalePeriod: 0 };

/** Test seam: a member's gate entry as it is. */
export function __userGateEntry(orgId: string, userId: string): GateEntry | undefined { return userOverLimitCache.get(ck(orgId, userId)); }

/** Test seam. Nothing in production may clear the gate. */
export function __resetUserSpendGate(): void {
  userOverLimitCache.clear();
  gateCounters.staleAge = 0;
  gateCounters.stalePeriod = 0;
}

export interface UserLimit {
  usageLimitMicros: number | null;
  periodSpendMicros: number;
  periodStart: string;
}

/**
 * The request gate's check. True ONLY when this member is known-over their cap
 * FOR THE CURRENT PERIOD, on a verdict computed recently enough to mean it.
 *
 * Same defect and same fix as the org gate (spendLimits.isOverLimit): a bare
 * boolean carried neither the period it was computed for nor when, so a `true`
 * from the 31st kept 402-ing that member on the 1st, and an evaluator that was
 * failing left it in place indefinitely. Both staleness checks fail OPEN — the
 * documented contract for this cache — and are counted so it is visible.
 */
export function isUserOverLimit(orgId: string, userId: string, now = Date.now()): boolean {
  const e = userOverLimitCache.get(ck(orgId, userId));
  if (!e || !e.over) return false;
  // Another period is always open: the member's spend really did reset.
  if (e.periodStart !== monthStartMs(now)) { gateCounters.stalePeriod++; return false; }
  if (now - e.at > GATE_MAX_AGE_MS) {
    gateCounters.staleAge++;
    const policy = staleGatePolicy();
    // The per-member gate moves with the org gate deliberately: they are
    // refreshed by the same sweep, so an evaluator that cannot keep up expires
    // both, and an operator who has chosen a posture for one has chosen it for
    // both. A split would be a second thing to reason about for no benefit.
    warnStaleGate('user', `${orgId}/${userId}`, now - e.at, policy, now);
    return policy === 'last_known';
  }
  return true;
}

// A member's period spend across every region: the larger of what this
// database metered for them and the global billing_usage_period_user, which
// every region's settlement outbox writes while the accumulator sink is on.
// The org-level counterpart, and why it is the larger, is
// spendLimits.orgPeriodSpendMicros. The volume side is the same pair for the
// volumes this member created (volumes.created_by): this region's receipts
// against volume_accrued_micros, each the larger on its own. The global side
// includes this region's 'user' accruals still waiting in the settlement
// outbox, exactly as the org figure does (pendingUserAccrualSql).
type UserSides = { sandbox: number; volume: number };

/** This region's own rows for the member: the month-long aggregate. */
async function localUserSpend(orgId: string, userId: string, periodStartMs: number, ex: Executor): Promise<UserSides> {
  const [local, localVolume] = await Promise.all([
    getUserSpendMicros(orgId, userId, periodStartMs, ex),
    volumeUserPeriodSpend(orgId, periodStartMs, ex, userId),
  ]);
  return { sandbox: Number(local ?? 0), volume: localVolume.get(userId) ?? 0 };
}

/** The global member row plus this region's unshipped 'user' accruals. */
async function shippedUserSpend(orgId: string, userId: string, periodStartMs: number, ex: Executor): Promise<UserSides> {
  const rows = await ex.execute(sql`
      WITH pend AS (${pendingUserAccrualSql(orgId, periodStartMs, userId)})
      SELECT COALESCE(g.accrued_micros, 0) + COALESCE(p.micros, 0)            AS accrued_micros,
             COALESCE(g.volume_accrued_micros, 0) + COALESCE(p.vol_micros, 0) AS volume_accrued_micros
        FROM (SELECT 1) one
        LEFT JOIN billing_usage_period_user g
          ON g.org_id = ${orgId} AND g.user_id = ${userId}
         AND g.period_start = ${new Date(periodStartMs).toISOString()}::timestamptz
        LEFT JOIN pend p ON p.user_id = ${userId}
    `) as any[];
  const g = rows[0];
  return { sandbox: Number(g?.accrued_micros ?? 0), volume: Number(g?.volume_accrued_micros ?? 0) };
}

const combineUser = (local: UserSides, shipped: UserSides) =>
  Math.round(Math.max(local.sandbox, shipped.sandbox) + Math.max(local.volume, shipped.volume));

export async function userPeriodSpendMicros(
  orgId: string, userId: string, periodStartMs: number, ex: Executor = db,
): Promise<number> {
  const [local, shipped] = await Promise.all([
    localUserSpend(orgId, userId, periodStartMs, ex),
    shippedUserSpend(orgId, userId, periodStartMs, ex),
  ]);
  return combineUser(local, shipped);
}

/**
 * userPeriodSpendMicros, fast: the member's global row + pending at once, the
 * month-long local aggregate off the request path where it is only a guard
 * (spendLocalCache.ts, and spendLimits.orgPeriodSpendFast for the reasoning).
 */
export async function userPeriodSpendFast(
  orgId: string, userId: string, periodStartMs: number, opts: { budgetMs?: number; ex?: Executor } = {},
): Promise<number> {
  const ex = opts.ex ?? db;
  if (!localIsGuardOnly()) return userPeriodSpendMicros(orgId, userId, periodStartMs, ex);
  const [shipped, local] = await Promise.all([
    shippedUserSpend(orgId, userId, periodStartMs, ex),
    cachedLocal(`user:${orgId}:${userId}:${periodStartMs}`, () => localUserSpend(orgId, userId, periodStartMs, ex), opts.budgetMs ?? 400),
  ]);
  return combineUser(local ?? { sandbox: 0, volume: 0 }, shipped);
}

async function userLowerBound(orgId: string, userId: string, periodStartMs: number): Promise<number | null> {
  try {
    const s = await shippedUserSpend(orgId, userId, periodStartMs, db);
    return Math.round(s.sandbox + s.volume);
  } catch {
    return null;
  }
}

/** On a failed spend read: keep what is known (spendGatePolicy.verdictWithoutRead), never spend = 0. */
async function keepUserVerdict(orgId: string, userId: string, limit: number, periodStartMs: number): Promise<void> {
  const next = verdictWithoutRead(userOverLimitCache.get(ck(orgId, userId)), limit, periodStartMs, await userLowerBound(orgId, userId, periodStartMs));
  if (next) userOverLimitCache.set(ck(orgId, userId), next);
}

// This region's 'user' accruals not yet applied to billing_usage_period_user,
// per member, split the way the shipper applies them (kind 'volume' to the
// volume column). Same rule as spendLimits.pendingOrgAccruals: a claimed row is
// already applied, and only unshipped rows are read.
function pendingUserAccrualSql(orgId: string, periodStartMs: number, userId?: string) {
  return sql`
    SELECT o.user_id,
           COALESCE(SUM(o.micros) FILTER (WHERE o.kind <> 'volume'), 0) AS micros,
           COALESCE(SUM(o.micros) FILTER (WHERE o.kind = 'volume'), 0)  AS vol_micros
      FROM billing_settlement_outbox o
     WHERE o.shipped_at IS NULL AND o.target = 'user' AND o.org_id = ${orgId} AND o.user_id IS NOT NULL
       ${userId === undefined ? sql`` : sql`AND o.user_id = ${userId}`}
       AND o.period_start = ${new Date(periodStartMs).toISOString()}::timestamptz
       AND ${CLAIM_CHECK_UNJOINED}
     GROUP BY o.user_id`;
}

// Read a user's cap + their spend so far this period.
export async function getUserLimit(orgId: string, userId: string): Promise<UserLimit> {
  const rows = (await db.execute(sql`
    SELECT usage_limit_micros FROM user_spend_limits
     WHERE org_id = ${orgId} AND user_id = ${userId} LIMIT 1
  `)) as any[];
  const startMs = monthStartMs();
  const spend = await userPeriodSpendFast(orgId, userId, startMs);
  const lim = rows[0]?.usage_limit_micros;
  return {
    usageLimitMicros: lim == null ? null : Number(lim),
    periodSpendMicros: spend,
    periodStart: new Date(startMs).toISOString(),
  };
}

// Set/clear a user's cap (null clears → row deleted). Refreshes the gate cache
// inline so a raised/cleared cap takes effect on the very next request.
export async function setUserLimit(
  orgId: string,
  userId: string,
  usageLimitMicros: number | null,
  // Optional executor so the caller can run this inside the same transaction as
  // its Σ(caps) ≤ org cap check, under an advisory lock. Read-then-write across
  // two connections let two concurrent PUTs both observe the old allocation and
  // both pass, landing a total above the org cap.
  ex: Executor = db,
): Promise<void> {
  if (usageLimitMicros == null) {
    await ex.execute(sql`DELETE FROM user_spend_limits WHERE org_id = ${orgId} AND user_id = ${userId}`);
    // Only touch the cache when we own the write. Inside a caller's transaction
    // the DELETE is not committed yet, so clearing here would unblock the member
    // on the strength of a transaction that may still roll back. The caller
    // refreshes after commit instead (refreshUserOverLimit).
    if (ex === db) userOverLimitCache.delete(ck(orgId, userId));
    return;
  }
  await ex.execute(sql`
    INSERT INTO user_spend_limits (org_id, user_id, usage_limit_micros, period_start, alerted_mask, updated_at)
    VALUES (${orgId}, ${userId}, ${usageLimitMicros}, ${new Date(monthStartMs()).toISOString()}::timestamptz, 0, now())
    ON CONFLICT (org_id, user_id) DO UPDATE SET
      usage_limit_micros = ${usageLimitMicros},
      updated_at = now()
  `);
  // Cache refresh needs a month-to-date aggregate. When a transaction was
  // passed, that read must NOT happen here: the caller is inside a transaction
  // holding one pooled connection plus an advisory lock, and issuing a query on
  // the outer pool from there means one request occupying two connections while
  // its peers queue on the lock still holding theirs. Under a burst that can
  // exhaust the pool and stall every DB-backed request. The caller refreshes
  // after commit instead — see refreshUserOverLimit.
  if (ex === db) await refreshUserOverLimit(orgId, userId, usageLimitMicros);
}

/**
 * Recompute one user's gate entry. Safe to call after a transaction has
 * committed; never call it while holding one.
 */
export async function refreshUserOverLimit(
  orgId: string,
  userId: string,
  usageLimitMicros?: number | null,
): Promise<void> {
  let limit = usageLimitMicros;
  if (limit === undefined) {
    const rows = (await db.execute(sql`
      SELECT usage_limit_micros FROM user_spend_limits
       WHERE org_id = ${orgId} AND user_id = ${userId} LIMIT 1
    `)) as any[];
    limit = rows[0]?.usage_limit_micros == null ? null : Number(rows[0].usage_limit_micros);
  }
  if (limit == null) { userOverLimitCache.delete(ck(orgId, userId)); return; }
  const startMs = monthStartMs();
  let spend: number;
  try {
    spend = await userPeriodSpendFast(orgId, userId, startMs);
  } catch (e: any) {
    await keepUserVerdict(orgId, userId, limit, startMs);
    console.warn(`[user-spend-limits] ${orgId}/${userId}: spend not read (${e?.message ?? e}); last verdict kept`);
    return;
  }
  userOverLimitCache.set(ck(orgId, userId), { over: spend >= limit, periodStart: startMs, at: Date.now(), limit, spend });
}

/**
 * Every member cap in an org plus every member's period spend, in exactly TWO
 * queries — one row-per-user cap read and one `GROUP BY user_id` aggregate.
 *
 * Replaces the per-member fan-out the /user-limits endpoint used to do: it ran
 * `getUserLimit` inside an unbounded `Promise.all` over the member list, i.e.
 * 2 queries per member (1 + 2×200 = 401 round trips for a 200-member org) with
 * up to N *concurrent* month-long billing_events aggregates — 500 of them for a
 * 500-member org, all hitting the same index at once. One owner opening the
 * Billing tab could saturate the pool.
 *
 * Returns a Map keyed by user_id. A member absent from the map has no cap and no
 * attributed spend; the caller supplies the member list (and its names/roles), so
 * a capped user who has since left the org still appears here and can be spotted.
 */
export interface BulkUserLimit {
  usageLimitMicros: number | null;
  periodSpendMicros: number;
}
export interface UserLimitsBulk {
  periodStart: string;
  byUser: Map<string, BulkUserLimit>;
}

export async function getUserLimitsBulk(orgId: string): Promise<UserLimitsBulk> {
  const startMs = monthStartMs();
  const [capRows, spendRows] = await Promise.all([
    db.execute(sql`
      SELECT user_id, usage_limit_micros FROM user_spend_limits
       WHERE org_id = ${orgId} AND usage_limit_micros IS NOT NULL
    `) as Promise<any[]>,
    // MUST match billing.ts getUserSpendMicros exactly: storage rows hold
    // GiB-SECONDS at a per-GiB-HOUR price, so they are divided by 3600 while
    // cpu/ram rows are not. A reader that forgets the divisor over-counts storage
    // by 3600x (see billing.storage.test.ts, which fences every reader). This is
    // enforcement (per-member cap), so it reads usagePeriod — EXACT, not
    // apportioned — the same as getUserSpendMicros. Then, per member, the larger
    // of that and every region's accruals, as userPeriodSpendMicros does.
    db.execute(sql`
      WITH loc AS (
        SELECT user_id,
               COALESCE(SUM(${usageMicros()}), 0) AS micros
          FROM ${usagePeriod(startMs, orgId)} usage_events
         WHERE org_id = ${orgId}
           AND user_id IS NOT NULL
         GROUP BY user_id
      ), gship AS (
        SELECT user_id, accrued_micros AS micros, volume_accrued_micros AS vol_micros FROM billing_usage_period_user
         WHERE org_id = ${orgId} AND period_start = ${new Date(startMs).toISOString()}::timestamptz
      ), pend AS (
        ${pendingUserAccrualSql(orgId, startMs)}
      ), glob AS (
        -- Every region's shipped accruals plus this region's still in the outbox.
        SELECT COALESCE(gship.user_id, pend.user_id) AS user_id,
               COALESCE(gship.micros, 0) + COALESCE(pend.micros, 0)         AS micros,
               COALESCE(gship.vol_micros, 0) + COALESCE(pend.vol_micros, 0) AS vol_micros
          FROM gship FULL JOIN pend ON pend.user_id = gship.user_id
      ), vloc AS (
        -- Volume receipts, by the member who created each volume. Per member,
        -- the larger of these and glob.vol_micros, as userPeriodSpendMicros does.
        ${volumeUserPeriodSql(orgId, startMs)}
      ), sb AS (
        SELECT COALESCE(loc.user_id, glob.user_id) AS user_id,
               GREATEST(COALESCE(loc.micros, 0), COALESCE(glob.micros, 0)) AS micros,
               COALESCE(glob.vol_micros, 0) AS vol_micros
          FROM loc FULL JOIN glob ON glob.user_id = loc.user_id
      )
      SELECT COALESCE(sb.user_id, vloc.user_id) AS user_id,
             COALESCE(sb.micros, 0) + GREATEST(COALESCE(vloc.micros, 0), COALESCE(sb.vol_micros, 0)) AS micros
        FROM sb FULL JOIN vloc ON vloc.user_id = sb.user_id
    `) as Promise<any[]>,
  ]);

  const byUser = new Map<string, BulkUserLimit>();
  const ensure = (userId: string): BulkUserLimit => {
    let e = byUser.get(userId);
    if (!e) { e = { usageLimitMicros: null, periodSpendMicros: 0 }; byUser.set(userId, e); }
    return e;
  };
  for (const r of capRows) ensure(r.user_id as string).usageLimitMicros = Number(r.usage_limit_micros);
  for (const r of spendRows) ensure(r.user_id as string).periodSpendMicros = Math.round(Number(r.micros ?? 0));
  return { periodStart: new Date(startMs).toISOString(), byUser };
}

// All capped users in an org + each one's spend this period. Powers the Org-tab
// list and the set-time over-allocation validation. Backed by the bulk reader, so
// it is 2 queries regardless of how many members are capped (it used to issue one
// month-long aggregate per capped user, concurrently).
export async function listUserLimits(orgId: string): Promise<{ userId: string; usageLimitMicros: number; periodSpendMicros: number }[]> {
  const { byUser } = await getUserLimitsBulk(orgId);
  const out: { userId: string; usageLimitMicros: number; periodSpendMicros: number }[] = [];
  for (const [userId, v] of byUser) {
    if (v.usageLimitMicros == null) continue;   // spend-only rows aren't "capped users"
    out.push({ userId, usageLimitMicros: v.usageLimitMicros, periodSpendMicros: v.periodSpendMicros });
  }
  return out;
}

// Sum of all member caps in an org EXCEPT one user (the one being set). Used to
// validate that Σ(caps) stays within the org's usage_limit at set-time.
export async function sumOtherUserLimitMicros(orgId: string, exceptUserId: string, ex: Executor = db): Promise<number> {
  const rows = (await ex.execute(sql`
    SELECT COALESCE(SUM(usage_limit_micros), 0) AS total FROM user_spend_limits
     WHERE org_id = ${orgId} AND user_id <> ${exceptUserId} AND usage_limit_micros IS NOT NULL
  `)) as any[];
  return Math.round(Number(rows[0]?.total ?? 0));
}

// Sum of ALL member caps in an org. Used when setting the ORG cap, to refuse
// lowering it below what's already allocated across members.
export async function sumUserLimitMicros(orgId: string, ex: Executor = db): Promise<number> {
  const rows = (await ex.execute(sql`
    SELECT COALESCE(SUM(usage_limit_micros), 0) AS total FROM user_spend_limits
     WHERE org_id = ${orgId} AND usage_limit_micros IS NOT NULL
  `)) as any[];
  return Math.round(Number(rows[0]?.total ?? 0));
}

// Per-cycle sweep over every capped user. Cheap when few opt in. Never throws —
// the caller is the 60s billing sampler.
export async function evaluateUserSpendLimits(opts?: { notify?: boolean; ex?: Executor }): Promise<void> {
  // notify=false is the refresh-only mode every non-leader process runs; see the
  // matching note in spendLimits.evaluateSpendLimits.
  const notify = opts?.notify !== false;
  // Background scans run on the control pool so they cannot starve requests.
  const ex: Executor = opts?.ex ?? db;
  const rows = (await ex.execute(sql`
    SELECT org_id, user_id, usage_limit_micros, period_start, alerted_mask
      FROM user_spend_limits
     WHERE usage_limit_micros IS NOT NULL
  `)) as any[];
  const periodStartMs = monthStartMs();
  for (const row of rows) {
    try {
      await evaluateOne(row, periodStartMs, notify, ex);
    } catch (e: any) {
      console.warn(`[user-spend-limits] eval ${row.org_id}/${row.user_id}: ${e?.message ?? e}`);
    }
  }

  // Evict stale entries, mirroring the org-level sweep. The query above is the
  // complete set of capped users, so anything still cached has had its cap
  // cleared by a route this process did not serve. Without this, clearing a cap
  // on one process left every OTHER process 402-ing that member for the life of
  // the process — with no row in the database to explain why.
  const live = new Set<string>(rows.map((r) => ck(r.org_id, r.user_id)));
  for (const key of [...userOverLimitCache.keys()]) {
    if (!live.has(key)) {
      userOverLimitCache.delete(key);
      console.log(`[user-spend-limits] evicted stale gate entry for ${key} (no cap row)`);
    }
  }
}

async function evaluateOne(row: any, periodStartMs: number, notify = true, ex: Executor = db): Promise<void> {
  const orgId: string = row.org_id;
  const userId: string = row.user_id;
  const limit = row.usage_limit_micros == null ? null : Number(row.usage_limit_micros);
  if (limit == null) { userOverLimitCache.delete(ck(orgId, userId)); return; }

  // Month rollover: stored period_start older than this month → reset dedup mask.
  const storedMs = row.period_start ? new Date(row.period_start).getTime() : 0;
  let mask: number = row.alerted_mask ?? 0;
  if (storedMs < periodStartMs) {
    mask = 0;
    // Refresh-only passes never write; the rollover belongs to the leader.
    if (notify) {
      await db.execute(sql`
        UPDATE user_spend_limits
           SET period_start = ${new Date(periodStartMs).toISOString()}::timestamptz, alerted_mask = 0
         WHERE org_id = ${orgId} AND user_id = ${userId}
      `);
    }
  }

  let spend: number;
  try {
    spend = await userPeriodSpendFast(orgId, userId, periodStartMs, { budgetMs: 0, ex });
  } catch (e) {
    await keepUserVerdict(orgId, userId, limit, periodStartMs);
    throw e;
  }
  // Stamped with the period it was computed for, so it cannot be served against
  // a different one.
  userOverLimitCache.set(ck(orgId, userId), { over: spend >= limit, periodStart: periodStartMs, at: Date.now(), limit, spend });

  // The gate cache above is what every process needs; the emails below are
  // once-per-fleet side effects.
  if (!notify) return;

  let newMask = mask;
  const sends: Array<{ bit: number; sent: Promise<boolean> }> = [];
  if (limit > 0) {
    for (const t of LIMIT_THRESHOLDS) {
      const at = Math.floor((limit * t.pct) / 100);
      if (spend >= at && !(mask & t.bit)) {
        newMask |= t.bit;
        // Dispatched, not awaited: this loop runs inside the 60s billing sampler,
        // once per capped user, and awaiting a mail-provider round trip here put
        // network latency on the fleet's billing cadence. A failed send hands its
        // claim back (releaseFailedUserAlerts) so a later sweep sends it again.
        sends.push({ bit: t.bit, sent: notifyUserLimit(userId, t.pct, spend, limit).catch(() => false) });
      }
    }
  }
  if (newMask !== mask) {
    await db.execute(sql`UPDATE user_spend_limits SET alerted_mask = ${newMask} WHERE org_id = ${orgId} AND user_id = ${userId}`);
  }
  // Released only after the claim above is written, so a fast failure cannot be
  // overwritten by it.
  if (sends.length) void releaseFailedUserAlerts(orgId, userId, periodStartMs, sends);
}

// A failed send clears its own bit again, so the next sweep re-claims and
// re-sends it, up to ALERT_MAX_ATTEMPTS per process; past that it stays claimed
// and is logged. Same rule as spendLimits.ts releaseFailedAlerts.
const ALERT_MAX_ATTEMPTS = 3;
const alertAttempts = new Map<string, number>();

async function releaseFailedUserAlerts(
  orgId: string, userId: string, periodStartMs: number, sends: Array<{ bit: number; sent: Promise<boolean> }>,
): Promise<void> {
  for (const s of sends) {
    const key = `${orgId}:${userId}:${periodStartMs}:${s.bit}`;
    if (await s.sent) { alertAttempts.delete(key); continue; }
    const attempts = (alertAttempts.get(key) ?? 0) + 1;
    if (attempts >= ALERT_MAX_ATTEMPTS) {
      alertAttempts.delete(key);
      console.error(`[user-spend-limits] usage alert ${s.bit} for ${userId} in ${orgId} NOT delivered after ${attempts} attempts — giving up`);
      continue;
    }
    alertAttempts.set(key, attempts);
    try {
      // Scoped to the period it was claimed in: a rollover in between has
      // already reset the mask, and must not be touched.
      await db.execute(sql`UPDATE user_spend_limits SET alerted_mask = alerted_mask & ~${s.bit}::int
                            WHERE org_id = ${orgId} AND user_id = ${userId}
                              AND period_start = ${new Date(periodStartMs).toISOString()}::timestamptz`);
      console.warn(`[user-spend-limits] usage alert ${s.bit} for ${userId} in ${orgId} not delivered (attempt ${attempts}) — next sweep retries`);
    } catch (e: any) {
      console.warn(`[user-spend-limits] usage alert ${s.bit} for ${userId} in ${orgId}: release failed: ${e?.message ?? e}`);
    }
  }
}

// Email the capped member at each threshold. Best-effort; never throws.
const manageUrl = () => `${appBaseUrl()}/dashboard#billing`;

async function userEmail(userId: string): Promise<string | null> {
  try {
    const rows = (await db.execute(sql`SELECT email FROM bauth_user WHERE id = ${userId} LIMIT 1`)) as any[];
    return rows[0]?.email ?? null;
  } catch { return null; }
}

// True when delivered, or when retrying cannot change the outcome (no address,
// a deploy with no mail provider).
async function notifyUserLimit(userId: string, pct: number, spend: number, limit: number): Promise<boolean> {
  const to = await userEmail(userId);
  if (!to) return true;
  const m = renderUsageEmail({ kind: 'limit', pct, spendUsd: spend / 1_000_000, limitUsd: limit / 1_000_000, manageUrl: manageUrl(), recipientEmail: to });
  const r: { sent: boolean; skipped?: boolean } = await sendEmail({ to, subject: m.subject, html: m.html, text: m.text, category: 'usage-limits' })
    .catch(() => ({ sent: false }));
  return r.sent || !!r.skipped;
}
