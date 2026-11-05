// Per-org spend limits — a HARD usage limit (over it, spend-increasing
// API calls 402) plus a SOFT usage alert (one informational email). Both are
// absolute "spend this period" thresholds in µ$, scoped to a calendar-month-UTC
// period. Independent of flags.billing_enforced / prepaid credits: an org can
// cap its spend even while we run metering-only.
//
// Three pieces:
//   1. evaluateSpendLimits() — the per-cycle sweep (called from billing.ts's 60s
//      sampler). Computes each limited org's period spend, refreshes the gate
//      cache, advances the period at month rollover, and fires threshold emails
//      + webhooks (deduped so each threshold mails once per period).
//   2. isOverLimit(orgId) — O(1) lookup the request gate (server.ts) calls on
//      every request. Fail-OPEN: an org absent from the cache is never blocked,
//      so a cold start or an un-limited org can't be locked out.
//   3. getUsageLimits / setUsageLimits — read/write the two thresholds for the
//      GET/PUT /v1/billing/limits endpoints; setUsageLimits refreshes the org's
//      cache entry inline so a raised cap unblocks within the same request.

import { db } from './db/client';
import type { Executor } from './billingFinalize';
import { creditAccounts } from './db/schema';
import { sql } from 'drizzle-orm';
import { getOrgPeriodUsage } from './billing';
import { volumeUsageKey } from './volumeMeteringUsage';
import { sendEmail, appBaseUrl } from './email/client';
import { renderUsageEmail } from './email/templates/usageLimit';
import { fireWebhook } from './webhookEmitter';
import { GATE_MAX_AGE_MS, staleGatePolicy, setStaleGatePolicy, warnStaleGate, verdictWithoutRead, type GateVerdict } from './spendGatePolicy';
import { cfgString, K } from './config';
import { capabilityLost } from './capabilityLoss';
import { cachedLocal, localIsGuardOnly } from './spendLocalCache';

// Limit-alert thresholds (percent of the hard limit) and their alertedMask bits.
// Order matters only for which subject line is chosen when several cross at once.
const LIMIT_THRESHOLDS: { pct: number; bit: number }[] = [
  { pct: 50, bit: 1 },
  { pct: 80, bit: 2 },
  { pct: 90, bit: 4 },
  { pct: 100, bit: 8 },
];

// Gate cache: orgId → over-limit flag. Only orgs WITH a hard limit set ever land
// here (evaluateSpendLimits skips the rest), so a missing key == "no limit, never
// block". Populated/refreshed every sampler cycle and on each setUsageLimits.
//
// EVICTION MATTERS: a `true` here 402s every mutating request for that org. If
// the org's credit_accounts row is deleted (org offboarded, ops cleanup, a
// tenant delete that removed the account) the sweep simply stops seeing the org,
// and before the eviction below the stale `true` sat in this map for the life of
// the process — permanently 402-ing an org that no longer has a limit at all.
/** over, the period it was computed FOR, when, and the limit and spend behind it (spendGatePolicy.ts). */
type GateEntry = GateVerdict;
const overLimitCache = new Map<string, GateEntry>();

export { GATE_MAX_AGE_MS } from './spendGatePolicy';

// Observability for the two ways a verdict stops counting. Silent staleness is
// the failure mode this replaces: a `true` with no period stamp kept 402-ing an
// org into the next month for as long as the sweep kept failing, and every
// failure in that sweep is swallowed per-org.
const gateCounters = { staleAge: 0, stalePeriod: 0 };

/** Bounded-cardinality gate health, for /metrics. Never per-org. */
export function spendGateDiagnostics(now = Date.now()) {
  const period = monthStartMs(now);
  let blocked = 0, stale = 0, oldestMs = 0;
  for (const e of overLimitCache.values()) {
    if (e.over) blocked++;
    if (e.periodStart !== period || now - e.at > GATE_MAX_AGE_MS) stale++;
    oldestMs = Math.max(oldestMs, now - e.at);
  }
  return {
    entries: overLimitCache.size,
    blocked,
    stale,
    oldestMs,
    staleOpenedByAge: gateCounters.staleAge,
    staleOpenedByPeriod: gateCounters.stalePeriod,
  };
}

/** Test seam: the org's gate entry as it is. */
export function __gateEntry(orgId: string): GateEntry | undefined { return overLimitCache.get(orgId); }

/** Test seam. Nothing in production may clear the gate. */
export function __resetSpendGate(): void {
  overLimitCache.clear();
  gateCounters.staleAge = 0;
  gateCounters.stalePeriod = 0;
  lastSweep = null;
  lastSlowAlertAt = 0;
}

// ── SWEEP COST ──────────────────────────────────────────────────────────────
//
// The sweep refreshes every opted-in org's verdict, one month-to-date aggregate
// each, and each aggregate costs O(that org's month-to-date rows). It therefore
// gets slower every day of the month. Nothing measured it, so the first visible
// symptom was the gate going stale — and a stale verdict fails OPEN by
// documented contract, so enforcement stopped with no statement of why.
//
// These are the numbers that make the condition visible BEFORE it becomes a
// silent failure.

type SweepStats = {
  at: number; orgs: number; totalMs: number; medianMs: number; p95Ms: number;
  slowestOrgMs: number; slowestOrgId: string | null;
};
let lastSweep: SweepStats | null = null;
let lastSlowAlertAt = 0;

