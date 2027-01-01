import { dbPrepareFor, withPreparedStatements } from './prepare';
import { armWarm, warmOptsFor } from './warmOnOpen';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import { ADMIN_READ_DB_MAX, BACKGROUND_DB_MAX, BILLING_READ_DB_MAX, CATALOG_DB_MAX, LIVE_POLL_DB_MAX, PREWARM_READ_DB_MAX, RETENTION_DB_MAX, publishRequestPoolMax, requestLifetimeS, SPEND_GUARD_DB_MAX, STATUS_DB_MAX, SWEEP_DB_MAX, USAGE_READ_DB_MAX, VOL_LOOP_DB_MAX, controlPlaneFixedDbMax } from './poolSize';
import { laneRouted, setBackgroundLane, warmRequestPool, withStatementDeadline } from './lane';
import { STALL_OVERFLOW_DB_MAX, acquireMetricsLines, overflowAcquireStats, withAcquireDeadline } from './acquireDeadline';
import { createRoomGate, roomFromRow, roomSql, type DbRoom } from './stallOverflowRoom';
import { withReadOnlyRetry } from './readOnlyRetry';
import { inRequestScope, withBackgroundWatch } from './backgroundStatements';
import { egressOption, poolLabel } from './egressMeter';
import { lostBackendOption } from './lostBackends';
import { requestQueryObserver } from '../reliabilityMetrics';

const DEFAULT_URL = 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';
export const url = process.env.DATABASE_URL ?? DEFAULT_URL;
if (process.env.PT_PRODUCTION === '1' && url === DEFAULT_URL) {
  throw new Error('refusing to start: DATABASE_URL still has the dev "devpass_change_me" placeholder but PT_PRODUCTION=1');
}

// Pool sizing rationale (research/postgres/04-connection-pooling.md):
//   max:64           — at 50-concurrent /sandboxes load each request needs
//                      ~2 connections. 20 was too tight; 64 gives headroom
//                      on a 60GB box. Override via PT_DB_POOL_MAX.
//   max_lifetime:120  — WAS 1800 (30 min), for the plan-cache reason below. That
//                       is also how long a WRITE-DEAD connection stays in the
//                       pool. On 2026-08-03 PlanetScale moved the primary and
//                       some pooled connections kept landing on a read-only
//                       backend: the CP logged `cannot execute UPDATE/INSERT in
//                       a read-only transaction` 593 times in 20 minutes —
//                       heartbeats, command polls, the reconciler cycle,
//                       seed-baker and leader-lease renewal all failing — while
//                       a FRESH connection wrote fine and pg_is_in_recovery()
//                       was false. Nothing evicts a poisoned connection, so the
//                       blast radius was bounded only by max_lifetime.
//                       120s keeps the plan-cache recycling (its original
//                       purpose) and bounds a repeat to ~2 minutes instead of
//                       ~30. At a ~15-connection pool that is ~7 reconnects a
//                       minute, which the pooler absorbs.
//                       This is a MITIGATION, and it only ever addressed the
//                       per-CONNECTION shape. 2026-08-11 was per-TRANSACTION:
//                       the pooler routed individual transactions to a read-only
//                       backend, so no connection lifetime could help. The fix
//                       for that is db/readOnlyRetry.ts, which retries SQLSTATE
//                       25006 onto a different backend. max_lifetime stays at
//                       120 for its original plan-cache purpose.
//   connect_timeout:5  — fail fast on DB unreachable; CP returns 503 instead
//                        of hanging Bun's event loop.
//   statement_timeout  — per-session runaway-query cap. Set SERVER-SIDE
//                        (`ALTER ROLE <user> SET statement_timeout='30000'`), NOT
//                        as a startup parameter: the prod PgBouncer transaction
//                        pooler rejects it (see connection{} note below).
//   application_name   — shows in pg_stat_activity per CP process.
// Default sized for the SMALLEST database we actually run against (PlanetScale
// PS-10, max_connections=25), not for a big one. The old default of 64 could not
// fit that server even once, and nothing checked — see assertPoolFitsServer and
// the 2026-08-04 incident. Raise it per-environment via PT_DB_POOL_MAX when the
// server genuinely has the headroom; the boot guard will confirm.
//
// A SCRIPT'S POOLS. PT_DB_SCRIPT_POOL_MAX caps the request and control pools of
// a process that is not the API server: the script units (infra/systemd:
// alert-cron, vol-sweep, cas-gc and its tick; deploy-bundle.sh's template
// prebuild and telemetry schema steps) set it. They load node.env, which sizes
// the API (PT_DB_POOL_MAX 12-24 on us-east), and a script's pools have no reason
// to grow that far on a database that 100 connections serve. Its own variable,
// not PT_DB_POOL_MAX overridden: alert-cron reads PT_DB_POOL_MAX to size
// db_conn_leak's threshold (db/poolSize.ts controlPlaneDbConnections), so it
// must still read the API's number. The API server ignores it (Bun.main is
// src/server.ts), so a copy that lands in node.env cannot shrink the API's pools.
const serverMain = /[\\/]src[\\/]server\.ts$/.test(Bun.main);
const scriptPoolMaxSet = Math.max(0, parseInt(process.env.PT_DB_SCRIPT_POOL_MAX ?? '0') || 0);
if (serverMain && scriptPoolMaxSet > 0) {
  console.error(`[db] PT_DB_SCRIPT_POOL_MAX=${scriptPoolMaxSet} is in the API server's environment: ignored. It caps script units only; set it in their unit files, never in /etc/platinum.env or node.env`);
}
const scriptPoolMax = serverMain ? 0 : scriptPoolMaxSet;
const capForScript = (n: number) => (scriptPoolMax > 0 ? Math.min(n, scriptPoolMax) : n);
const poolRequested = capForScript(parseInt(process.env.PT_DB_POOL_MAX ?? '8'));

