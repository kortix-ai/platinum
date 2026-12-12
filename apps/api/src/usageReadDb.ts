// GET /v1/billing/usage's own read client: an org's usage reads here, never on
// the request pool.
//
// postgres.js puts a new statement on a BUSY connection once every connection
// in the pool is in use, so a slow read on the request pool holds up the
// requests queued behind it. Prod 2026-11-06 15:23:46: a usage read was 6.8 s
// into IO on a request connection, a sandbox read behind it waited for the 5 s
// hedge, and GET /v1/sandboxes/:id took 5,031 ms. For a big org the same read
// runs to the 30 s statement timeout (14:37, 35 s and a 503).
//
// Reads outside any transaction of committed rows, so a read here sees exactly
// what it saw before.
import * as dbClient from './db/client';
import { db } from './db/client';
import { USAGE_READ_DB_MAX } from './db/poolSize';

let usageReadClient: typeof db | null = null;
export function usageReadDb(): typeof db {
  if (!usageReadClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    usageReadClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, USAGE_READ_DB_MAX, `platinum-cp-usage-${process.pid}`).db
      : db;
  }
  return usageReadClient;
}
