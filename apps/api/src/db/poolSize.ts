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
 * Connections of the usage read client (usageReadDb.ts): GET /v1/billing/usage
 * reads there, never on the request pool. Two, so one org's month-long scan does
 * not hold up another org's page. Counted in the server budget like the others.
 */
export const USAGE_READ_DB_MAX = 2;

/**
 * Connections of the spend guard's read client (spendGuardReadDb.ts): the
 * month-to-date local sums behind spend caps (spendLocalCache.ts) read there,
 * one at a time, never on a pool a request or another loop queues on. One:
 * nobody waits on a guard read past its budget, and the billing loops' client
 * carries the settlement scan the fresh record depends on. Counted in the
 * server budget like the others.
 */
export const SPEND_GUARD_DB_MAX = 1;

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
 * Connections of the audit retention client (retentionDb.ts): the reconciler's
 * per-org audit retention (auditRetention.ts) runs there, never on the request
 * pool. Its hourly over-cap scan is 24-29 s of cold reads; on a request
 * connection the statements queued behind it waited for the 5 s hedge, and the
 * hedge ran the scan a second time (prod 2026-11-09 02:07: two copies at once,
 * SELECT 1 at 1.8 s, six GET /v1/sandboxes/:id at 7.9-8.3 s). One connection: a
 * hedge on it cannot win (makeClient turns it off), and a trim waits for the
 * scan. Counted in the server budget like the others.
 */
export const RETENTION_DB_MAX = 1;

/**
 * Connections of the live relay's own two clients (browsers/liveRelay.ts), one each,
 * never on the request pool, so a request flood or a slow request cannot hold up the
 * reads that keep the handoff lock current (a process with no read landed for 8 s holds
 * every agent connection, liveRelay.ts fenced). One: each second a process that holds a
 * CDP connection reads the active handoffs there and acks the read, nothing else. The
 * other: while a person's input waits for a handoff, its process reads the acks there,
 * and what a poll does after its ack (expiry, ends, revokes, the GC) runs there, so
 * neither queues behind the other. Counted in the server budget like the others.
 */
export const LIVE_POLL_DB_MAX = 2;

/**
 * Connections of the chunk catalog's client (vol/catalogDb.ts): claims and reports
 * run there, never on the request pool. Six: at the 2026-11-06 peak the catalog
 * held the equivalent of 12, in cold reads, half the request pool. Counted in the
 * server budget like the others. PT_DB_CATALOG_MAX=0 shares the request pool.
 */
export function catalogDbMax(env: Record<string, string | undefined> = process.env): number {
  const n = parseInt(env.PT_DB_CATALOG_MAX ?? '6', 10);
  return Number.isFinite(n) && n >= 0 ? n : 6;
}

export const CATALOG_DB_MAX = catalogDbMax();

/**
 * Connections of the volume reapers' client (vol/gc.ts volLoopDb): the minute
 * reapers run there, never on the request pool. On prod, during a database
 * stall, they held request connections for 40-48 s and user requests queued
 * behind them. Two: the reapers run one step at a time, and a step's
 * unawaited follow-ups (a merge dispatch, a drive sync) may run beside it.
 * Counted in the server budget like the others.
 */
export const VOL_LOOP_DB_MAX = 2;

/** Called once by db/client.ts with the CLAMPED size. */
/**
 * The default background lane's pool (db/lane.ts setBackgroundLane, db/client.ts
 * syncBackgroundPool): what timers, sweepers and leader loops send from outside
 * any request, when db.background_pool is on. Small on purpose: background work
 * queues behind itself here instead of in front of users on the request pool.
 * Created only when the flag is on; counted in the server budget like the others.
 */
export const BACKGROUND_DB_MAX = 4;

/**
 * Connections of the request-settlement client (requestSettlementDb.ts): a
 * single slot for the settlement transaction, independent of the request pool
 * so a closing request cannot wait behind a busy pool.
 */
export const REQUEST_SETTLEMENT_DB_MAX = 1;

/**
 * Connections of the blocker inspector's client (dbBlockers.ts): one slot for
 * pg_stat_activity diagnostics, never on the request pool.
 */
export const BLOCKERS_DB_MAX = 1;

/**
 * Connections of the request pool's stall overflow (db/client.ts stallOverflowClient, db.stall_overflow): fresh
 * connections a NEW request statement takes while the request pool is stalled (db/acquireDeadline.ts). Opened only
 * while the switch is on and a stall is under way, closed after 5 s idle. Counted in the server budget like the
 * others, whether or not the switch is on: the clamp is decided at boot, the switch at every config refresh.
 */
export const STALL_OVERFLOW_DB_MAX = 4;

function envPositiveInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Every connection one control-plane process opens OUTSIDE its request pool
 * and control pool: the dedicated clients it owns (request settlement, blocker
 * inspector, sweep, status, billing read, admin read, prewarm, catalog, usage
 * read, spend guard, retention, volume reapers, live relay, background lane,
 * stall overflow).
 *
 * Derived from the same constants db/client.ts uses to clamp its pool, so the
 * server budget and the alert threshold cannot disagree when a pool is added.
 */
export function controlPlaneFixedDbMax(env: Record<string, string | undefined> = process.env): number {
  return REQUEST_SETTLEMENT_DB_MAX + BLOCKERS_DB_MAX + SWEEP_DB_MAX + STATUS_DB_MAX
    + BILLING_READ_DB_MAX + ADMIN_READ_DB_MAX + PREWARM_READ_DB_MAX + catalogDbMax(env)
    + USAGE_READ_DB_MAX + SPEND_GUARD_DB_MAX + RETENTION_DB_MAX + VOL_LOOP_DB_MAX
    + LIVE_POLL_DB_MAX + BACKGROUND_DB_MAX + STALL_OVERFLOW_DB_MAX;
}

/**
 * `db_conn_leak`'s per-colour budget: every pool a control-plane colour can
 * open (its request pool, control pool and every dedicated client). The alert
 * fires only when connections exceed two full colours (a blue-green swap), so
 * this number must track the real pool architecture — in 2026-12 the dedicated
 * clients had grown one colour from 16 to 46 while the alert still assumed 16.
 */
export function controlPlaneDbConnections(env: Record<string, string | undefined> = process.env): number {
  return envPositiveInt(env.PT_DB_POOL_MAX, 8) + envPositiveInt(env.PT_DB_POOL_CONTROL_MAX, 8) + controlPlaneFixedDbMax(env);
}

export function publishRequestPoolMax(n: number): void {
  if (Number.isFinite(n) && n > 0) poolMax = n;
}

/** The request pool's real size. */
export function requestPoolMax(): number {
  return poolMax;
}

/**
 * How long a request-pool connection lives, in seconds: retired by this client,
 * before the database's edge ends most of them.
 *
 * PlanetScale's edge closes connections: a SYN/FIN capture on pt-cp over 7 minutes
 * of 2026-11-06 saw 53 closes from its three addresses, and the 27 whose birth was
 * in the window were 91-253 s old, p50 205 s. 24 of those 27 were past 150 s. Why it
 * closes them is not known. Those closes catch statements on the wire, 164-280 an
 * hour that day ([db.dropped], [db.unsent]), and a statement queued on a connection
 * that has gone silent waits for the 5 s hedge: 52% of that day's 173 hedges
 * answered within 100 ms of firing. A connection this client ends is taken out of
 * the pool first and finishes what it has in flight, so nothing is lost
 * (db/lifetimeRetire.int.test.ts).
 *
 * The edge closes busy connections SOONER now, and sooner the busier they are:
 * on 2026-11-11 the connections under the 1,215 statements it caught in 6 hours
 * ([db.dropped]/[db.unsent] age_s) were p10 68 s, p50 97 s, p90 124 s old, 85%
 * of them before this client's old 120-150 s retirement, and by hour p50 fell
 * from 114-119 s at night to 90-93 s at the 10-11Z peak (373 caught an hour).
 * A volume limit, not an age: a retirement must come before most busy
 * connections reach it. 42-70 s puts 87% of those closes past it.
 *
 * Each slot draws its own value, so a pool born in one burst does not retire in
 * one burst (a 28 s spread). PT_DB_REQUEST_LIFETIME_S sets the top of the range;
 * 0 turns it off. This churn replaces the edge's: 120 s across every pool
 * fragmented the allocator in August (client.ts), but on 2026-11-06 rss peaked at
 * 0.92 GB with these connections already living about 200 s and the driver
 * opening 16 a minute, and on 2026-11-11 the edge's own closes already added
 * 10-20 opens a minute at the peak: retiring first changes how they end, abruptly
 * with statements on the wire or after draining, more than how many there are.
 */
export const REQUEST_LIFETIME_TOP_S = 70;
export function requestLifetimeS(
  env: Record<string, string | undefined> = process.env,
  random: () => number = Math.random,
): number | null {
  const raw = env.PT_DB_REQUEST_LIFETIME_S;
  const top = raw === undefined || raw.trim() === '' ? REQUEST_LIFETIME_TOP_S : Number(raw);
  if (!Number.isFinite(top) || top <= 0) return null;
  return top * (0.6 + 0.4 * random());
}