/**
 * Fraction of GATE_MAX_AGE_MS at which a sweep is declared too slow.
 *
 * Every process refreshes once a minute and a verdict is trusted for
 * GATE_MAX_AGE_MS (ten missed refreshes). A sweep taking half of that is not yet
 * failing, but it has used up half the margin between "fresh" and "enforcement
 * silently off", which is the last moment the warning is still actionable.
 */
const SWEEP_SLOW_FRACTION = 0.5;
const SWEEP_ALERT_INTERVAL_MS = 60 * 60_000;

/** The duration at which a sweep is declared too slow. Exported for /metrics. */
export const SPEND_SWEEP_BUDGET_MS = GATE_MAX_AGE_MS * SWEEP_SLOW_FRACTION;

function noteSweep(totalMs: number, perOrgMs: number[], slowest: { orgId: string; ms: number } | null): void {
  const sorted = [...perOrgMs].sort((a, b) => a - b);
  const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0);
  lastSweep = {
    at: Date.now(), orgs: perOrgMs.length, totalMs,
    medianMs: at(0.5), p95Ms: at(0.95),
    slowestOrgMs: slowest?.ms ?? 0, slowestOrgId: slowest?.orgId ?? null,
  };
  if (!perOrgMs.length) return;
  console.log(`[spend-limits] sweep orgs=${lastSweep.orgs} total=${totalMs}ms ` +
    `median=${lastSweep.medianMs}ms p95=${lastSweep.p95Ms}ms slowest=${lastSweep.slowestOrgMs}ms`);
  const budgetMs = SPEND_SWEEP_BUDGET_MS;
  if (totalMs < budgetMs || Date.now() - lastSlowAlertAt < SWEEP_ALERT_INTERVAL_MS) return;
  lastSlowAlertAt = Date.now();
  capabilityLost(
    'cp.spendlimits.sweep_slow',
    `the spend-limit sweep took ${Math.round(totalMs / 1000)}s for ${lastSweep.orgs} organizations ` +
      `(median ${lastSweep.medianMs} ms, p95 ${lastSweep.p95Ms} ms, slowest ${lastSweep.slowestOrgMs} ms). ` +
      `A cached verdict is only trusted for ${Math.round(GATE_MAX_AGE_MS / 1000)}s and this sweep has used ` +
      `more than ${Math.round(SWEEP_SLOW_FRACTION * 100)}% of that budget, so entries are approaching the age ` +
      `at which the gate stops answering — and it fails OPEN, which means spend limits stop being enforced ` +
      `with no per-request error anywhere. Watch spendGateDiagnostics().staleOpenedByAge: once it climbs, ` +
      `enforcement is already off. ` +
      `WHY IT IS SLOW, and it is not a bug to hunt: each organization costs one month-to-date aggregate over ` +
      `its own billing_events rows, which is linear in how many it has written this month (measured ~0.59 µs ` +
      `per row: 1k rows 0.9 ms, 611k rows 359 ms). The rows genuinely have to be summed; the org predicate ` +
      `already rides bill_org_ts_idx and a covering index was measured to change nothing. So this degrades ` +
      `through every month and resets on the 1st. ` +
      `THE FIX IS FEWER ROWS, and it is already built: set billing.compact_read_from through the cutover ` +
      `action to read compact usage segments (one row per sandbox per period) instead of per-minute rows. ` +
      `Until then the honest stopgaps are raising GATE_MAX_AGE_MS (trusting older verdicts) or reducing how ` +
      `many organizations carry a limit.`,
    { orgs: lastSweep.orgs, totalMs, medianMs: lastSweep.medianMs, p95Ms: lastSweep.p95Ms,
      slowestOrgMs: lastSweep.slowestOrgMs, gateMaxAgeMs: GATE_MAX_AGE_MS, budgetMs },
  );
}

/** Last sweep's cost, for /metrics and tests. Null until one has run. */
export function spendSweepStats(): SweepStats | null { return lastSweep; }

/**
 * Interpret a stored `usage_limit_micros` as an effective HARD limit.
 *
 * null / 0 / negative / non-finite all mean "no limit". The 0 case is the
 * important one: `spend >= 0` is true from the very first request, so a 0 hard
 * limit blocks every spend-increasing call for that org FOREVER — and the
 * threshold-email loop is guarded on `limit > 0`, so the org is never even told
 * why. setUsageLimits now refuses to write 0 (null is how you clear a limit),
 * and this function makes rows written before that guard harmless.
 */
export function effectiveHardLimit(raw: unknown): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

// Org-id array literal for a scoped `= ANY(...)`. Ids are filtered to
// /^[A-Za-z0-9_-]+$/ so a comma/brace/quote can never break out of the literal.
function idArrayLiteral(ids: string[]): string | null {
  const clean = ids.filter((s) => typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s));
  return clean.length ? '{' + clean.join(',') + '}' : null;
}

export interface UsageLimits {
  usageLimitMicros: number | null;
  usageAlertMicros: number | null;
  periodSpendMicros: number;
  periodStart: string; // ISO, start of the current month (UTC)
}

