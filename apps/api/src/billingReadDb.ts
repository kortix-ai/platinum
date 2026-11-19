// The billing loops' own read client: the sampler's per-minute candidate scan
// (billing.ts sampleUptime), the post-cutover sentinel's checks
// (billingCutover.ts startBoundarySentinel) and the watermark close-out's
// candidate scan (reconciler.ts DELETED_OPEN_WATERMARKS) read here, never on the
// request pool or the reconciler's.
//
// postgres.js puts a new statement on a BUSY connection once every connection
// in the pool is in use, so a slow read on the request pool holds up the
// requests queued behind it. Prod 2026-11-04:
//   12:34:08-19  one sampler scan ran 6-10 s (parallel workers) on a request
//                connection; ten request statements waited for the 5 s hedge
//                and five GET /v1/sandboxes/:id took more than 5 s;
//   13:13:49-54  three of the sentinel's checks (billing_usage_segments, every
//                60 s on the leader) ran 3-7 s each in IO/DataFileRead, side
//                by side, on request connections.
// Both are reads outside any transaction: the settle transaction still claims
// each interval by compare-and-swap on `db`, so a read here sees exactly what
// it saw before (committed rows).
//
// Its own module so billingCutover.ts need not import billing.ts.
import * as dbClient from './db/client';
import { db } from './db/client';
import { BILLING_READ_DB_MAX } from './db/poolSize';

let billingReadClient: typeof db | null = null;
export function billingReadDb(): typeof db {
  if (!billingReadClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    billingReadClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, BILLING_READ_DB_MAX, `platinum-cp-billing-${process.pid}`).db
      : db;
  }
  return billingReadClient;
}