/**
 * Ask the server how many connections exist, BEFORE building the real pool.
 *
 * One short-lived max:1 client. If anything goes wrong we return null and the
 * requested size stands — a diagnostic must never be what stops the CP booting.
 */
async function probeServerConnLimit(): Promise<{ maxConn: number; usable: number; others: number } | null> {
  let probe: ReturnType<typeof postgres> | null = null;
  try {
    probe = postgres(url, { max: 1, connect_timeout: 5, idle_timeout: 1, prepare: false,
      connection: { application_name: 'platinum-cp-probe' } as any });
    const [row] = await probe`
      SELECT current_setting('max_connections')::int AS max_conn,
             current_setting('superuser_reserved_connections')::int AS reserved,
             (SELECT count(*) FROM pg_stat_activity
               WHERE application_name NOT LIKE 'platinum-cp%'
                 AND application_name <> 'platinum-listen'
                 AND application_name <> 'platinum-cp-probe')::int AS others` as any[];
    const maxConn = Number(row?.max_conn ?? 0);
    if (!maxConn) return null;
    return { maxConn, usable: maxConn - Number(row?.reserved ?? 0), others: Number(row?.others ?? 0) };
  } catch { return null; }
  finally { try { await probe?.end({ timeout: 2 }); } catch { /* nothing to salvage */ } }
}

/**
 * Are we talking to a transaction pooler rather than Postgres directly?
 *
 * Port is the signal, because it is the one thing that is true of every
 * deployment we run: PgBouncer/PlanetScale sit on 6432, direct Postgres on
 * 5432. Deliberately NOT a feature probe — this decision is made at boot before
 * the pool exists, and a probe that fails must not silently downgrade us into
 * the starved path.
 *
 * Wrong in the safe direction: if this ever returns false for a pooled URL, we
 * simply get the old conservative clamp back.
 */
/**
 * The pool-size decision, as a pure function.
 *
 * It lived inline in a module-level block that runs at import, so the only way
 * to "test" it was to assert on the SHAPE OF THE SOURCE — and a source
 * assertion cannot tell you whether a branch is TAKEN. That is exactly how the
 * starvation shipped: the code read correctly and ran wrongly.
 */
export function decidePoolSize(args: {
  requested: number; controlRequested: number;
  usable: number; others: number; pooled: boolean; headroom?: number;
}): number {
  const { requested, controlRequested, usable, others, pooled, headroom = 4 } = args;
  // Behind a transaction pooler a client connection is not a server backend, so
  // the backend budget does not bound the client pool.
  if (pooled) return requested;
  const free = usable - others - headroom;
  return Math.min(requested, Math.max(2, free - controlRequested));
}

export function isTransactionPooler(u: string): boolean {
  try { return new URL(u).port === '6432'; } catch { return false; }
}

function poolerHost(u: string): string {
  try { const x = new URL(u); return `${x.hostname}:${x.port}`; } catch { return 'unknown'; }
}

/**
 * CLAMP the pool to what the server can actually take.
 *
 * A warning was not enough. On 2026-08-04 PT_DB_POOL_MAX=40 against a PS-10
 * (max_connections=25) exhausted the slots, PgBouncer lost its own auth
 * connection, and it began serving the READ-ONLY REPLICA — every write in the
 * fleet failing with SQLSTATE 25006 while pg_is_in_recovery() still said primary
 * and /health stayed green. I set it to 8 live and the incident cleared.
 *
 * The next deploy put 40 straight back, because /etc/platinum.env is rendered
 * from the committed encrypted profile. The boot guard printed its CRITICAL line
 * naming the exact fix — and the CP started anyway and re-exhausted the server.
 * A guard that can be ignored by a config file is not a guard.
 *
 * So the environment now expresses a REQUEST, and the server has the final say.
 * 60% of usable leaves room for the other consumers on the same database: each
 * host's edge proxy, replication, the provider's exporter/pooler/Patroni, and the
 * second CP colour that is briefly live during a blue-green swap.
 *
 * Fail-open by design: if the probe cannot answer, the requested size stands.
 * Refusing to size a pool because a probe timed out would turn a slow database
 * into no control plane at all.
 */