// First instant of the current month in UTC. The period anchor; spend is summed
// from here, and a stored period_start older than this triggers a reset.
export function monthStartMs(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/**
 * The request gate's check. True ONLY when the org is known-over its hard limit
 * FOR THE CURRENT PERIOD, on a verdict computed recently enough to mean it.
 *
 * The entry used to be a bare boolean. It carried no period and no timestamp, so
 * a `true` computed on the 31st kept 402-ing every mutating request on the 1st —
 * the org's spend had reset to zero and the cache could not tell. The only thing
 * that cleared it was the next successful sweep, and evaluateSpendLimits
 * swallows its per-org errors, so an evaluator that was failing left the block
 * in place indefinitely with nothing logged.
 *
 * Both staleness checks fail OPEN, which is this cache's documented contract
 * everywhere else (a missing key has always meant "no limit, never block"). They
 * are counted, so the condition is visible in /metrics rather than silent.
 */
export function isOverLimit(orgId: string, now = Date.now()): boolean {
  const e = overLimitCache.get(orgId);
  if (!e || !e.over) return false;
  // A verdict from ANOTHER PERIOD always falls open, under either policy: the
  // org's spend genuinely reset at the month boundary, so the old answer is not
  // stale — it is about a different question.
  if (e.periodStart !== monthStartMs(now)) { gateCounters.stalePeriod++; return false; }
  if (now - e.at > GATE_MAX_AGE_MS) {
    gateCounters.staleAge++;
    const policy = staleGatePolicy();
    // SAY SO. The counter behind platinum_spend_gate_failopen_total has always
    // existed and nothing an operator reads ever mentioned it, so a platform
    // that had stopped enforcing spend limits looked exactly like one with no
    // org over its limit.
    warnStaleGate('org', orgId, now - e.at, policy, now);
    // 'last_known' refuses to FORGET a block; it never invents one, because
    // this line is only reached for an entry whose verdict was already `over`.
    return policy === 'last_known';
  }
  return true;
}

// THE PERIOD SPEND A CAP IS CHECKED AGAINST, across every region.
//
// getOrgPeriodUsage reads this control plane's own database: the usage rows
// and volume receipts metered HERE. Spend metered in another region never
// lands in it, so a cap read from it alone let an org spend past its limit
// anywhere but where the limit was checked. Every region ships what it
// accrues into the global billing_usage_period_org (billingSettlementShip),
// read here from the local replicated copy: accrued_micros for the sandbox
// meters, volume_accrued_micros for volume storage.
//
// The global row covers every region but only what has SHIPPED; this region's
// accruals still waiting in the settlement outbox are not in it yet. So the
// cross-region figure is the global row PLUS this region's pending accruals,
// and each side (sandbox meters, volume) takes the larger of that and the
// local total. Taking the larger of global and local alone undercounted:
// $4 shipped from one region and $4 pending here read as $4, not $8.
//
// The local side still wins under 'events' (billing.write_mode), where the
// sandbox side of the global row stays 0 and no 'org' accruals are recorded,
// and while a shipment is still replicating to this region.
export async function orgPeriodSpendMicros(
  orgId: string, periodStartMs: number, ex: Executor = db,
): Promise<number> {
  return (await orgPeriodSpendParts(orgId, periodStartMs, ex)).total;
}

/**
 * "Its claim does not exist yet", for an outbox row aliased `o`, written so the
 * planner never treats it as a join.
 *
 * As a plain NOT EXISTS, Postgres turns it into an anti-join of the outbox and
 * the claims, and estimating that join reads the actual extreme keys of both
 * primary key indexes. The settlement prune deletes old keys from both tables
 * all day, so that read walks the dead index entries at the ends. PROD
 * 2026-11-05, read-only EXPLAIN of pendingOrgAccruals for the one org with a
 * spend cap: planning 1,288 ms with 2,915 buffers read from disk, execution
 * 0.25 ms (2 unshipped rows); on the same backend right after, still 45 ms and
 * 2,940 buffers. Every new connection plans it afresh: the spend sweep, which
 * runs every minute on the control pool and on the billing leader, was logged
 * at 1.1-1.3 s per org, and GET/PUT of the limits waits for the same plan.
 *
 * OFFSET 0 keeps the subquery a SubPlan: the same index probe per unshipped row
 * that the nested-loop anti-join runs, with no join to estimate. Same query,
 * planning 0.14 ms and no buffers.
 */
export const CLAIM_CHECK_UNJOINED = sql`NOT EXISTS (SELECT 1 FROM billing_settlement_claims c WHERE c.key = o.key OFFSET 0)`;

/**
 * This region's 'org' accruals not yet applied to the global period row, split
 * the way the shipper applies them: kind 'volume' to volume_accrued_micros,
 * every other kind (sampler, flush, requests, inference, egress, build,
 * snapshot) to accrued_micros. A row whose claim already exists has been
 * applied (the outbox stamp follows the global commit), so it is not counted
 * twice in the instant between the two. Only unshipped rows are read, which
 * the pending index serves.
 *
 * The claim check is CLAIM_CHECK_UNJOINED: see there for why it is not a join.
 */
export async function pendingOrgAccruals(
  orgId: string, periodStartMs: number, ex: Executor = db,
): Promise<{ sandbox: number; volume: number }> {
  const [r] = await ex.execute(sql`
    SELECT COALESCE(SUM(o.micros) FILTER (WHERE o.kind <> 'volume'), 0) AS sandbox,
           COALESCE(SUM(o.micros) FILTER (WHERE o.kind = 'volume'), 0)  AS volume
      FROM billing_settlement_outbox o
     WHERE o.shipped_at IS NULL AND o.target = 'org' AND o.org_id = ${orgId}
       AND o.period_start = ${new Date(periodStartMs).toISOString()}::timestamptz
       AND ${CLAIM_CHECK_UNJOINED}
  `) as any[];
  return { sandbox: Number(r?.sandbox ?? 0), volume: Number(r?.volume ?? 0) };
}

type SpendSides = { sandbox: number; volume: number };

/** This region's own usage rows for the period: the month-long aggregate. */
async function localOrgSpend(orgId: string, periodStartMs: number, ex: Executor): Promise<SpendSides> {
  const usage = await getOrgPeriodUsage(orgId, periodStartMs, ex);
  const volumePrefix = volumeUsageKey('');
  let volume = 0;
  for (const [k, v] of Object.entries(usage.by_event ?? {}) as [string, any][]) {
    if (k.startsWith(volumePrefix)) volume += Number(v?.micros ?? 0);
  }
  return { sandbox: Number(usage.total_micros ?? 0) - volume, volume };
}

/** The global period row plus this region's unshipped accruals: one row and the pending index. */
async function shippedOrgSpend(orgId: string, periodStartMs: number, ex: Executor): Promise<SpendSides> {
  const [rows, pending] = await Promise.all([
    ex.execute(sql`
      SELECT accrued_micros, volume_accrued_micros FROM billing_usage_period_org
       WHERE org_id = ${orgId} AND period_start = ${new Date(periodStartMs).toISOString()}::timestamptz
    `) as Promise<any[]>,
    pendingOrgAccruals(orgId, periodStartMs, ex),
  ]);
  const g = rows[0];
  return { sandbox: Number(g?.accrued_micros ?? 0) + pending.sandbox, volume: Number(g?.volume_accrued_micros ?? 0) + pending.volume };
}

const combine = (local: SpendSides, shipped: SpendSides) =>
  Math.round(Math.max(local.sandbox, shipped.sandbox) + Math.max(local.volume, shipped.volume));

/** orgPeriodSpendMicros with this region's own share of it (`local`) alongside. */
async function orgPeriodSpendParts(
  orgId: string, periodStartMs: number, ex: Executor,
): Promise<{ total: number; local: number }> {
  const [local, shipped] = await Promise.all([localOrgSpend(orgId, periodStartMs, ex), shippedOrgSpend(orgId, periodStartMs, ex)]);
  return { total: combine(local, shipped), local: Math.round(local.sandbox + local.volume) };
}

/**
 * How long GET /limits waits for the local guard before answering without it.
 * Small: the route reads the org and the member figure at once, and for a heavy
 * org the guard takes minutes (it is read in the background either way). Prod
 * 2026-10-28 at 1.5 s (org then member, one after the other): 3.2 s a call.
 */
export const LIMITS_LOCAL_BUDGET_MS = 400;

/**
 * THE SAME FIGURE AS orgPeriodSpendMicros, FAST: what the request path and the
 * gate read. Where the global row is the record ('accumulators', 'dual'), the
 * month-long local aggregate is read off the request path (spendLocalCache.ts)
 * and this waits for it at most `budgetMs`; the answer is then never below
 * global + pending, and never above the true spend. Under 'events' it is
 * orgPeriodSpendMicros exactly.
 */
export async function orgPeriodSpendFast(
  orgId: string, periodStartMs: number, opts: { budgetMs?: number; ex?: Executor } = {},
): Promise<number> {
  const ex = opts.ex ?? db;
  if (!localIsGuardOnly()) return orgPeriodSpendMicros(orgId, periodStartMs, ex);
  const [shipped, local] = await Promise.all([
    shippedOrgSpend(orgId, periodStartMs, ex),
    cachedLocal(`org:${orgId}:${periodStartMs}`, () => localOrgSpend(orgId, periodStartMs, ex), opts.budgetMs ?? LIMITS_LOCAL_BUDGET_MS),
  ]);
  return combine(local ?? { sandbox: 0, volume: 0 }, shipped);
}

async function lowerBoundSpend(orgId: string, periodStartMs: number): Promise<number | null> {
  try {
    const s = await shippedOrgSpend(orgId, periodStartMs, db);
    return Math.round(s.sandbox + s.volume);
  } catch {
    return null;
  }
}

/** Read the spend and set the org's gate entry; on a failed read, keep what is known. */
async function refreshGate(orgId: string, limit: number, periodStartMs: number, read: () => Promise<number>): Promise<void> {
  try {
    const spend = await read();
    overLimitCache.set(orgId, { over: spend >= limit, periodStart: periodStartMs, at: Date.now(), limit, spend });
  } catch (e: any) {
    const next = verdictWithoutRead(overLimitCache.get(orgId), limit, periodStartMs, await lowerBoundSpend(orgId, periodStartMs));
    if (next) overLimitCache.set(orgId, next);
    console.warn(`[spend-limits] ${orgId}: spend not read (${e?.message ?? e}); verdict kept: ${next?.over ? 'over' : 'unknown, unchanged'}`);
  }
}

/**
 * Usage metered in OTHER regions since `sinceMs`, for the customer usage view.
 *
 * The usage readers (billing.ts getOrgUsage) are regional: a charge settled in
 * another region is in the global period row and nowhere in this database, so
 * the view reported $0 for money the wallet had paid. Per period, the other
 * regions' share is the cap's figure (orgPeriodSpendMicros) less what this
 * region metered, so the view and the cap agree. Only periods that start inside
 * the window are counted: the global row is a monthly total and cannot be split
 * at an arbitrary `since`, so the tail of a month the window starts in is left
 * out rather than guessed. No resource breakdown exists for remote spend, so it
 * is one amount.
 */
export async function otherRegionsUsageMicros(orgId: string, sinceMs: number, ex: Executor = db): Promise<number> {
  const rows = await ex.execute(sql`
    SELECT EXTRACT(EPOCH FROM period_start) * 1000 AS period_ms FROM billing_usage_period_org
     WHERE org_id = ${orgId} AND period_start >= ${new Date(sinceMs).toISOString()}::timestamptz
       AND (accrued_micros > 0 OR volume_accrued_micros > 0)
  `) as any[];
  let other = 0;
  for (const r of rows) {
    const parts = await orgPeriodSpendParts(orgId, Number(r.period_ms), ex);
    other += Math.max(0, parts.total - parts.local);
  }
  return other;
}

// Read an org's limits + its spend so far this period. Used by GET /limits.
export async function getUsageLimits(orgId: string): Promise<UsageLimits> {
  const [row] = await db
    .select({ limit: creditAccounts.usageLimitMicros, alert: creditAccounts.usageAlertMicros })
    .from(creditAccounts)
    .where(sql`${creditAccounts.orgId} = ${orgId}`)
    .limit(1);
  const startMs = monthStartMs();
  const spend = await orgPeriodSpendFast(orgId, startMs);
  return {
    // A stored 0 reads back as null (see effectiveHardLimit): reporting it as a
    // real $0 cap would show a bricked org a "$0.00 limit" in the UI, and would
    // make the Σ(member caps) ≤ org cap check refuse every per-member cap.
    usageLimitMicros: effectiveHardLimit(row?.limit),
    usageAlertMicros: row?.alert == null ? null : Number(row.alert),
    periodSpendMicros: spend,
    periodStart: new Date(startMs).toISOString(),
  };
}

// Set/clear the two thresholds (null clears). UPSERTs the account row (mirrors
// credits.ts setAutoTopup) and refreshes the gate cache inline so a freshly
// raised/cleared limit takes effect on the very next request, not 60s later.
export async function setUsageLimits(
  orgId: string,
  usageLimitMicros: number | null,
  usageAlertMicros: number | null,
  // Optional executor so a caller can run this inside the same locked
  // transaction as its Sigma(member caps) check — see the PUT /limits route.
  ex: Executor = db,
): Promise<void> {
  // A 0 hard limit is never what anyone means. It reads as "spend nothing", which
  // the gate implements as `spend >= 0` → true on the very first request, so every
  // mutating call 402s for the rest of time; and because the threshold-email loop
  // is guarded on `limit > 0`, the org gets no email telling it what happened.
  // null is how a limit is cleared. (The per-USER endpoint already rejects 0 for
  // exactly this reason — this is the org-level counterpart.)
  if (usageLimitMicros != null && !(Number.isFinite(usageLimitMicros) && usageLimitMicros > 0)) {
    throw new Error(
      `setUsageLimits: a hard usage limit must be a positive number of µ$ (got ${usageLimitMicros}) — ` +
      'pass null to clear it; 0 would block every spend-increasing request for this org with no notification',
    );
  }
  if (usageAlertMicros != null && !(Number.isFinite(usageAlertMicros) && usageAlertMicros >= 0)) {
    throw new Error(`setUsageLimits: usage alert must be a non-negative number of µ$ or null (got ${usageAlertMicros})`);
  }
  await ex.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, usage_limit_micros, usage_alert_micros, period_start, updated_at)
    VALUES (${orgId}, 0, ${usageLimitMicros}, ${usageAlertMicros}, ${new Date(monthStartMs()).toISOString()}::timestamptz, now())
    ON CONFLICT (org_id) DO UPDATE SET
      usage_limit_micros = ${usageLimitMicros},
      usage_alert_micros = ${usageAlertMicros},
      updated_at = now()
  `);
  // Same rule as setUserLimit: when a transaction was passed, the caller is
  // holding a pooled connection and an advisory lock, so the month-to-date
  // aggregate below must not run on the outer pool from inside it. The caller
  // refreshes after commit via refreshOrgOverLimit.
  if (ex !== db) return;
  // Recompute this org's gate state now (don't wait for the sampler).
  const effective = effectiveHardLimit(usageLimitMicros);
  if (effective == null) {
    overLimitCache.delete(orgId);
  } else {
    const startMs = monthStartMs();
    await refreshGate(orgId, effective, startMs, () => orgPeriodSpendFast(orgId, startMs));
  }
}

// Per-cycle sweep over every org that has a limit OR alert set. Cheap when few
// orgs opt in (the WHERE filters to them); each does one orgPeriodSpendMicros read.
// Never throws — the caller is the billing sampler loop, which must not die.
export async function evaluateSpendLimits(only?: string[], opts?: { notify?: boolean; ex?: Executor }): Promise<void> {
  // `only` scopes the sweep to specific orgs. The sampler calls this with no
  // argument (full sweep); the parameter exists so a test — or a targeted ops
  // re-run — can evaluate one org without touching every other tenant's
  // period_start/alert state.
  //
  // notify=false is the REFRESH-ONLY mode every non-leader process runs (see
  // startSpendLimitRefresher). It recomputes the gate cache and nothing else: no
  // threshold emails, no alerted_mask writes, no period_start rollover. Those
  // are once-per-fleet side effects and stay on the leader, but the cache they
  // used to be bundled with is what the request gate reads, and a process with
  // an empty cache fails open on every limit it is asked to enforce.
  const notify = opts?.notify !== false;
  const ex: Executor = opts?.ex ?? db;
  // Pushed in rather than read inside the gate, so spendGatePolicy.ts keeps the
  // property that made it a separate module: it imports nothing. Every process
  // runs this sweep once a minute (followers through startSpendLimitRefresher),
  // so the policy is never more than one cycle stale anywhere in the fleet.
  setStaleGatePolicy(cfgString(K.SPEND_LIMIT_STALE_POLICY));
  const scopeLit = only ? idArrayLiteral(only) : null;
  if (only && !scopeLit) return;   // explicit-but-unusable scope matches nothing
  const rows = (await ex.execute(sql`
    SELECT org_id, usage_limit_micros, usage_alert_micros, period_start, alerted_mask, alert_notified
      FROM credit_accounts
     WHERE (usage_limit_micros IS NOT NULL OR usage_alert_micros IS NOT NULL)
       ${scopeLit ? sql`AND org_id = ANY(${scopeLit}::text[])` : sql``}
  `)) as any[];

  const periodStartMs = monthStartMs();
  // ── MEASURE THE SWEEP, because its cost grows all month ──────────────────
  //
  // Each org costs one month-to-date aggregate over its own billing_events
  // rows, and that is O(rows this org has written this month) — measured on a
  // real Postgres 16 against the production query and the production index:
  //
  //     1k rows   0.9 ms      111k rows   55.9 ms
  //     11k rows  5.1 ms      611k rows  358.7 ms
  //
  // Linear, ~0.59 µs/row, and an index cannot remove it — the rows genuinely
  // have to be summed. (Checked: the org predicate IS pushed into the UNION ALL
  // and rides bill_org_ts_idx, so this is NOT a fleet-wide scan; holding one
  // org at 1k rows while the rest of the fleet grew to 610k moved the time
  // from 79 ms to 4.8 ms, i.e. not at all. A covering INCLUDE index was built
  // and measured on an interleaved 11-org fixture: the planner chose the same
  // bitmap scan with and without it, 85.5 ms vs 124.1 ms execution — inside
  // cache noise, and not worth a fifth index on the hottest insert path in the
  // system.)
  //
  // So the sweep gets slower every day of the month, and it is slowest on the
  // day when the most money is at stake. What was missing is not a fix — it is
  // a NUMBER. Nothing measured this, so the first symptom was the gate going
  // stale, and the gate fails OPEN by documented contract: enforcement simply
  // stops, counted in staleOpenedByAge and attributed to nothing.
  //
  // The structural fix is fewer rows, and it already exists: the compact usage
  // segments (usageSource.ts segmentSide), one row per sandbox per period
  // instead of one per sandbox per minute, read as soon as
  // billing.compact_read_from is set. This measurement is what tells an
  // operator when that cutover has become necessary, with evidence.
  const sweepStart = Date.now();
  const perOrgMs: number[] = [];
  let slowestOrg: { orgId: string; ms: number } | null = null;
  for (const row of rows) {
    const t0 = Date.now();
    try {
      await evaluateOne(row, periodStartMs, notify, ex);
    } catch (e: any) {
      console.warn(`[spend-limits] eval ${row.org_id}: ${e?.message ?? e}`);
    }
    const ms = Date.now() - t0;
    perOrgMs.push(ms);
    if (!slowestOrg || ms > slowestOrg.ms) slowestOrg = { orgId: row.org_id, ms };
  }
  noteSweep(Date.now() - sweepStart, perOrgMs, slowestOrg);

  // THE HEARTBEAT, and it is the only thing outside this process that can tell
  // whether limits are being enforced at all.
  //
  // Everything else about this sweep is in-process: the cache, the counters, the
  // fail-open. A control plane whose evaluator has stopped looks, from the
  // database, exactly like one where no org is over its limit. Stamping the
  // completion instant makes "the evaluator is alive" a fact alert-cron can
  // check (see spendGateStaleSec) without reaching into a process.
  //
  // Leader only (notify), one indexed upsert per cycle, and OUTSIDE any
  // transaction. Deliberately not in the config REGISTRY — it is runtime state,
  // not an operator setting, and loadConfig ignores unknown keys. Same pattern
  // alert-cron uses for alert.last_delivered.
  if (notify && !only) {
    try {
      await db.execute(sql`
        INSERT INTO app_config (key, value, updated_by, updated_at)
        VALUES ('billing.spend_gate_evaluated_at', to_jsonb(now()::text), 'spend-limits', now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
    } catch (e: any) {
      console.warn(`[spend-limits] heartbeat write failed: ${e?.message ?? e}`);
    }
  }

  // Evict stale entries. On a FULL sweep the query above is the complete set of
  // orgs that have any limit at all, so anything still in the cache no longer has
  // a credit_accounts row (or lost its limits by a route we didn't observe) and
  // must stop being blocked. Without this an org whose account row was deleted
  // stayed 402'd until the process restarted. Fail-open is the documented
  // contract for this cache, so evicting is always the safe direction. Skipped on
  // a scoped run, where `rows` is not the full population.
  if (!only) {
    const live = new Set<string>(rows.map((r) => r.org_id));
    for (const orgId of [...overLimitCache.keys()]) {
      if (!live.has(orgId)) {
        overLimitCache.delete(orgId);
        console.log(`[spend-limits] evicted stale gate entry for ${orgId} (no credit_accounts limit row)`);
      }
    }
  }
}

