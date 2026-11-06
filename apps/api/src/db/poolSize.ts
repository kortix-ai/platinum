/**
 * The request pool's ACTUAL size, published separately from the pool itself.
 *
 * WHY ITS OWN MODULE, and it is the same reason spendGatePolicy.ts exists.
 * Several route suites `mock.module('../db/client', …)` with a partial stub, so
 * ANY new export on db/client breaks those files at load with
 * "Export named '…' not found" — six suites broke on the first attempt at
 * putting this there. A constant that a non-database module needs is exactly the
 * shape that keeps happening, so it lives where it can be imported without
 * dragging the client in, and without widening the client's surface.
 *
 * WHY A SETTER RATHER THAN A CONSTANT. The requested pool size is CLAMPED at
 * boot against the server's real connection budget (db/client.ts decidePoolSize
 * — a prod outage came from oversubscribing it). A cap derived from the
 * unclamped env would therefore not be strictly below the pool on exactly the
 * deployments where that property matters most. db/client.ts publishes the
 * clamped number here once it knows it.
 *
 * The default matches db/client.ts's own `PT_DB_POOL_MAX ?? 8`, so a consumer
 * that somehow reads before the client has loaded gets the same answer the
 * client would have given, never zero.
 */
let poolMax = (() => {
  const n = parseInt(process.env.PT_DB_POOL_MAX ?? '8', 10);
  return Number.isFinite(n) && n > 0 ? n : 8;
})();

/**
 * Connections of the block sweep's own client (vol/gc.ts sweepDb). Here so
 * db/client.ts can count them in the server budget without gc.ts importing a
 * new name from the client module.
 */
export const SWEEP_DB_MAX = 4;

/**
 * Connections of the public status page's own client (status.ts statusDb):
 * its 7-day reads run there, never on the request pool. Counted in the server
 * budget the same way as the sweep's.
 */
// Two: the minute sampler's component reads must not wait behind the
// 10-minute performance read (seconds on a cold host_commands).
export const STATUS_DB_MAX = 2;

/**
 * Connections of the billing loops' read client (billingReadDb.ts): the
 * sampler's per-minute candidate scan and the post-cutover sentinel's checks
 * run there, never on the request pool. Two, so the sampler does not queue
 * behind a sentinel check. Counted in the server budget like the others.
 */
export const BILLING_READ_DB_MAX = 2;

/**
 * Connections of the admin panel's analytics client (adminReadDb.ts): the
 * cached aggregates behind capacity.json, capacity-plan.json, top-orgs.json
 * and billing.json are read there, never on the request pool. One: they
 * refresh behind the panel's polls (analyticsCache.ts staleMs), so waiting on
 * each other costs only the panel. Counted in the server budget like the
 * others.
 */
export const ADMIN_READ_DB_MAX = 1;

/**
 * Connections of the template prewarm pass's read client (templatePrewarmReadDb.ts):
 * its selector runs there, never on the request pool. One: the pass runs one
 * selector at a time. Counted in the server budget like the others.
 */
export const PREWARM_READ_DB_MAX = 1;

/**
 * Connections of the chunk catalog's client (vol/catalogDb.ts): claims and reports
 * run there, never on the request pool. Six: at the 2026-11-06 peak the catalog
 * held the equivalent of 12, in cold reads, half the request pool. Counted in the
 * server budget like the others. PT_DB_CATALOG_MAX=0 shares the request pool.
 */
export const CATALOG_DB_MAX = (() => {
  const n = parseInt(process.env.PT_DB_CATALOG_MAX ?? '6', 10);
  return Number.isFinite(n) && n >= 0 ? n : 6;
})();

/** Called once by db/client.ts with the CLAMPED size. */
export function publishRequestPoolMax(n: number): void {
  if (Number.isFinite(n) && n > 0) poolMax = n;
}

/** The request pool's real size. */
export function requestPoolMax(): number {
  return poolMax;
}