const _limit = await probeServerConnLimit();
const controlMaxRequested = capForScript(parseInt(process.env.PT_DB_POOL_CONTROL_MAX ?? '8'));
// Account for the independently cancellable request-meter connection, the
// block sweep's own client (vol/gc.ts), the status page's (status.ts), the
// billing sampler's read client (billing.ts), the admin panel's analytics
// client (adminReadDb.ts), the template prewarm pass's read client
// (templatePrewarmReadDb.ts), the chunk catalog's client (vol/catalogDb.ts) and
// the usage read client (usageReadDb.ts), the audit retention client (retentionDb.ts),
// the volume reapers' client (vol/gc.ts volLoopDb) and the live relay's handoff poll
// (browsers/liveRelay.ts pollDb)
// without changing the configured capacity of other
// control loops.
const controlBudget = controlMaxRequested + controlPlaneFixedDbMax();
let poolMax = poolRequested;
if (_limit) {
  // Size from what is ACTUALLY free, not a percentage of the theoretical total.
  //
  // A flat 60% was still too generous: on the prod PS-10, PlanetScale's own
  // processes hold 15 of the 25 connections (an unnamed pool, Patroni's
  // heartbeat and REST API, two replication streams), so 60% of 22 handed us a
  // budget larger than the server had left. Counting the live non-CP backends
  // makes the number real. HEADROOM covers the other consumers that are not
  // connected at this instant — each host's edge proxy, and the second CP colour
  // during a blue-green swap.
  const HEADROOM = 4;
  const free = _limit.usable - _limit.others - HEADROOM;
  const budget = Math.max(2, free - controlBudget);

  // THROUGH A TRANSACTION POOLER, A CLIENT CONNECTION IS NOT A SERVER BACKEND.
  //
  // The clamp above counts server backends in pg_stat_activity and spends that
  // budget on our CLIENT pool. That is the right model for a DIRECT connection
  // (5432), where the two are the same thing — which is what the 2026-08-04
  // incident was: PT_DB_POOL_MAX=40 against a 25-connection server.
  //
  // We do not connect directly. DATABASE_URL points at PgBouncer on 6432 in
  // TRANSACTION mode, which multiplexes: a backend is held only for the length
  // of a transaction, so N client connections consume far fewer than N backends.
  // Applying the backend budget to the client pool therefore starves us for a
  // shortage that pooling has already solved.
  //
  // It did, catastrophically. PlanetScale's own processes hold ~15 of the 25
  // (their unnamed pool, Patroni, two replication streams, the exporter,
  // PgBouncer itself), so free was 22-15-4 = 3 and the main pool clamped to
  //
  //     [db] CLAMPING request pool 8 -> 2
  //
  // The entire control plane — every API request, the reconciler, and
  // sandboxProxy.lookupRoute — ran on TWO client slots. 2026-08-08 produced
  // "write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432" from lookupRoute,
  // statement timeouts, and heartbeat reads stalling long enough that all three
  // hosts read as silent at once. Worse, an operator's own psql session counts
  // toward `others`, so investigating the outage tightened the clamp further.
  //
  // So: behind a pooler, keep the requested client pool and let the pooler do
  // its job. The clamp stays exactly as it was for a direct connection.
  const pooled = isTransactionPooler(url);
  poolMax = decidePoolSize({
    requested: poolRequested, controlRequested: controlBudget,
    usable: _limit.usable, others: _limit.others, pooled, headroom: HEADROOM,
  });
  if (pooled) {
    console.log(
      `[db] pool ${poolRequested}+${controlMaxRequested}ctl+1meter+${SWEEP_DB_MAX}sweep+${STATUS_DB_MAX}status+${BILLING_READ_DB_MAX}billing+${ADMIN_READ_DB_MAX}admin+${PREWARM_READ_DB_MAX}prewarm+${CATALOG_DB_MAX}catalog+${USAGE_READ_DB_MAX}usage+${SPEND_GUARD_DB_MAX}spendguard+${RETENTION_DB_MAX}retention+${VOL_LOOP_DB_MAX}vol-loops+${LIVE_POLL_DB_MAX}live kept: connected via a TRANSACTION POOLER ` +
      `(${poolerHost(url)}), where client connections are multiplexed onto server backends. ` +
      `The backend-based budget (${budget}) does not bound the client pool; clamping to it starved ` +
      `the CP to 2 slots on 2026-08-08. server max_connections=${_limit.maxConn}, ` +
      `${_limit.others} backends held by others.`);
  } else if (poolRequested > budget) {
    console.error(
      `[db] CLAMPING request pool ${poolRequested} -> ${budget}. The server allows ` +
      `${_limit.maxConn} connections (${_limit.usable} non-superuser), ${_limit.others} are already ` +
      `held by other processes, and this CP also runs a ` +
      `control pool of ${controlMaxRequested}. Oversubscribing exhausts the slots, which makes ` +
      `PgBouncer fail its auth refresh and serve the READ-ONLY REPLICA — every write then fails ` +
      `with "cannot execute INSERT in a read-only transaction" while health stays green. ` +
      `Fix PT_DB_POOL_MAX in the environment; this clamp is a backstop, not a setting. ` +
      `(prod incident 2026-08-04)`);
    poolMax = budget;
  } else {
    console.log(`[db] pool ${poolMax}+${controlMaxRequested}ctl+1meter+${SWEEP_DB_MAX}sweep+${STATUS_DB_MAX}status+${BILLING_READ_DB_MAX}billing+${ADMIN_READ_DB_MAX}admin+${PREWARM_READ_DB_MAX}prewarm+${CATALOG_DB_MAX}catalog+${USAGE_READ_DB_MAX}usage+${SPEND_GUARD_DB_MAX}spendguard+${RETENTION_DB_MAX}retention+${VOL_LOOP_DB_MAX}vol-loops+${LIVE_POLL_DB_MAX}live of ${_limit.usable} usable ` +
      `(${_limit.others} held by others, server max_connections=${_limit.maxConn})`);
  }
}
const dbPrepare = dbPrepareFor(url);
console.log(`[db] prepared statements ${dbPrepare ? 'ON' : 'OFF'} (${dbPrepare ? 'direct endpoint' : 'pooler port or PT_DB_PREPARE=0'})`);
const baseOpts = {
  idle_timeout: 30,
  // 1800 (30 min) — RESTORED to its original plan-cache value on 2026-08-13.
  //
  // It was cut to 120 as a MITIGATION for a POOLER failure: behind
  // PlanetScale's pooler, a connection could land on a read-only backend and
  // stay poisoned, and nothing evicts a poisoned connection — so max_lifetime
  // was the only bound on the blast radius. #615 moved prod to the DIRECT
  // endpoint (:5432). There is no pooler, so there is no poisoned connection to
  // bound, and the mitigation now buys nothing.
  //
  // It was not free. 120s recycles a ~16-connection pool ~8 times a minute
  // forever, and that churn fragments the allocator: prod reached rss 5.58 GB
  // against heapUsed 0.72 GB — 93% of the 6 GB cgroup limit — roughly every 12
  // hours, paging cp.memory.pressure and needing a restart that dropped it to
  // 0.12 GB. Live objects were never the problem; the ~4.8 GB gap is freed
  // pages the allocator has not returned.
  //
  // If prod is ever pointed back at :6432, this must go back to 120 — the
  // mitigation is correct for that world and only that world.
  max_lifetime: 1800,
  connect_timeout: 5,
  // Server-side prepared statements: on for a direct endpoint, off behind
  // PgBouncer, PT_DB_PREPARE overrides. `prepare: false` used to be
  // unconditional and cost a Describe round trip on EVERY parameterized
  // statement — see db/prepare.ts for the measurement.
  prepare: dbPrepare,
};

