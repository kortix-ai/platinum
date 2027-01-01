// An org-scoped usage read touches that org's rows of the window, whatever the
// planner believes about the org's share of billing_events (usageSource.ts
// rawSide).
//
// PROD 2026-10-31: pg_stats put one org at 16% of billing_events (most of it
// uptime rows from before the compaction cutover), so for October the planner
// expected ~156k of its rows where there were 9,747, chose billing_ts_idx and
// walked every org's October: 1.31M rows, past the 30 s statement_timeout, every
// hour, for the spend-local month-to-date read and GET /v1/billing/usage.
//
// The same skew in miniature: the org is a large share of the table's history,
// a few rows of the current month, and the month is mostly other orgs.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { usageMicros, usagePeriod, usageWindow } from './usageSource';
import { getOrgPeriodUsage, getOrgUsage } from './billing';

let pg: ReturnType<typeof postgres> | null = null;
let org = '', other = '';
const prefix = `bor_${process.pid}_${Date.now().toString(36)}_`;
const monthStart = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };

async function plan(q: ReturnType<typeof sql>) {
  const [row] = await db.execute(sql`EXPLAIN (FORMAT JSON) ${q}`) as any[];
  const nodes: any[] = [];
  (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(row['QUERY PLAN'][0].Plan);
  return nodes;
}
// The index each billing_events access uses: an index scan names it on its own
// node, a bitmap heap scan on its Bitmap Index Scan child.
const eventIndexes = (nodes: any[]) => nodes.flatMap((n) =>
  n['Relation Name'] === 'billing_events' && n['Index Name'] ? [n['Index Name']]
  : n['Node Type'] === 'Bitmap Heap Scan' && n['Relation Name'] === 'billing_events'
    ? (n.Plans ?? []).map((c: any) => c['Index Name'])
    : n['Relation Name'] === 'billing_events' ? [n['Node Type']] : []);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  const start = new Date(monthStart());
  // One insert in time order, as prod's rows arrive: every org interleaved in the
  // heap, so the time index is perfectly correlated and the org index is not.
  //   the org's history:        100k rows over the 400 days before this month
  //   everyone else's history:  300k rows over the same 400 days
  //   the org's current month:  200 rows, half of them one member's
  //   everyone else's month:    150k rows
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
           SELECT id, org_id, sandbox_id, user_id, 'sandbox.create', 'sandbox', NULL, 1, 10, ts FROM (
             SELECT ${prefix} || 'h' || g AS id, ${org} AS org_id, 'sbx_' || (g % 500) AS sandbox_id, 'u1' AS user_id,
                    ${start}::timestamptz - (g * interval '1 second' * 345.6) - interval '1 second' AS ts
               FROM generate_series(1, 100000) g
             UNION ALL
             SELECT ${prefix} || 'x' || g, ${other}, 'sbx_x' || (g % 500), NULL,
                    ${start}::timestamptz - (g * interval '1 second' * 115.2) - interval '1 second'
               FROM generate_series(1, 300000) g
             UNION ALL
             SELECT ${prefix} || 'c' || g, ${org}, 'sbx_' || g, CASE WHEN g % 2 = 0 THEN 'u1' ELSE 'u2' END,
                    ${start}::timestamptz + g * interval '3 minutes'
               FROM generate_series(1, 200) g
             UNION ALL
             SELECT ${prefix} || 'o' || g, ${other}, 'sbx_o' || (g % 500), NULL,
                    ${start}::timestamptz + g * interval '4 seconds'
               FROM generate_series(1, 150000) g
           ) rows ORDER BY ts`;
  await pg.unsafe('ANALYZE billing_events');
}, 300_000);

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_events WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  for (const o of [org, other]) if (o) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

describe('an org-scoped usage read is a range of the org index', () => {
  dbTest('the month-to-date read uses bill_org_ts_idx, never the time-only index', async () => {
    const nodes = await plan(sql`
      SELECT event_type, size_class, SUM(quantity), SUM(${usageMicros()}), COUNT(*)
        FROM ${usagePeriod(monthStart(), org)} usage_events
       WHERE org_id = ${org}
       GROUP BY event_type, size_class`);
    expect(eventIndexes(nodes)).toEqual(['bill_org_ts_idx']);
  });

  dbTest('so does the open-ended window read', async () => {
    const nodes = await plan(sql`
      SELECT event_type, size_class, SUM(quantity), COUNT(*)
        FROM ${usageWindow(monthStart(), null, org)} usage_events
       WHERE org_id = ${org}
       GROUP BY event_type, size_class`);
    expect(eventIndexes(nodes)).toEqual(['bill_org_ts_idx']);
  });

  dbTest('the readers return the same totals as the unscoped builders', async () => {
    const period = await getOrgPeriodUsage(org, monthStart());
    expect(period.by_event['sandbox.create/sandbox'].rows).toBe(200);
    expect(period.by_event['sandbox.create/sandbox'].micros).toBeCloseTo(2000, 6);
    const [unscoped] = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM ${usagePeriod(monthStart())} usage_events WHERE org_id = ${org}`) as any[];
    expect(unscoped.n).toBe(200);
    const win = await getOrgUsage(org, monthStart());
    expect(win.by_event['sandbox.create/sandbox'].rows).toBe(200);
    // The window's lower bound still holds: the 120k history rows are before it.
    const older = await getOrgUsage(org, monthStart() - 10 * 86_400_000);
    expect(older.by_event['sandbox.create/sandbox'].rows).toBeGreaterThan(200);
  });

  dbTest('a member\'s month-to-date spend counts only that member', async () => {
    const { getUserSpendMicros } = await import('./billing');
    expect(await getUserSpendMicros(org, 'u2', monthStart())).toBe(1000);
  });
});
