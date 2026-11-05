// The two statements of the reconciler's per-org audit retention (reconciler.ts).
// They live here so their plan test (auditRetentionIndex.int.test.ts) runs the
// statements the reconciler runs.
//
// Both filter on exactly the predicate of audit_org_live_time_idx
// (migrations/2026-11-03-audit-org-live-time-index.sql): org-scoped rows that
// are not auth.admin_token_used. The planner uses a partial index only when it
// can prove the query implies its predicate, so keep the text in step. The
// action literal stays literal: a bound value proves nothing to a generic plan.
//
// Before that index the action came off the heap for every row: PROD 2026-11-03,
// read-only EXPLAIN ANALYZE, the trim of an org at a 50,000-row cap walked
// 50,444 rows backward through audit_org_time_idx, 15,740 pages from disk,
// 23.8 s, to find 444 rows; the over-cap scan read the 575 MB heap, 4.2 s. The
// retention failed with the 30 s statement timeout at 09:40 and 14:51 UTC.

import { sql } from 'drizzle-orm';
import { auditEvents } from './db/schema';

/** Orgs with more retained rows than `minRows`, or a row older than `minAgeDays`. */
export function auditOverCapOrgsQuery(minRows: number, minAgeDays: number) {
  return sql`
    SELECT org_id FROM ${auditEvents}
     WHERE org_id IS NOT NULL AND action <> 'auth.admin_token_used'
     GROUP BY org_id
    HAVING count(*) > ${minRows}
        OR min(created_at) < NOW() - make_interval(days => ${minAgeDays})
  `;
}

/**
 * Delete up to 20,000 of one org's rows past its newest `maxRows` or older than
 * `maxAgeDays`. Batched so a big backlog drains over later ticks without
 * blowing the 30 s statement_timeout.
 */
export function auditTrimOrgQuery(orgId: string, maxRows: number, maxAgeDays: number) {
  return sql`
    DELETE FROM ${auditEvents}
     WHERE id IN (
       SELECT id FROM (
         SELECT id, created_at,
                row_number() OVER (ORDER BY created_at DESC) AS rn
           FROM ${auditEvents}
          WHERE org_id = ${orgId} AND action <> 'auth.admin_token_used'
       ) t
       WHERE t.rn > ${maxRows}
          OR t.created_at < NOW() - make_interval(days => ${maxAgeDays})
       LIMIT 20000
     )
     RETURNING id
  `;
}