// STARTUP PARAMETERS — only PgBouncer-tracked ones belong in the connection{}
// blocks below. The prod DB is behind a PgBouncer *transaction* pooler that
// REJECTS any other GUC in the startup packet ("unsupported startup parameter:
// X"), which fails EVERY pooled connection and silently degrades the CP to a
// DB-less follower: the 2026-06-18 bring-up incident, where statement_timeout
// lived here. Per-query caps must be set server-side (`ALTER ROLE … SET
// statement_timeout`). This is enforced two ways so it can never silently
// recur: db-client-guards.test.ts (CI) rejects any non-tracked key in EVERY
// connection{} block, and preflightDB() (below) crashes the CP loud at boot if
// a connection can't be made.
// A STARVED POOL MUST NEVER BE SURVIVABLE IN SILENCE.
//
// The clamp above is a safety backstop, and on 2026-08-08 it did its job so
// quietly that nobody noticed the control plane had been running all night on
// TWO client connections. What that looks like from outside is not "the pool is
// small" — it is `write CONNECT_TIMEOUT …:6432` from sandboxProxy.lookupRoute,
// statement timeouts, and every host heartbeat aging at once until the fleet
// reads as down. Hours of user-visible failure whose true cause was one log line
// at boot.
//
// So the floor is announced through the same channel every other production
// error uses, not just stdout. A CP that cannot get a workable pool is a CP that
// will time out real requests, and that must page BEFORE the symptoms do.
const POOL_FLOOR = 4;
if (poolMax < POOL_FLOOR) {
  const msg =
    `[db] STARVED POOL: the main pool is ${poolMax} (floor ${POOL_FLOOR}). The control plane serves ` +
    `every API request, the reconciler and sandboxProxy.lookupRoute from this pool — at this size it ` +
    `WILL time out user requests and stall host heartbeats until the fleet reads as silent. ` +
    `Either the server is out of connections or the clamp is mis-measuring: if DATABASE_URL points at ` +
    `a transaction pooler (:6432) the backend count does not bound the client pool. ` +
    `(prod incident 2026-08-08)`;
  console.error(msg);
  // Fire-and-forget: observability is initialised by the server, and a boot-time
  // import cycle here would be worse than a late alert.
  void import('../observability')
    .then((o) => o.observabilityEnabled?.() && o.captureMessage?.(msg, 'error', { poolMax, floor: POOL_FLOOR }))
    .catch(() => { /* the console line above is the floor */ });
}

// EVERY query — raw tagged template, drizzle statement, or transaction — leaves
// through withReadOnlyRetry, so a pooler that hands us a read-only backend is
// retried onto a different one instead of surfacing as a 503 (incident
// 2026-08-11; see db/readOnlyRetry.ts). Wrapped BEFORE drizzle() is built on it
// so the ORM inherits it rather than needing its own pass.
// Publish the CLAMPED pool size for the admission cap that has to stay strictly
// below it (spawnAdmission.ts). Deliberately NOT a new export on this module:
// several route suites mock.module this file with a partial stub, so any export
// added here breaks them at load — see db/poolSize.ts.
publishRequestPoolMax(poolMax);

