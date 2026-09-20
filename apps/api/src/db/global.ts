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
import { withCircuitBreaker, type BreakerState } from './breaker';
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

/** Drizzle handle for WRITES to global tables. Reads stay on `db`. */
export const dbGlobal = guarded ? drizzle(guarded.client, { schema }) : db;
/** postgres.js handle for raw writes to global tables. */
export const sqlGlobal = guarded ? guarded.client : sql;
/** Breaker state for /metrics; null when there is no separate global database. */
export function globalDbBreaker(): BreakerState | null { return guarded ? guarded.state() : null; }
