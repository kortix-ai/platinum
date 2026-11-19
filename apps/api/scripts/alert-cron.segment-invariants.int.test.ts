// segmentInvariantBreaches (alert-cron) on real Postgres: the duplicate-open-
// segment count is skipped while billing_usage_segments_open_res_uniq makes
// duplicates impossible, still finds them when that index is gone, and the two
// invariants over open or recently closed segments are answered in one read.
//
// PROD 2026-11-03 (read-only EXPLAIN ANALYZE): 2,964 ms and 47,261 buffers a
// run, every 2 minutes; 2.3 s of it re-counted 67,216 open segments the unique
// index already holds to one per (sandbox, bill_state). Rewritten: 608 ms,
// 14,310 buffers.
//
// Every case runs inside a transaction that is rolled back.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../src/test/integration';
import { cleanupOrg, makeOrg } from '../src/test/factories';

const SRC = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');
const PREDICATE = (() => {
  const m = SRC.match(/\['segmentInvariantBreaches', sql`([\s\S]*?)`\]/);
  if (!m) throw new Error('segmentInvariantBreaches predicate not found in alert-cron.ts');
  if (m[1]!.includes('${')) throw new Error('the predicate interpolates: this test runs its text as is');
  return m[1]!;
})();

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
class Rollback extends Error {}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  if (orgId) await cleanupOrg(pg, orgId).catch(() => {});
  await pg.end();
});

/** Run `body` in a transaction that is always rolled back, with a cutover boundary set. */
async function inRolledBackTx<T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let out: T | undefined;
  try {
    await pg!.begin(async (tx) => {
      await tx`INSERT INTO app_config (key, value) VALUES ('billing.compact_read_from', to_jsonb('2026-01-01T00:00:00Z'::text))
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      out = await body(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out as T;
}

/** An open compute segment that breaks no other invariant: 600 s settled and billed. */
async function openSegment(tx: postgres.TransactionSql, id: string, sandboxId: string, version: number) {
  await tx`INSERT INTO billing_usage_segments (id, sandbox_id, org_id, started_at, period_start, bill_state, settled_through, billed_secs, settle_count, segment_version)
           VALUES (${id}, ${sandboxId}, ${orgId}, now() - interval '10 minutes', date_trunc('month', now()), 'compute',
                   now() - interval '10 minutes' + interval '600 seconds', 600, 1, ${version})`;
}

describe('segmentInvariantBreaches', () => {
  dbTest('is 0 for healthy segments, and with the unique index valid never counts duplicate open segments', async () => {
    const r = await inRolledBackTx(async (tx) => {
      await openSegment(tx, `seg_${tag}_a`, `sbx_seginv_${tag}`, 1);
      const [row] = await tx.unsafe(PREDICATE) as any[];
      const [plan] = await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${PREDICATE}`) as any[];
      return { n: row.n, plan: plan['QUERY PLAN'][0].Plan };
    });
    expect(r.n).toBe(0);
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(r.plan);
    const dupScan = nodes.filter((n) => n['Index Name'] === 'billing_usage_segments_open_res_uniq'
      || (n['Relation Name'] === 'billing_usage_segments' && n['Group Key']));
    for (const n of dupScan) expect(n['Actual Loops']).toBe(0);
    // The two FILTERed invariants read billing_usage_segments once, beside
    // the closed-in-the-hour check: at most two scans of it ran.
    const ran = nodes.filter((n) => n['Relation Name'] === 'billing_usage_segments' && (n['Actual Loops'] ?? 0) > 0);
    expect(ran.length).toBeLessThanOrEqual(2);
  });

  dbTest('still counts duplicate open segments when the unique index is missing', async () => {
    const n = await inRolledBackTx(async (tx) => {
      await tx.unsafe('DROP INDEX billing_usage_segments_open_res_uniq');
      await openSegment(tx, `seg_${tag}_d1`, `sbx_segdup_${tag}`, 1);
      await openSegment(tx, `seg_${tag}_d2`, `sbx_segdup_${tag}`, 2);
      const [row] = await tx.unsafe(PREDICATE) as any[];
      return row.n;
    });
    expect(n).toBe(1);
  });

  dbTest('counts each of the two merged invariants, as the two separate counts did', async () => {
    const n = await inRolledBackTx(async (tx) => {
      // Billed past what was settled (invariant 3). billing_usage_segments_billed_span_chk
      // refuses such a row; the alert exists for a database where it is gone.
      await tx.unsafe('ALTER TABLE billing_usage_segments DROP CONSTRAINT billing_usage_segments_billed_span_chk');
      await tx`INSERT INTO billing_usage_segments (id, sandbox_id, org_id, started_at, period_start, bill_state, settled_through, billed_secs, settle_count, segment_version)
               VALUES (${`seg_${tag}_b`}, ${`sbx_segb_${tag}`}, ${orgId}, now() - interval '10 minutes', date_trunc('month', now()), 'compute',
                       now() - interval '10 minutes' + interval '600 seconds', 900, 1, 1)`;
      // Settled time unbilled past the slack, not a cap (invariant 4).
      await tx`INSERT INTO billing_usage_segments (id, sandbox_id, org_id, started_at, period_start, bill_state, settled_through, billed_secs, settle_count, segment_version)
               VALUES (${`seg_${tag}_c`}, ${`sbx_segc_${tag}`}, ${orgId}, now() - interval '10 minutes', date_trunc('month', now()), 'compute',
                       now() - interval '10 minutes' + interval '600 seconds', 100, 1, 1)`;
      const [row] = await tx.unsafe(PREDICATE) as any[];
      return row.n;
    });
    expect(n).toBe(2);
  });
});