// withPreparedStatements sits INSIDE the retry proxy: drizzle's postgres-js
// driver calls client.unsafe() with no options, and postgres.js defaults that
// to prepare:false whatever the client was built with (db/prepare.ts).
//
// withBackgroundWatch times what a timer, sweeper or leader loop sends on this
// pool from outside any request and logs the slow ones ([db.background.slow]):
// they hold up the user statements queued behind them (db/backgroundStatements.ts).
//
// egressOption counts the bytes every statement receives, per pool, in the
// driver: the database bills them as egress (db/egressMeter.ts). Counting
// only: this module prints nothing about it. The [db.egress] lines and the
// budget alert belong to a process that calls startEgressReporter().
//
// lostBackendOption ends the backend behind a socket that went away, which the
// database's edge can leave running (db/lostBackends.ts).
//
// max_lifetime: a function, so each of the pool's slots draws its own (postgres.js
// asks once per slot). Only this pool: ctl connections live 800 s and more, so the
// edge's closes do not reach them (db/poolSize.ts requestLifetimeS).
//
// laneRouted: background work run in a lane (db/lane.ts runInLane, the volume
// reapers) sends what reaches this client to the lane's own pool instead.
//
// withAcquireDeadline: a request whose statement cannot get a connection within
// connect_timeout, or that arrives while the pool answers nothing, fails at once
// with a retryable 503 instead of queueing behind the stall (db/acquireDeadline.ts).
// STALL OVERFLOW (db.stall_overflow, db/acquireDeadline.ts). While the request pool is stalled, a NEW request
// statement goes to these fresh connections instead of failing 53300: prod EU 2026-12-25 10:50:03, the pool's
// SELECT 1 took 5,556 ms (re-check 5,008) while another client's answered in 131 ms. At most STALL_OVERFLOW_DB_MAX
// connections, each closed after 5 s idle and retired at 60 s, so it drains once the pool answers again. Not in the
// boot budget: it takes a connection only when the database reports the room (db/stallOverflowRoom.ts, read on the
// status page's client, which status.ts registers here); without that, the statement fails 53300 as it does with the
// switch off. Guarded by its own acquire deadline and recovery probe. config.ts loadConfig sets the switch on every
// refresh (syncStallOverflow). Off: no client, no reading, no probe; the request pool is wrapped exactly as before.
let stallOverflowOn = false;
let stallOverflowSql: ReturnType<typeof postgres> | null = null;
let roomReader: (() => Promise<DbRoom | null>) | null = null;
const overflowRoom = createRoomGate(() => (roomReader ? roomReader() : Promise.resolve(null)), STALL_OVERFLOW_DB_MAX);
export function syncStallOverflow(on: boolean): void {
  if (on !== stallOverflowOn) console.log(`[db] stall overflow ${on ? 'ON' : 'OFF'}: request statements during a request-pool stall ${on ? `go to up to ${STALL_OVERFLOW_DB_MAX} fresh connections when the database has the room` : 'fail 53300'}`);
  stallOverflowOn = on;
}
const stallOverflowApp = `platinum-cp-overflow-${process.pid}`;
/** Who reads the database's free connections: status.ts, running roomSql on the status page's own client. */
export function setStallOverflowRoomReader(readRow: (roomSql: string) => Promise<unknown>): void {
  roomReader = async () => roomFromRow(await readRow(roomSql(stallOverflowApp)));
}
export function stallOverflowEnabled(): boolean { return stallOverflowOn; }
/** /metrics: the overflow switch as this process applied it, its cap, and the acquire counters. */
export function stallOverflowMetricsLines(): string[] { return acquireMetricsLines(stallOverflowOn, STALL_OVERFLOW_DB_MAX, overflowRoom.refused()); }
function stallOverflowClient(): ReturnType<typeof postgres> | null {
  if (!stallOverflowOn || !overflowRoom.allow()) return null;
  if (!stallOverflowSql) {
    const name = stallOverflowApp;
    stallOverflowSql = withAcquireDeadline(postgres(url, {
      ...baseOpts,
      ...egressOption('overflow'),
      queryObserver: requestQueryObserver('overflow', inRequestScope),
      ...lostBackendOption(name),
      idle_timeout: 5,
      max_lifetime: 60,
      max: STALL_OVERFLOW_DB_MAX,
      connection: { application_name: name } as any,
    }), baseOpts.connect_timeout * 1000, Date.now, { probe: true, stats: overflowAcquireStats });
    console.log(`[db] stall overflow opened (${name}, at most ${STALL_OVERFLOW_DB_MAX})`);
  }
  return stallOverflowSql;
}

export const sql = laneRouted(withReadOnlyRetry(withBackgroundWatch(withPreparedStatements(withAcquireDeadline(armWarm(postgres(url, {
  ...baseOpts,
  ...warmOptsFor('cp', dbPrepare),
  ...egressOption('req'),
  queryObserver: requestQueryObserver('request', inRequestScope),
  ...lostBackendOption(`platinum-cp-${process.pid}`),
  max_lifetime: (() => requestLifetimeS() ?? baseOpts.max_lifetime) as unknown as number, // the driver's types say number; its timer() takes a function too
  max: poolMax,
  connection: {
    application_name: `platinum-cp-${process.pid}`,
  } as any,
})), baseOpts.connect_timeout * 1000, Date.now, { overflow: { enabled: () => stallOverflowOn, client: stallOverflowClient } }), dbPrepare))));
export const db = drizzle(sql, { schema });

// The default background lane (db/lane.ts): with db.background_pool on, what a
// timer, sweeper or leader loop sends from outside any request goes to this
// pool instead of the request pool. Created on the first switch-on, kept after
// (a switch-off only stops routing to it). config.ts loadConfig calls this on
// every refresh, so the flag takes effect within one refresh, no restart.
let backgroundClient: object | null = null;
export function syncBackgroundPool(on: boolean): void {
  if (on && !backgroundClient) {
    backgroundClient = makeClient(url, BACKGROUND_DB_MAX, `platinum-cp-bg-${process.pid}`).sql;
    console.log(`[db] background lane ON: statements from outside any request go to platinum-cp-bg-${process.pid} (${BACKGROUND_DB_MAX})`);
  }
  setBackgroundLane(on ? backgroundClient : null, inRequestScope);
}

