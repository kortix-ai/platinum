// Org usage reads answer from an index (migrations/2026-10-22-billing-events-
// usage-read-indexes.sql), not from one heap page per row of the org's window.
//
// PROD 2026-10-22: GET /v1/billing/usage over 30 days crossed the 30 s
// statement_timeout for a busy org, and GET /v1/inference/usage took 23.5 s
// (503 for another org) to return a few hundred inference rows, because both
// walked bill_org_ts_idx and fetched every row of the org's window.
//
// Real Postgres, the migration file itself, the readers' own SQL (usageWindow).

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { usageMicros, usageWindow } from './usageSource';
import { getOrgUsage } from './billing';
import { inferenceUsage } from './api/inference';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-10-22-billing-events-usage-read-indexes.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
let org = '', other = '';
const prefix = `bui_${process.pid}_${Date.now().toString(36)}_`;

async function explain(q: ReturnType<typeof sql>) {
  const [row] = await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q}`) as any[];
  const plan = row['QUERY PLAN'][0].Plan;
  const nodes: any[] = [];
  (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(plan);
  return { nodes, blocks: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0) };
}
const reads = (nodes: any[]) => nodes.filter((n) => n['Relation Name'] === 'billing_events');

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  // CI applies the hand lane before the suite; a local DB may not have it yet.
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) {
    await pg.unsafe(stmt);
  }
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  // The prod shape: the org's window is mostly uptime storage rows, with a few
  // hundred inference rows, inside a table that is mostly other orgs.
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
           SELECT ${prefix} || 's' || g, ${org}, 'sbx_' || (g % 500), NULL, 'sandbox.uptime', 'storage', 'nvme', 72000, 3,
                  now() - g * interval '1 minute'
             FROM generate_series(1, 20000) g`;
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
           SELECT ${prefix} || 'i' || g, ${org}, NULL, 'u1', 'inference.tokens',
                  CASE WHEN g % 2 = 0 THEN 'input_mtok' ELSE 'output_mtok' END,
                  CASE WHEN g % 3 = 0 THEN 'glm-5.3-flash' ELSE 'deepseek-v4.1-flash' END,
                  1000, CASE WHEN g % 2 = 0 THEN 300000 ELSE 1200000 END, now() - g * interval '2 hours'
             FROM generate_series(1, 300) g`;
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
           SELECT ${prefix} || 'o' || g, ${other}, 'sbx_o' || (g % 500), NULL, 'sandbox.uptime', 'storage', 'nvme', 72000, 3,
                  now() - g * interval '10 seconds'
             FROM generate_series(1, 200000) g`;
  // Index-only scans need the visibility map, which autovacuum keeps on prod.
  await pg.unsafe('VACUUM (ANALYZE) billing_events');
}, 300_000);

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_events WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  for (const o of [org, other]) if (o) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

describe('usage reads answer from an index', () => {
  const since = () => new Date(Date.now() - 30 * 86_400_000);

  dbTest('the inference reader reads only the org\'s inference rows, index-only', async () => {
    const { nodes, blocks } = await explain(sql`
      SELECT COALESCE(storage_tier, 'unknown') AS model, size_class, SUM(quantity), SUM(${usageMicros()}), COUNT(*)
        FROM ${usageWindow(since())} usage_events
       WHERE org_id = ${org} AND event_type = 'inference.tokens'
       GROUP BY 1, 2`);
    const r = reads(nodes);
    expect(r.length).toBe(1);
    expect(r[0]['Index Name']).toBe('billing_events_inference_org_ts_idx');
    expect(r[0]['Node Type']).toBe('Index Only Scan');
    // Not 0: other suites write billing_events in the same database, so a few
    // pages are not all-visible yet. The org has 300 inference rows.
    expect(r[0]['Heap Fetches']).toBeLessThan(30);
    expect(blocks).toBeLessThan(50);
  });

  dbTest('the org roll-up is an index-only scan of the org, no heap fetches', async () => {
    const { nodes } = await explain(sql`
      SELECT event_type, size_class, SUM(quantity), SUM(${usageMicros()}), COUNT(*)::int
        FROM ${usageWindow(since())} usage_events
       WHERE org_id = ${org}
       GROUP BY event_type, size_class`);
    const r = reads(nodes);
    expect(r.length).toBe(1);
    expect(r[0]['Index Name']).toBe('billing_events_org_ts_cover_idx');
    expect(r[0]['Node Type']).toBe('Index Only Scan');
    // Not 0: other suites write billing_events in the same database (CI saw 33),
    // so a few pages are not all-visible yet. The org's window is 20,300 rows;
    // the bitmap heap scan this replaces fetched every one of them.
    expect(r[0]['Heap Fetches']).toBeLessThan(1000);
  });

  dbTest('the readers still return the seeded totals', async () => {
    const usage = await getOrgUsage(org, since().getTime());
    expect(usage.by_event['sandbox.uptime/storage'].rows).toBe(20000);
    expect(usage.by_event['inference.tokens/input_mtok'].rows).toBe(150);
    // 150 rows × 1000 tokens × 300,000 µ$/1M = 45,000 µ$; output at 1,200,000 µ$/1M = 180,000 µ$.
    expect(usage.by_event['inference.tokens/input_mtok'].micros).toBeCloseTo(45_000, 6);
    expect(usage.by_event['inference.tokens/output_mtok'].micros).toBeCloseTo(180_000, 6);
    const inf = await inferenceUsage(org, 720);
    expect(inf.totals.input_tokens).toBe(150_000);
    expect(inf.totals.output_tokens).toBe(150_000);
    expect(inf.totals.cost_usd).toBeCloseTo(0.225, 9);
  });
});
