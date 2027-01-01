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
//
// THE OVER-CAP SCAN RUNS ONCE AN HOUR, NOT ON EVERY PASS. It is index-only
// in plan only: new rows and the trims below clear the visibility map between
// vacuums, so most of what it reads still comes off the heap. PROD 2026-11-06,
// read-only EXPLAIN ANALYZE, 1.15 M rows: 166,623 heap fetches, 29,231 pages from
// disk (228 MB), 29.1 s against the 30 s statement timeout. In 82 min it was 4 of
// the 7 reads the hedge re-sent, which runs the whole scan twice. All that to name
// the handful of 131 orgs past a cap. An hour's lag on a row cap or an age limit
// costs nothing; a backlog does not wait for it, because an org whose trim deleted
// anything stays on the list.

import { sql, type SQL } from 'drizzle-orm';
import { auditEvents } from './db/schema';

export const AUDIT_SCAN_EVERY_MS = 60 * 60_000;

// THE TRIM KEEPS UP WITH A SUSTAINED WRITER. Every S3 PutObject is an audit row
// (api/volumeS3.ts), so an org at its 500/s S3 write budget adds 500 rows/s. One
// 20,000-row trim per org per ~5-min reconcile tick drained 67 rows/s at best
// (and the tick is every 30th cycle, so slower when a cycle runs long). Now the
// pass runs on its own clock, every AUDIT_RETENTION_EVERY_MS, and re-trims an org
// whose batch came back full until AUDIT_TRIM_PASS_MS is spent; an org whose
// trim deleted anything is trimmed again next pass, so it stays within one
// pass's inflow of its cap instead of growing for an hour until the next scan.

/** How often the region leader runs a pass (reconciler.ts). An idle pass sends no statement. */
export const AUDIT_RETENTION_EVERY_MS = 60_000;

/** Time one pass spends re-trimming orgs whose batch came back full. Each statement is still one bounded DELETE. */
export const AUDIT_TRIM_PASS_MS = 20_000;

/** Rows one trim deletes at most. Literal in the statement, see auditTrimOrgQuery. */
export const AUDIT_TRIM_BATCH = 20_000;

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
 * `maxAgeDays`. Batched so each statement stays far inside the 30 s
 * statement_timeout; a pass repeats it for a big backlog (auditRetentionPass).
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
       LIMIT ${sql.raw(String(AUDIT_TRIM_BATCH))}
     )
     RETURNING id
  `;
}

export type AuditRetentionState = {
  /** When the last over-cap scan finished. 0 = scan on the next pass. */
  lastScanAt: number;
  /** Orgs still to trim without waiting for a scan. */
  backlog: string[];
};

const processState: AuditRetentionState = { lastScanAt: 0, backlog: [] };

/**
 * One retention pass: scan if a scan is due, then trim what the scan found, or
 * the orgs an earlier pass still trimmed rows from. Each org gets one trim, and
 * more while its batch comes back full and the pass's AUDIT_TRIM_PASS_MS lasts.
 * With nothing to trim it sends no statement at all. A failed pass scans again
 * on the next tick rather than an hour later.
 */
export async function auditRetentionPass(
  ex: { execute(query: SQL): PromiseLike<unknown> },
  minRows: number,
  minAgeDays: number,
  limitsOf: (orgId: string) => { auditMaxRows: number; auditMaxAgeDays: number },
  { now = Date.now(), state = processState, clock = Date.now }: { now?: number; state?: AuditRetentionState; clock?: () => number } = {},
): Promise<{ scanned: boolean; orgs: number; reaped: number }> {
  const scanned = now - state.lastScanAt >= AUDIT_SCAN_EVERY_MS;
  if (scanned) {
    const heavy = await ex.execute(auditOverCapOrgsQuery(minRows, minAgeDays)) as Array<{ org_id: string }>;
    state.backlog = heavy.map((row) => row.org_id);
    state.lastScanAt = now;
  }
  const orgs = state.backlog;
  state.backlog = [];
  let reaped = 0;
  const deadline = clock() + AUDIT_TRIM_PASS_MS;
  try {
    for (const orgId of orgs) {
      const lim = limitsOf(orgId);
      let n: number;
      do {
        n = (await ex.execute(auditTrimOrgQuery(orgId, lim.auditMaxRows, lim.auditMaxAgeDays)) as unknown[]).length;
        reaped += n;
      } while (n >= AUDIT_TRIM_BATCH && clock() < deadline);
      // Still over (or still being written past) its cap: trim it next pass, not after the next scan.
      if (n > 0) state.backlog.push(orgId);
    }
  } catch (e) {
    state.lastScanAt = 0;
    throw e;
  }
  return { scanned, orgs: orgs.length, reaped };
}
