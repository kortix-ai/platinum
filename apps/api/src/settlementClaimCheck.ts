// Its own module, importing only drizzle: spendLimits.ts and userSpendLimits.ts
// both use it, and the billing route suites mock spendLimits with a partial
// object, which would not carry a new export (spendLocalCache.ts, same rule).
import { sql } from 'drizzle-orm';

/**
 * "Its claim does not exist yet", for an outbox row aliased `o`, written so the
 * planner never treats it as a join.
 *
 * As a plain NOT EXISTS, Postgres turns it into an anti-join of the outbox and
 * the claims, and estimating that join reads the actual extreme keys of both
 * primary key indexes. The settlement prune deletes old keys from both tables
 * all day, so that read walks the dead index entries at the ends. PROD
 * 2026-11-05, read-only EXPLAIN of pendingOrgAccruals for the one org with a
 * spend cap: planning 1,288 ms with 2,915 buffers read from disk, execution
 * 0.25 ms (2 unshipped rows); on the same backend right after, still 45 ms and
 * 2,940 buffers. Every new connection plans it afresh: the spend sweep, which
 * runs every minute on the control pool and on the billing leader, was logged
 * at 1.1-1.3 s per org, and GET/PUT of the limits waits for the same plan.
 *
 * OFFSET 0 keeps the subquery a SubPlan: the same index probe per unshipped row
 * that the nested-loop anti-join runs, with no join to estimate. Same query,
 * planning 0.14 ms and no buffers.
 */
export const CLAIM_CHECK_UNJOINED = sql`NOT EXISTS (SELECT 1 FROM billing_settlement_claims c WHERE c.key = o.key OFFSET 0)`;
