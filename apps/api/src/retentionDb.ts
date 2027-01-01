// The background maintenance client: the reconciler's per-org audit retention
// (auditRetention.ts, reconciler.ts) and the org growth snapshot read (vol/service.ts
// readGrowthSnap) run here, never on the request pool.
//
// postgres.js puts a new statement on a BUSY connection once every connection
// in the pool is in use, so a slow statement on the request pool holds up the
// requests queued behind it (billingReadDb.ts and adminReadDb.ts tell the same
// story for their scans). The retention's hourly over-cap scan reads 1.15 M rows,
// mostly off the heap: 24-29 s. Prod 2026-11-09 02:07:16, on the request pool, the
// hedge re-sent it after 5 s, so two copies ran at once; for the next seconds
// SELECT 1 took 1.8 s, statements behind it waited for their own hedges, and six
// GET /v1/sandboxes/:id answered after 7.9-8.3 s.
//
// One connection, so the scan is never hedged (makeClient), and the per-org trims
// that follow it (bounded DELETEs, auditTrimOrgQuery) run on it too.
import * as dbClient from './db/client';
import { db } from './db/client';
import { RETENTION_DB_MAX } from './db/poolSize';

let retentionClient: typeof db | null = null;
export function retentionDb(): typeof db {
  if (!retentionClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    retentionClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, RETENTION_DB_MAX, `platinum-cp-retention-${process.pid}`).db
      : db;
  }
  return retentionClient;
}
