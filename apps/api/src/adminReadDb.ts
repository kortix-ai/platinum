// The admin panel's analytics client: the cached aggregates behind
// capacity.json, capacity-plan.json, top-orgs.json, billing.json and
// profitability.json (analyticsCache.ts) read here, never on the request pool.
//
// postgres.js puts a new statement on a BUSY connection once every connection
// in the pool is in use, so a slow read on the request pool holds up the
// requests queued behind it. The analytics cache keeps the panel itself from
// waiting (it serves the last value and refreshes behind the poll), but the
// refresh still ran on a request connection. Prod 2026-11-04 22:28-22:44, with
// the panel open: capacity.json's 24-hour creation histogram (14,750 rows, each
// fetched from the heap for its org_id; 7,015 pages read from disk, 4.0 s)
// refreshed every ~2.5 min, each time 5-6.5 s in IO/AioIoCompletion; the
// request statements behind it waited for the 5 s hedge ([db.silent] 106 and
// [db.hedge] 125 that hour against 4-22 before), and 51 of the 56
// GET /v1/sandboxes/:id that took more than 5 s took 5.03-5.2 s.
//
// Every read here is a read-only aggregate outside any transaction.
//
// Only reads behind cachedAnalytics belong here. The pool has ADMIN_READ_DB_MAX
// (one) connection per process and every refresh runs on it, so a read that a
// request awaits directly waits behind whichever refresh is running. Prod
// 2026-11-10: topology.json's 15 ms host read sat here after #3198, and one
// request took 18.8 s (28.0 s reproduced behind a 29 s refresh; #3208 moved it
// back to the request pool).
import * as dbClient from './db/client';
import { db } from './db/client';
import { ADMIN_READ_DB_MAX } from './db/poolSize';

let adminReadClient: typeof db | null = null;
export function adminReadDb(): typeof db {
  if (!adminReadClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    adminReadClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, ADMIN_READ_DB_MAX, `platinum-cp-admin-${process.pid}`).db
      : db;
  }
  return adminReadClient;
}
