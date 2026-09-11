/**
 * How long a cached spend-limit verdict may be trusted, shared by the org gate
 * (spendLimits.ts) and the per-member gate (userSpendLimits.ts).
 *
 * Every process refreshes both caches once a minute — the leader as part of the
 * sampler sweep, everyone else through startSpendLimitRefresher. Ten missed
 * refreshes is not a blip, it is the evaluator being down, and at that point the
 * cache is not answering "is this org over its limit" but "was it, at some
 * unknown time in the past". Fail-open is these caches' documented contract, so
 * an answer that old stops being served.
 *
 * IT LIVES IN ITS OWN MODULE for the same reason usageSource.ts does. Several
 * route suites mock.module `./spendLimits` wholesale with a partial stub;
 * userSpendLimits.ts imports from it, so every new export there breaks those
 * files at load with "Export named '…' not found". A constant both gates need is
 * exactly the shape that keeps happening, so it is importable without dragging
 * spendLimits in.
 */
export const GATE_MAX_AGE_MS = 10 * 60_000;
