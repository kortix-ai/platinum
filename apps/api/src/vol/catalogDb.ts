// The chunk catalog's own client: claims and reports (vol/chunks.ts) run here,
// never on the request pool.
//
// A catalog call reads or writes one cold index page per chunk, so a burst of
// uploads fills whatever pool it runs on. Prod 2026-11-06 11:31-11:35: catalog
// calls held the equivalent of 11-12 of the 24 request connections, 14 backends
// were waiting on the disk, and every phase of a Kortix start doubled. postgres.js
// puts a new statement on a busy connection once the pool is full, so user reads
// queued behind catalog reads until the 5 s hedge.
//
// Here at most CATALOG_DB_MAX calls run at once and the rest wait for a
// connection. A call that waits past its time answers without the catalog, which
// costs dedup on that batch and never data (chunks.ts withinBudget). A claim
// waits at most CATALOG_WAIT_MS for one: it is on the commit's path.
//
// PT_DB_CATALOG_MAX=0 shares the request pool again.
import * as dbClient from '../db/client';
import { db } from '../db/client';
import { CATALOG_DB_MAX } from '../db/poolSize';

let catalogClient: typeof db | null = null;
export function catalogDb(): typeof db {
  if (!catalogClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    catalogClient = typeof make === 'function' && dbClient.url && CATALOG_DB_MAX > 0
      ? make(dbClient.url, CATALOG_DB_MAX, `platinum-cp-catalog-${process.pid}`).db
      : db;
  }
  return catalogClient;
}