async function evaluateOne(row: any, periodStartMs: number, notify = true, ex: Executor = db): Promise<void> {
  const orgId: string = row.org_id;
  // effectiveHardLimit, not a bare Number(): a stored 0 must read as "no limit"
  // rather than as a cap that is breached before the org spends anything.
  const limit = effectiveHardLimit(row.usage_limit_micros);
  const alert = row.usage_alert_micros == null ? null : Number(row.usage_alert_micros);

  // Month rollover: a stored period_start before this month's start means we've
  // crossed into a new period — reset the dedup state so alerts can fire again.
  const storedMs = row.period_start ? new Date(row.period_start).getTime() : 0;
  let mask: number = row.alerted_mask ?? 0;
  let notified: boolean = row.alert_notified ?? false;
  if (storedMs < periodStartMs) {
    mask = 0;
    notified = false;
    // Refresh-only passes must not write. The rollover is a fleet-wide
    // once-per-month state change; if every process raced to perform it, a
    // follower could clear alerted_mask a moment before the leader reads it and
    // the whole 50/80/90/100% ladder would re-send.
    if (notify) {
      await db.execute(sql`
        UPDATE credit_accounts
           SET period_start = ${new Date(periodStartMs).toISOString()}::timestamptz,
               alerted_mask = 0, alert_notified = false
         WHERE org_id = ${orgId}
      `);
    }
  }

  // The sweep never waits on the local aggregate (budget 0): one slow org must
  // not hold every other org's verdict back.
  let spend: number;
  try {
    spend = await orgPeriodSpendFast(orgId, periodStartMs, { budgetMs: 0, ex });
  } catch (e) {
    // Keep what is known (verdictWithoutRead), then let the sweep log it.
    if (limit != null) {
      const next = verdictWithoutRead(overLimitCache.get(orgId), limit, periodStartMs, await lowerBoundSpend(orgId, periodStartMs));
      if (next) overLimitCache.set(orgId, next);
    }
    throw e;
  }

  // Refresh the gate cache (only meaningful when a hard limit exists). The
  // verdict is stamped with the period it was computed for, so it cannot be
  // served against a different one.
  if (limit != null) overLimitCache.set(orgId, { over: spend >= limit, periodStart: periodStartMs, at: Date.now(), limit, spend });
  else overLimitCache.delete(orgId);

  // Everything past this point is a side effect that must happen exactly once
  // per fleet per period. The gate cache above is the part every process needs.
  if (!notify) return;

  let newMask = mask;

  // Hard-limit threshold emails: 50/80/90/100%, each once per period.
  //
  // Notifications are DISPATCHED, not awaited. They fan out one provider call per
  // org member; awaiting them here put an unbounded, network-bound wait inside the
  // 60s billing sampler's serial per-org loop, so one slow mail provider stalled
  // the entire fleet's billing cycle (and with it credit debits and the reaper's
  // input). The dedup state below is persisted immediately (the claim); a send
  // that FAILS hands its claim back afterwards (releaseFailedAlerts), so a later
  // sweep sends it again instead of the alert being lost to one bad minute.
  const sends: Array<{ bit: number | 'alert'; sent: Promise<boolean> }> = [];
  if (limit != null) {
    for (const t of LIMIT_THRESHOLDS) {
      const at = Math.floor((limit * t.pct) / 100);
      if (spend >= at && !(mask & t.bit)) {
        newMask |= t.bit;
        const first = alertAttempt(orgId, periodStartMs, t.bit) === 0;
        sends.push({ bit: t.bit, sent: notifyLimit(orgId, t.pct, spend, limit, first).catch(() => false) });
      }
    }
  }

  // Soft alert: a single informational email the first time spend crosses it.
  let newNotified = notified;
  if (alert != null && alert > 0 && spend >= alert && !notified) {
    newNotified = true;
    const first = alertAttempt(orgId, periodStartMs, 'alert') === 0;
    sends.push({ bit: 'alert', sent: notifyAlert(orgId, spend, alert, first).catch(() => false) });
  }

  if (newMask !== mask || newNotified !== notified) {
    await db.execute(sql`
      UPDATE credit_accounts
         SET alerted_mask = ${newMask}, alert_notified = ${newNotified}
       WHERE org_id = ${orgId}
    `);
  }
  // Released only after the claim above is written, so a fast failure cannot be
  // overwritten by it.
  if (sends.length) void releaseFailedAlerts(orgId, periodStartMs, sends);
}