// POOL FLOOR. postgres.js opens connections lazily and closes them after
// idle_timeout (30 s), so a quiet control plane meets every burst with cold
// connections — and a cold connection to a remote Postgres costs TCP + TLS +
// SCRAM + the driver's type fetch before its first statement. Measured on the
// us-east CP: two fresh backends opened in the middle of one create. That is
// ~6 round trips each, 84 ms from nl-ams to Frankfurt, ~540 ms from us-east.
// PT_DB_POOL_MIN keeps that many connections warm by touching them in
// PARALLEL every idle_timeout/2 — parallel is what makes N distinct
// connections carry the ping instead of the same one N times. Default 0: prod
// is never idle long enough to matter; a regional CP with one host is.
//
// Started by the API server only (server.ts), as startPoolMonitor is. It used to
// start on import, so every script that imports this module held the API's
// floor too, from node.env, whatever its own work needed. Prod us-east
// 2026-12-29 22:02:19Z: alert-cron and vol-sweep started in the same second,
// each opened PT_DB_POOL_MIN (16 on the NYC control plane; 12 on Ashburn, whose
// alert-cron and vol-sweep journals logged "pool floor 12" every run), and
// the regional database (max_connections 100, ~45 in normal use) refused a
// status sample: "remaining connection slots are reserved for roles ...". A
// script's pool opens what its statements use and closes it after idle_timeout.
const poolMin = Math.min(poolMax, Math.max(0, parseInt(process.env.PT_DB_POOL_MIN ?? '0') || 0));
let poolFloorStarted = false;
export function startPoolFloor(): void {
  if (poolFloorStarted || poolMin <= 0) return;
  poolFloorStarted = true;
  // On the REQUEST pool: from outside a request the lane router would send the pings to the background lane.
  const warm = () => warmRequestPool(sql, poolMin);
  void warm();
  setInterval(warm, (baseOpts.idle_timeout * 1000) / 2).unref();
  console.log(`[db] pool floor ${poolMin} (PT_DB_POOL_MIN) — warmed every ${baseOpts.idle_timeout / 2}s`);
}

// withWriteRetry() USED TO LIVE HERE. It did exactly what readOnlyRetry.ts now
// does, but callers had to remember to wrap — and by 2026-08-11 it guarded ONE
// of the 306 write statements in this codebase. The retry is now unconditional
// at the client, so there is nothing left to opt into and no second, weaker path
// for a future write to pick by accident.

// Dedicated pool for the timer-driven control loops (reconciler, leader lease,
// host reachability probe). Request handlers must NEVER use it.
//
// Why a second pool at all: with a single pool, an unauthenticated request
// flood saturates all 64 connections and the reconciler then QUEUES behind that
// traffic in postgres-js. Heartbeats stop being processed on time, hosts get
// marked lost and the scheduler has nowhere to place work: an availability
// failure driven purely by request volume. A small reserved pool makes that
// starvation structurally impossible, independent of any rate limit.
//
// Small on purpose: these loops are low-QPS and mostly sequential, and the
// reservation only helps if the reserved connections stay unloaded. Same option
// set as the request pool (shared baseOpts so the two cannot drift) with a
// distinct application_name so pg_stat_activity shows the split.
const controlMax = controlMaxRequested;
/**
 * Every control plane holds a connection of this name, for the leader lease. `env`: one that knows an app can have several
 * VMs, and that its project can share variables with it. Before projects it was platinum-cp-ctl-vms-<pid>, and before
 * several VMs platinum-cp-ctl-<pid>, which is how the ones that do not are told (apps/vms.ts olderRuns).
 */
export const CONTROL_POOL = `platinum-cp-ctl-env-${process.pid}`;
// Same read-only retry as the request pool. The control loops are where a
// misrouted write hurts most and shows least: on 2026-08-11 the status sampler
// stopped writing for 186s and the only symptom anyone saw was the
// cp_sampler_stale page, with no indication a write had been refused.
export const sqlControl = withReadOnlyRetry(withPreparedStatements(postgres(url, {
  ...baseOpts,
  ...egressOption('ctl'),
  ...lostBackendOption(CONTROL_POOL),
  max: controlMax,
  connection: {
    application_name: CONTROL_POOL,
  } as any,
}), dbPrepare));
export const dbControl = drizzle(sqlControl, { schema });

/**
 * A client to ANOTHER database with exactly this file's options (retry proxy,
 * prepared statements, lifetimes). Used by db/global.ts for the home region's
 * database when a regional control plane runs against its own. Not counted in
 * the pool budget above — that budget is per SERVER, and this one is a
 * different server.
 */
