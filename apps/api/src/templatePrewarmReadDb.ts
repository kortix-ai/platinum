// The template prewarm pass's own read client: its selector (templatePrewarm.ts
// prewarmTemplates) reads here, never on the request pool.
//
// postgres.js puts a new statement on a BUSY connection once every connection
// in the pool is in use, so a slow read on the request pool holds up the
// requests queued behind it. Prod 2026-11-06 02:30-09:00: the selector was
// logged 147 times over 1 s on the request pool (at most one line a minute),
// p50 1.3 s, max 8.1 s. At 08:53:54 one run reached 5.7 s in IO/DataFileRead on
// a request connection; six request statements behind it waited for the 5 s
// hedge, and two GET /v1/sandboxes/:id took 5.03-5.08 s.
//
// A read outside any transaction: each enqueue re-checks the host under the
// template's advisory lock in its own transaction on `db`, so a read here sees
// exactly what it saw before (committed rows).
import * as dbClient from './db/client';
import { db } from './db/client';
import { PREWARM_READ_DB_MAX } from './db/poolSize';

let prewarmReadClient: typeof db | null = null;
export function prewarmReadDb(): typeof db {
  if (!prewarmReadClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    prewarmReadClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, PREWARM_READ_DB_MAX, `platinum-cp-prewarm-${process.pid}`).db
      : db;
  }
  return prewarmReadClient;
}