// ── failed-alert retry ──────────────────────────────────────────────────────
// A threshold alert's dedup bit is set before the mail goes out. Left set after a
// failed send, the alert was simply never delivered: the next sweep saw the bit
// and stayed silent for the rest of the month. So a failed send clears its own
// bit (or alert_notified) again, and the next sweep re-claims and re-sends it, up
// to ALERT_MAX_ATTEMPTS per process; past that it stays claimed and is logged.
// Only the first attempt fires the webhook: the webhook subsystem retries on its
// own, and a re-fire would be a duplicate. A delivered alert is never re-sent.
const ALERT_MAX_ATTEMPTS = 3;
const alertAttempts = new Map<string, number>();
const alertKey = (orgId: string, periodStartMs: number, bit: number | 'alert') => `${orgId}:${periodStartMs}:${bit}`;
function alertAttempt(orgId: string, periodStartMs: number, bit: number | 'alert'): number {
  return alertAttempts.get(alertKey(orgId, periodStartMs, bit)) ?? 0;
}

async function releaseFailedAlerts(
  orgId: string, periodStartMs: number, sends: Array<{ bit: number | 'alert'; sent: Promise<boolean> }>,
): Promise<void> {
  for (const s of sends) {
    const key = alertKey(orgId, periodStartMs, s.bit);
    if (await s.sent) { alertAttempts.delete(key); continue; }
    const attempts = (alertAttempts.get(key) ?? 0) + 1;
    if (attempts >= ALERT_MAX_ATTEMPTS) {
      alertAttempts.delete(key);
      console.error(`[spend-limits] usage alert ${s.bit} for ${orgId} NOT delivered after ${attempts} attempts — giving up`);
      continue;
    }
    alertAttempts.set(key, attempts);
    try {
      // Scoped to the period it was claimed in: a month rollover in between has
      // already reset the state, and must not be touched.
      const period = new Date(periodStartMs).toISOString();
      if (s.bit === 'alert') {
        await db.execute(sql`UPDATE credit_accounts SET alert_notified = false
                              WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`);
      } else {
        await db.execute(sql`UPDATE credit_accounts SET alerted_mask = alerted_mask & ~${s.bit}::int
                              WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`);
      }
      console.warn(`[spend-limits] usage alert ${s.bit} for ${orgId} not delivered (attempt ${attempts}) — next sweep retries`);
    } catch (e: any) {
      console.warn(`[spend-limits] usage alert ${s.bit} for ${orgId}: release failed: ${e?.message ?? e}`);
    }
  }
}

