// The browsers' held-billing sweep (browsers/service.ts startHeldBilling, heldBillingSql, every minute on
// the region leader) reads the held, open watermarks along sandbox_billing_watermark_held_open_idx
// (migrations/2026-12-10-billing-watermark-held-open-index.sql), not every open watermark.
//
// PROD EU 2026-12-10 ~14:47 UTC: the planner walked sandbox_billing_watermark_open_idx and fetched all
// 78,205 open watermarks (of 535k, a 248 MB heap) to read `held`, to find none: 12-19 s in IO/DataFileRead
// every minute, plus the background lane's hedged copy.
//
// Real Postgres, the real exported statement, the migration file itself. Shaped as prod: most watermarks
// finalized, many open, a handful held.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { heldBillingSql } from './browsers/service';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-12-10-billing-watermark-held-open-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const FINALIZED = 40_000, OPEN = 12_000, HELD = 30, BROWSERS = 2_000;
const sbx = (kind: string) => `sbx_hbi_${tag}_${kind}_`;
let org = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  org = await makeOrg(pg);
  const wm = (n: number, kind: string, finalized: boolean, held: boolean) => pg!`
    INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, finalized_at, held)
    SELECT ${sbx(kind)} || lpad(g::text, 6, '0'), now() - interval '1 hour', ${finalized ? pg!`now()` : null}, ${held ? true : null}
      FROM generate_series(1, ${n}::int) g`;
  await wm(FINALIZED, 'f', true, false);
  await wm(OPEN, 'o', false, false);
  await wm(HELD, 'h', false, true);
  // a held one already finalized (forfeitUnbilled leaves the flag; the close-out finalizes): never a candidate
  await wm(5, 'hf', true, true);
  // browsers: on open and finalized sandboxes, ready; on the held ones, the first 3 handed out (ready), the rest still starting
  const br = (n: number, kind: string, ready: boolean, from = 1) => pg!`
    INSERT INTO browsers (id, org_id, sandbox_id, ready_at)
    SELECT ${`brw_hbi_${tag}_${kind}_`} || lpad(g::text, 6, '0'), ${org}, ${sbx(kind)} || lpad(g::text, 6, '0'), ${ready ? pg!`now()` : null}
      FROM generate_series(${from}::int, ${from + n - 1}::int) g`;
  await br(BROWSERS / 2, 'o', true);
  await br(BROWSERS / 2, 'f', true);
  await br(3, 'h', true);
  await br(HELD - 3, 'h', false, 4);
  await br(5, 'hf', true);
  await pg.unsafe('VACUUM (ANALYZE) sandbox_billing_watermark');
  await pg.unsafe('VACUUM (ANALYZE) browsers');
}, 120_000);

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM browsers WHERE id LIKE ${`brw_hbi_${tag}_%`}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id LIKE ${`sbx_hbi_${tag}_%`}`.catch(() => {});
  if (org) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
}, 120_000);

const applyMigration = async () => {
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg!.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg!.unsafe(r.format);
  }
  await pg!.unsafe('ANALYZE sandbox_billing_watermark');
};

/** EXPLAIN ANALYZE the sweep's read: every node, and the buffers it touched. */
async function plan() {
  const q = new PgDialect().sqlToQuery(heldBillingSql());
  expect(q.params).toEqual([]);
  const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.sql}`) as any[];
  const top = row['QUERY PLAN'][0].Plan;
  const nodes: any[] = [];
  (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
  const buffers = nodes.reduce((a, n) => Math.max(a, (n['Shared Hit Blocks'] ?? 0) + (n['Shared Read Blocks'] ?? 0)), 0);
  return { nodes, buffers };
}

describe("the browsers' held-billing sweep", () => {
  dbTest('finds the handed-out browsers whose watermark is still held and open, and nothing else', async () => {
    await applyMigration();
    const q = new PgDialect().sqlToQuery(heldBillingSql());
    const got = (await pg!.unsafe(q.sql) as any[]).filter((r) => String(r.id).startsWith(`brw_hbi_${tag}_`));
    expect(got.map((r) => r.sandbox_id).sort()).toEqual([1, 2, 3].map((g) => `${sbx('h')}${String(g).padStart(6, '0')}`));
  }, 60_000);

  dbTest('reads along sandbox_billing_watermark_held_open_idx, not every open watermark', async () => {
    await pg!.unsafe('DROP INDEX IF EXISTS sandbox_billing_watermark_held_open_idx');
    await pg!.unsafe('ANALYZE sandbox_billing_watermark');
    const before = await plan();
    await applyMigration();
    const after = await plan();
    const scan = after.nodes.find((n) => n['Relation Name'] === 'sandbox_billing_watermark');
    expect(scan?.['Index Name']).toBe('sandbox_billing_watermark_held_open_idx');
    expect(scan?.['Rows Removed by Filter'] ?? 0).toBe(0);
    // The watermark side reads the held rows only, not every open one; the join then probes browsers by sandbox.
    const wmBuffers = (p: { nodes: any[] }) => p.nodes.filter((n) => n['Relation Name'] === 'sandbox_billing_watermark')
      .reduce((a, n) => a + (n['Shared Hit Blocks'] ?? 0) + (n['Shared Read Blocks'] ?? 0), 0);
    console.log(`[hbi] held-billing sweep: watermark side ${wmBuffers(after)} buffers vs ${wmBuffers(before)} before; whole read ${after.buffers} vs ${before.buffers}`);
    expect(wmBuffers(after) * 20).toBeLessThan(wmBuffers(before));
    expect(after.buffers * 4).toBeLessThan(before.buffers);
  }, 60_000);
});