export function makeClient(dbUrl: string, max: number, applicationName: string, opts: { statementDeadlineMs?: number } = {}): { sql: ReturnType<typeof postgres>; db: ReturnType<typeof drizzle<typeof schema>> } {
  const raw = postgres(dbUrl, {
    ...baseOpts,
    ...egressOption(poolLabel(applicationName)),
    // Every pool, not only the two named above: the chunk catalog's client is one
    // of these, and the catalog's statements are where lost backends mostly sit.
    ...lostBackendOption(applicationName),
    max,
    connection: { application_name: applicationName } as any,
  });
  // A client-side statement deadline (db/lane.ts): the server's statement_timeout
  // is not a startup parameter this client may send.
  const s = withReadOnlyRetry(withPreparedStatements(opts.statementDeadlineMs ? withStatementDeadline(raw, opts.statementDeadlineMs) : raw, dbPrepareFor(dbUrl)), {
    hedge: hedgesFor(max, applicationName),
  });
  return { sql: s, db: drizzle(s, { schema }) };
}

/**
 * Whether a makeClient pool re-sends a read that has not answered in the hedge
 * window (readOnlyRetry.ts) on another of its connections.
 *
 * A hedge is a second send on another connection. With one connection it
 * queues behind the read it was meant to beat, cannot win, and then runs that
 * read a second time: a 15 s aggregate on the admin client costs 30.
 *
 * The background readers do not hedge either: the billing loops' client
 * (billingReadDb.ts), the status page's (status.ts statusDb) and the spend
 * guard's (spendGuardReadDb.ts, one connection today). Nobody waits on
 * their reads, and their slow ones are slow because they read a lot from disk,
 * so a second send only reads it all again beside the first. Prod 2026-11-10,
 * 6 h: 77 hedges, 39 of them the watermark close-out's candidate scan
 * (reconciler.ts DELETED_OPEN_WATERMARKS, 6-9 s in DataFileRead, every 5 min),
 * 13 the status page's volume read and 6 a billing sentinel count; a snapshot of
 * the database showed both copies of the scan reading at once.
 */
const BACKGROUND_READERS = /^platinum-cp-(billing|status|spendguard)-/;
export function hedgesFor(max: number, applicationName: string): boolean {
  return max > 1 && !BACKGROUND_READERS.test(applicationName);
}

// FAA boot gate. A CP that cannot reach Postgres must fail LOUD — crash-loop under
// systemd Restart=always so it's visible in `systemctl status` / external /health —
// never silently bind :3000 and run as a follower with dead singletons (no
// reconciler / GC / host-probe / billing). Call this BEFORE the server binds its
// port. Retries to ride out a transient blip; a deterministic misconfig (pooler
// rejecting a startup param, bad creds, missing DB/role) fails every attempt fast
// and exits with an actionable message. This is the guard that converts the
// "unsupported startup parameter" silent-degradation into an immediate crash.
/**
 * Refuse to oversubscribe the server's connection budget.
 *
 * PROD OUTAGE, 2026-08-04. PT_DB_POOL_MAX was 40 (code default 64) against a
 * PlanetScale PS-10 with `max_connections = 25`. The CP alone held 17 of 22
 * usable slots, and once the server ran out Postgres started answering
 *
 *     FATAL: remaining connection slots are reserved for roles with the
 *            SUPERUSER attribute
 *
 * which is fatal in a way that does NOT look like connection exhaustion:
 * PgBouncer could no longer open its own auth connection ("failed to refresh
 * auth file") and began serving the READ-ONLY REPLICA instead. Every write in
 * the fleet then failed with SQLSTATE 25006 — 35% of them at peak, including
 * user-facing sandbox creates — while `pg_is_in_recovery()` still reported
 * primary and health checks (a bare `select 1`) stayed green. Hours were spent
 * treating it as a provider failover because nothing pointed at pool sizing.
 *
 * The budget is knowable at boot, so check it there and say so loudly. Warn
 * rather than exit: a CP that refuses to start during a capacity squeeze makes
 * an incident worse, and a smaller-than-configured pool still works.
 */
async function assertPoolFitsServer(): Promise<void> {
  try {
    const [row] = await sql`
      SELECT current_setting('max_connections')::int AS max_conn,
             current_setting('superuser_reserved_connections')::int AS reserved` as any[];
    const maxConn = Number(row?.max_conn ?? 0);
    const reserved = Number(row?.reserved ?? 0);
    if (!maxConn) return;
    const usable = maxConn - reserved;
    const ours = poolMax + controlBudget; // includes the request-settlement slot, the sweep client and the status client
    // Leave room for the OTHER consumers that share this database: each host's
    // edge proxy, replication, the provider's exporter/pooler/Patroni, and any
    // second CP during a blue-green swap (both colours are briefly live).
    const budget = Math.floor(usable * 0.6);
    if (ours > budget) {
      console.error(
        `[db] CRITICAL: pool oversubscribed. This CP may open ${ours} connections ` +
        `(PT_DB_POOL_MAX=${poolMax} + control=${controlMax} + request-settlement=1 + sweep=${SWEEP_DB_MAX} + status=${STATUS_DB_MAX} + billing-read=${BILLING_READ_DB_MAX} + admin-read=${ADMIN_READ_DB_MAX} + prewarm-read=${PREWARM_READ_DB_MAX} + catalog=${CATALOG_DB_MAX} + usage-read=${USAGE_READ_DB_MAX} + spend-guard=${SPEND_GUARD_DB_MAX} + retention=${RETENTION_DB_MAX} + vol-loops=${VOL_LOOP_DB_MAX} + live-poll=${LIVE_POLL_DB_MAX}) but the server allows ` +
        `${maxConn} total, ${usable} non-superuser. Exhausting them makes PgBouncer ` +
        `fail its auth refresh and serve the READ-ONLY REPLICA, which surfaces as ` +
        `"cannot execute INSERT in a read-only transaction" on every write — not as ` +
        `a connection error. Set PT_DB_POOL_MAX<=${Math.max(2, budget - controlBudget)}. ` +
        `(prod incident 2026-08-04)`);
    } else {
      console.log(`[db] pool budget ok: ${ours} of ${usable} usable (server max_connections=${maxConn})`);
    }
  } catch { /* never let a diagnostic stop the CP from booting */ }
}