// ── notifications ───────────────────────────────────────────────────────────

// Dashboard routes tabs via the URL hash; the limits panel lives under the
// Billing tab — so #billing, NOT ?tab=limits (which the hash router ignores).
const manageUrl = () => `${appBaseUrl()}/dashboard#billing`;

// Every member email for an org. Best-effort: a query failure yields no
// recipients (we still fire the webhook), never throws into the sampler.
async function orgMemberEmails(orgId: string): Promise<string[]> {
  try {
    const rows = (await db.execute(sql`
      SELECT u.email
        FROM bauth_member m
        JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${orgId} AND u.email IS NOT NULL
    `)) as any[];
    return rows.map((r) => r.email).filter(Boolean);
  } catch {
    return [];
  }
}

async function notifyLimit(orgId: string, pct: number, spend: number, limit: number, webhook = true): Promise<boolean> {
  if (webhook) fireWebhook(orgId, 'org.usage_limit_reached', {
    pct, spend_micros: spend, limit_micros: limit, blocked: pct >= 100,
  });
  return emailOrg(orgId, (to) =>
    renderUsageEmail({ kind: 'limit', pct, spendUsd: spend / 1_000_000, limitUsd: limit / 1_000_000, manageUrl: manageUrl(), recipientEmail: to }));
}

