// The spend guard's own read client: the month-to-date local sums behind spend
// caps (spendLocalCache.ts, spendLimits.orgPeriodSpendFast,
// userSpendLimits.userPeriodSpendFast) read here and nowhere else.
//
// postgres.js puts a new statement on a BUSY connection once every connection
// in its pool is in use. Prod 2026-12-08/09: this read, 4.8 s at the median and
// 12.2 s at worst for the heaviest limited org, ran on the request pool (114
// times past 1 s in 24 h, 44 of them sent twice by the hedge) and, once
// db.background_pool came on, on the lane every timer loop shares, where a
// browser read waited 7.75 s behind it at 14:16. On the billing loops' client
// it would delay the per-minute settlement scan the cap's fresh record comes
// from. So it gets one connection of its own: one guard read at a time
// (spendLocalCache.ts takes them in turn), not hedged (one connection), not
// lane-routed, and nothing else waits behind it.
//
// A client-side deadline backs the server's statement_timeout: a guard read
// stuck on a dead socket would otherwise hold every later guard read in this
// process behind it. Reads outside any transaction of committed rows.
import * as dbClient from './db/client';
import { db } from './db/client';
import { SPEND_GUARD_DB_MAX } from './db/poolSize';

const GUARD_STATEMENT_DEADLINE_MS = 60_000;

let spendGuardClient: typeof db | null = null;
export function spendGuardReadDb(): typeof db {
  if (!spendGuardClient) {
    // A test's partial stub of db/client has no makeClient: share its db.
    const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
    spendGuardClient = typeof make === 'function' && dbClient.url
      ? make(dbClient.url, SPEND_GUARD_DB_MAX, `platinum-cp-spendguard-${process.pid}`, { statementDeadlineMs: GUARD_STATEMENT_DEADLINE_MS }).db
      : db;
  }
  return spendGuardClient;
}