export async function preflightDB(): Promise<void> {
  const ATTEMPTS = 5;
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      await sql`select 1`;
      if (i > 1) console.log(`[db] preflight ok on attempt ${i}`);
      await assertPoolFitsServer();
      return;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      console.error(`[db] preflight attempt ${i}/${ATTEMPTS} failed: ${msg}`);
      if (/unsupported startup parameter/i.test(msg)) {
        const param = (msg.match(/unsupported startup parameter:\s*(\S+)/i)?.[1]) ?? '?';
        console.error(
          `[db] CRITICAL: the pooler rejected startup parameter "${param}". A PgBouncer ` +
          `transaction pooler only tracks a fixed set (application_name, client_encoding, ` +
          `datestyle, timezone, standard_conforming_strings). Remove "${param}" from ` +
          `db/client.ts connection{} and set it server-side (ALTER ROLE … SET ${param}=…). ` +
          `Refusing to start.`);
        process.exit(1);
      }
      const deterministic = /password authentication|role ".*" does not exist|database ".*" does not exist|no pg_hba|SASL|certificate/i.test(msg);
      if (deterministic || i === ATTEMPTS) {
        console.error(
          `[db] CRITICAL: cannot reach Postgres after ${i} attempt(s) — refusing to start. ` +
          `A half-alive CP with no DB is worse than a crash-loop. Check DATABASE_URL / network / credentials.`);
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

// Started by the API server only (server.ts). It used to start on import, so every
// script that imports this module ran it too, and a script's pools are idle: prod
// eu-west 2026-11-28 23:04 UTC, the vol-sweep run (control-plane@vol-sweep) paged
// db.pool.req.saturated and db.pool.ctl.saturated while walking a large org. Its
// SELECT 1 and its lease renewal took 1.0-1.3 s together on both pools, the API
// process's own probes stayed quiet, and nothing in the sweep was queueing for a
// connection. A slow probe in a batch process says nothing about requests.
//
// POOL SATURATION, MEASURED BY WHAT ACTUALLY HURTS: how long it takes to get a
// connection.
//
// The previous version read `client.parameters?.length` and `client.queue?.length`.
// Neither exists in postgres.js 3.4.9 — `parameters` is the SERVER-parameter
// object (application_name, server_version, TimeZone), and the wait queue is a
// closure-local `const queries = Queue()` never attached to the handle. Verified
// against a real pool: with 20 queries outstanding on max:4 it computed
// `active=0 queued=0`. Both branches were unreachable, so it never printed a
// line — while OPS.md told operators to grep for `[pool:` during an incident.
// An instrument that always reads zero is worse than none: on 2026-08-08 the CP
// ran all night on two connections with every request queueing, this timer fired
// ~500 times, and it said nothing.
//
// Acquisition latency needs no library internals and cannot silently become
// wrong: a trivial SELECT that normally returns in single-digit milliseconds
// takes as long as the queue is deep. That IS the user-visible symptom — it is
// the same wait sandboxProxy.lookupRoute was paying when it timed out.
let poolMonitorStarted = false;
export function startPoolMonitor(): void {
  if (poolMonitorStarted || process.env.PT_DB_POOL_MONITOR === '0') return;
  poolMonitorStarted = true;
  const SLOW_MS = 1_000;   // a healthy pool answers SELECT 1 in single digits
  const consecutive: Record<string, number> = { req: 0, ctl: 0 };

  const probe = async (label: string, client: postgres.Sql, max: number) => {
    const t0 = Date.now();
    try {
      await client`SELECT 1`;
    } catch (e) {
      console.warn(`[pool:${label}] probe failed: ${(e as Error)?.message ?? e}`);
      return;
    }
    const waited = Date.now() - t0;
    if (waited < SLOW_MS) { consecutive[label] = 0; return; }
    consecutive[label]++;
    const msg =
      `[pool:${label}] SATURATED: acquiring a connection took ${waited}ms (pool max ${max}), ` +
      `${consecutive[label]} consecutive probe(s). Requests are queueing — this is what a starved ` +
      `pool looks like from the inside, and it surfaces to users as proxy CONNECT_TIMEOUTs, ` +
      `statement timeouts and hosts reading as silent. (prod incident 2026-08-08)`;
    console.error(msg);
    // Two in a row before paging: one slow probe can be a checkpoint or a
    // failover blip, and this must not become the noise it was written to end.
    if (consecutive[label] === 2) {
      void import('../capabilityLoss')
        .then((m) => m.capabilityLost(`db.pool.${label}.saturated`, msg, { waitedMs: waited, max }))
        .catch(() => { /* the console line above is the floor */ });
    }
  };

  setInterval(() => {
    void probe('req', sql, poolMax);
    // The control lane matters most: when IT queues, heartbeat processing is
    // late and the fleet starts reading as silent.
    void probe('ctl', sqlControl, controlMax);
  }, 60_000).unref();
}