async function notifyAlert(orgId: string, spend: number, alert: number, webhook = true): Promise<boolean> {
  if (webhook) fireWebhook(orgId, 'org.usage_alert', { spend_micros: spend, alert_micros: alert });
  return emailOrg(orgId, (to) =>
    renderUsageEmail({ kind: 'alert', spendUsd: spend / 1_000_000, alertUsd: alert / 1_000_000, manageUrl: manageUrl(), recipientEmail: to }));
}

// Concurrent provider calls per org. A 200-member org must not open 200 sockets
// at once (nor hand the provider a 200-message burst from one tenant).
const SEND_CONCURRENCY = 5;

// Render per-recipient (the footer names the recipient) and send. Best-effort:
// a send failure for one member never throws into the sampler. Callers dispatch
// this without awaiting (see evaluateOne) so mail latency stays off the billing
// loop; the concurrency bound here keeps the fan-out itself sane.
async function emailOrg(orgId: string, build: (to: string) => { subject: string; html: string; text: string }): Promise<boolean> {
  const emails = await orgMemberEmails(orgId);
  if (!emails.length) return true;
  let allSent = true;
  for (let i = 0; i < emails.length; i += SEND_CONCURRENCY) {
    const slice = emails.slice(i, i + SEND_CONCURRENCY);
    const results = await Promise.all(
      slice.map((to) => {
        const m = build(to);
        return sendEmail({ to, subject: m.subject, html: m.html, text: m.text, category: 'usage-limits' })
          .catch((): { sent: boolean; skipped?: boolean } => ({ sent: false }));
      }),
    );
    // `skipped` is a deploy with no mail provider: retrying cannot change that.
    if (results.some((r) => !r.sent && !r.skipped)) allSent = false;
  }
  return allSent;
}

/**
 * Recompute one org's gate entry from the stored limit. Safe after a commit;
 * never call it while holding a transaction (it reads on the outer pool).
 */
export async function refreshOrgOverLimit(orgId: string): Promise<void> {
  const rows = (await db.execute(sql`
    SELECT usage_limit_micros FROM credit_accounts WHERE org_id = ${orgId} LIMIT 1
  `)) as any[];
  const effective = effectiveHardLimit(rows[0]?.usage_limit_micros);
  if (effective == null) { overLimitCache.delete(orgId); return; }
  const startMs = monthStartMs();
  await refreshGate(orgId, effective, startMs, () => orgPeriodSpendFast(orgId, startMs));
}
