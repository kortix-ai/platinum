// THE MONTH-TO-DATE LOCAL AGGREGATE, OFF THE REQUEST PATH.
//
// A spend cap's figure is max(this region's own usage rows, the global period
// row + this region's unshipped accruals) — see spendLimits.orgPeriodSpendParts.
// The global row and the outbox are one indexed row and a handful of pending
// rows. The local side is a month-long aggregate over billing_events and
// billing_usage_segments, and for a heavy org it is not cheap at all:
//
//   PROD 2026-10-28, the founder's org, 28 days into the month, read-only
//   EXPLAIN (ANALYZE, BUFFERS): 866,779 usage segments + 92,911 raw rows +
//   23,433 request receipts = 135 s, 544k buffers. GET /v1/billing/limits
//   answered 503 after the 30 s statement timeout, every time; `ptxp usage`
//   gave up after 63 s; the gate's refresh swallowed the timeout as spend = 0.
//   The global row for the same org: 0.1 ms, and within 1.4% of the local sum
//   (global $7,120.68, local segments $7,020.84 + ~$100 raw).
//
// Under billing.write_mode 'accumulators' (prod) and 'dual', every settlement
// records an 'org'/'user' accrual that ships into the global period rows, so
// global + pending IS the record and the local sum is a guard (replication lag
// in a region that is not the home one). There the local side is read in the
// background, single-flight per key, and a caller waits for it at most its
// budget: a fresh value is used, else the last one (spend never falls within a
// period, so an older local sum is still a true lower bound), else none.
// Under 'events' the global sandbox side stays 0 and the local sum is the only
// record, so it is read synchronously exactly as before.
//
// Its own module, importing nothing that route suites mock (see
// spendGatePolicy.ts): both spendLimits.ts and userSpendLimits.ts use it.

import { cfgString, K } from './config';

/** A local sum this recent is used as is. */
const LOCAL_FRESH_MS = 5 * 60_000;
/**
 * AN EXPENSIVE SUM IS KEPT LONGER: for LOCAL_COST_REUSE times what its read
 * took, at least LOCAL_FRESH_MS and at most LOCAL_FRESH_MAX_MS. So a read of
 * up to 10 s occupies the database for at most 1/360 of the time per key.
 *
 * Prod 2026-12-08/09, 24 h: the guard's month-to-date read logged 114 times
 * past 1 s outside any request (p50 4.8 s, max 12.2 s, waiting on IO), every
 * few minutes all day, and the hedge sent it a second time 44 times. At 14:16 a
 * browser read queued behind one of them, 7.75 s into IO, the minute the status
 * page's `select 1` took 6.1 s. A read that costs 5 s is now reused for 30
 * minutes instead of 5; a read of a few ms is refreshed every five minutes as
 * before. (It runs on its own one-connection client: spendGuardReadDb.ts.)
 *
 * An older sum is still right for what it is used for: spend never falls within
 * a period, so it stays a lower bound, and the record (the global row plus the
 * pending accruals) is read fresh on every call.
 */
const LOCAL_COST_REUSE = 360;
const LOCAL_FRESH_MAX_MS = 60 * 60_000;
/** Retry after a failed read: one minute, doubling, at most an hour. */
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const MAX_ENTRIES = 20_000;

/** How long a local sum whose read took `costMs` is used as is. */
export function localFreshMs(costMs: number): number {
  const scaled = Number.isFinite(costMs) && costMs > 0 ? LOCAL_COST_REUSE * costMs : 0;
  return Math.min(LOCAL_FRESH_MAX_MS, Math.max(LOCAL_FRESH_MS, scaled));
}

type Entry<T> = { value?: T; at: number; costMs: number; inflight?: Promise<void>; failures: number; retryAt: number };
const cache = new Map<string, Entry<unknown>>();
const counters = { hits: 0, stale: 0, misses: 0, failures: 0 };

/** The local sum is a guard, not the record (see above). */
export function localIsGuardOnly(): boolean {
  const m = String(cfgString(K.BILLING_WRITE_MODE) ?? 'events');
  return m === 'accumulators' || m === 'dual';
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * ONE GUARD READ AT A TIME IN A PROCESS. The sweep refreshes every expired key
 * in the same tick (budget 0 waits for none), and each member cap adds two
 * statements. Run together they would queue on the database client anyway, and
 * the wait would be counted as each read's cost: a 20 ms read behind a 12 s one
 * would be kept for an hour. Taken in turn, a read is timed from its own turn,
 * so its cost is the database's answer time and nothing else.
 */
let guardTail: Promise<void> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = guardTail.then(fn);
  guardTail = run.then(() => {}, () => {});
  return run;
}

/**
 * `compute()`'s last value for `key`: fresh when it is, else refreshed in the
 * background (single-flight) and waited for at most `budgetMs`; the last value
 * known when the refresh is not done in time; null when there never was one.
 */
export async function cachedLocal<T>(key: string, compute: () => Promise<T>, budgetMs: number, now = Date.now()): Promise<T | null> {
  let e = cache.get(key) as Entry<T> | undefined;
  if (!e) {
    if (cache.size >= MAX_ENTRIES) {
      for (const [k, v] of cache) if (!v.inflight && now - v.at > RETRY_MAX_MS) cache.delete(k);
      while (cache.size >= MAX_ENTRIES) { const k = cache.keys().next(); if (k.done) break; cache.delete(k.value); }
    }
    e = { at: 0, costMs: 0, failures: 0, retryAt: 0 };
    cache.set(key, e as Entry<unknown>);
  }
  if (e.value !== undefined && now - e.at < localFreshMs(e.costMs)) { counters.hits++; return e.value; }
  if (!e.inflight && now >= e.retryAt) {
    const entry = e;
    entry.inflight = inTurn(async () => {
      const t0 = performance.now();
      const v = await compute();
      return { v, costMs: performance.now() - t0 };
    }).then(
      ({ v, costMs }) => { entry.value = v; entry.at = Date.now(); entry.costMs = costMs; entry.failures = 0; entry.retryAt = 0; },
      (err: any) => {
        counters.failures++;
        entry.failures++;
        entry.retryAt = Date.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (entry.failures - 1));
        console.warn(`[spend-local] ${key}: local month-to-date read failed (#${entry.failures}), the global row stands alone until ${new Date(entry.retryAt).toISOString()}: ${err?.message ?? err}`);
      },
    ).finally(() => { entry.inflight = undefined; });
  }
  if (e.inflight && budgetMs > 0) await Promise.race([e.inflight, sleep(budgetMs)]);
  if (e.value === undefined) { counters.misses++; return null; }
  if (Date.now() - e.at >= localFreshMs(e.costMs)) counters.stale++; else counters.hits++;
  return e.value;
}


/** Test seam. */
export function __resetLocalSpendCache(): void {
  cache.clear();
  counters.hits = counters.stale = counters.misses = counters.failures = 0;
}
