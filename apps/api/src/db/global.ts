// THE GLOBAL DATABASE HANDLE.
//
// db (db/client.ts) is this control plane's own database: in the home region
// that IS the global database; in any other region it is the regional one,
// which carries read-only replicated copies of the global tables
// (db/ownership.ts). Reads of global tables therefore always go through `db`,
// unchanged. WRITES to global tables go through `dbGlobal`: in the home region
// it is the same handle as `db`; elsewhere it is a client to the home region's
// database (PT_DATABASE_URL_GLOBAL), with a small pool because every one of
// those writes is off the sandbox critical path — audit, key last-used,
// webhook deliveries, template metadata, the ledger.
//
// Single-region deployments never set PT_DATABASE_URL_GLOBAL and see no change.
// A NAMESPACE import on purpose. Dozens of route suites mock './db/client'
// with a partial stub ({ db } and little else); a named import of `url` or
// `makeClient` from such a stub fails at module load and takes every suite
// that transitively imports this file down with it. Reading the properties
// off the namespace degrades to `undefined` instead, and the fallback below is
// exactly what those suites want: dbGlobal === db.
import * as client from './client';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from './schema';
import { breakerHealth, withCircuitBreaker, type BreakerHealth, type BreakerState } from './breaker';
const db = client.db;
const sql = client.sql;
const url: string | undefined = (client as { url?: string }).url;
const makeClient = (client as { makeClient?: typeof import('./client').makeClient }).makeClient;

const globalUrl = (process.env.PT_DATABASE_URL_GLOBAL ?? '').trim();
/** True when this control plane's own database is NOT the global one. */
export const GLOBAL_DB_IS_SEPARATE = globalUrl !== '' && globalUrl !== url;

const separate = GLOBAL_DB_IS_SEPARATE && typeof makeClient === 'function'
  ? makeClient(globalUrl, Math.max(1, parseInt(process.env.PT_DB_POOL_GLOBAL_MAX ?? '4') || 4), `platinum-cp-global-${process.pid}`)
  : null;

if (separate) console.log(`[db] global database is separate (PT_DATABASE_URL_GLOBAL, pool ${process.env.PT_DB_POOL_GLOBAL_MAX ?? 4}) — global-table writes go there`);

// A breaker in front of the separate handle. An outage in the home region must
// cost this region ~nothing: without it every call pays connect_timeout and
// queues on the small pool (measured: a create took 50 s with Frankfurt
// firewalled off). Never wraps the single-database case — there, an
// unreachable database is this region's own outage and must surface as one.
// Anything holding work for the home region registers here and is called once,
// on the transition back to reachable. A registry rather than a direct import
// because the holders (the settlement and audit shippers) import this module.
const recoveryHooks = new Set<() => void>();
/** Run `fn` when the global database becomes reachable again. */
export function onGlobalDbRecovered(fn: () => void): void { recoveryHooks.add(fn); }
const guarded = separate
  ? withCircuitBreaker(separate.sql, 'global database', () => {
      for (const fn of recoveryHooks) {
        try { fn(); } catch (e: any) { console.warn(`[db] recovery hook failed: ${e?.message ?? e}`); }
      }
    })
  : null;

// While the breaker is tripped, one call every TRIAL_EVERY_MS so the trial happens
// without waiting for traffic: the breaker reads open until a call succeeds, and a
// process with few global calls kept reading open (and alerting) long after the
// link was back. A read; refused at once while the cooldown runs.
const TRIAL_EVERY_MS = 15_000;
if (guarded) {
  setInterval(() => {
    if (guarded.state().open) void (guarded.client as typeof sql)`select 1`.catch(() => {});
  }, TRIAL_EVERY_MS).unref();
}

/** Drizzle handle for WRITES to global tables. Reads stay on `db`. */
export const dbGlobal = guarded ? drizzle(guarded.client, { schema }) : db;
/** postgres.js handle for raw writes to global tables. */
export const sqlGlobal = guarded ? guarded.client : sql;
/** Breaker state for /metrics; null when there is no separate global database. */
export function globalDbBreaker(): BreakerState | null { return guarded ? guarded.state() : null; }

/**
 * This process's view of the global database, for GET /health (breaker.ts
 * breakerHealth). Prod us-east 2026-12-29: one process refused every global call
 * for 2 h 46 min while its /health read ok.
 */
export function globalDbHealth(now = Date.now()): BreakerHealth {
  return breakerHealth(globalDbBreaker(), now);
}

/** A transaction handle. Both databases share one schema, so one type. */
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * THE GLOBAL HALF OF A TRANSACTION THAT ALSO WRITES REGIONAL ROWS.
 *
 * Call it inside a `db.transaction` callback, with that callback's `tx`, for
 * the writes that belong to GLOBAL tables (db/ownership.ts). Made for a machine
 * credential beside its regional row: a host's or a cache node's api_keys row
 * and its auth_invalidations entry (api/cluster.ts, api/cacheNodes.ts), which
 * on a regional control plane used to fail 42501 and roll the whole delete back
 * — the node stayed, and so did its live key.
 *
 * ONE DATABASE (dbGlobal === db, every lane but a regional control plane):
 * `fn(tx)` — the caller's own transaction, the same statements in the same
 * order, one commit, exactly as if `fn` were written inline.
 *
 * TWO DATABASES: `fn` runs in its own dbGlobal transaction. It is awaited
 * inside the caller's regional callback, so it COMMITS FIRST, and a throw from
 * it rolls the regional half back with nothing written anywhere. The one thing
 * it cannot give is the reverse: if the regional commit fails after it, the
 * global half stays committed. So `fn` may hold only what is harmless on its
 * own and safe to repeat — revoking a credential (a dead key on a row that is
 * still there is one retry from done; the opposite, a live key on a deleted
 * row, is a decommissioned machine walking back in), or minting one whose
 * plaintext the caller has not handed to anyone yet. And the regional half
 * must have found its row BEFORE calling this, so an id this region does not
 * have never reaches a credential that another region's machine is using.
 */
export function inGlobalHalf<T>(tx: DbTx, fn: (g: DbTx) => Promise<T>): Promise<T> {
  return dbGlobal === db ? fn(tx) : (dbGlobal as typeof db).transaction(fn);
}
