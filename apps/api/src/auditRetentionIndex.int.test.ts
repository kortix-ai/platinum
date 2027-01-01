// The per-org audit retention reads audit_events only through
// audit_org_live_time_idx, index-only, never row by row off the heap.
//
// PROD 2026-11-03 (read-only EXPLAIN ANALYZE): the trim of an org at its
// 50,000-row cap walked 50,444 rows backward through audit_org_time_idx and
// fetched each from the heap for its action, 15,740 pages from disk, 23.8 s, to
// find 444 rows to delete; the over-cap scan read the 575 MB heap, 4.2 s. The
// retention failed with the 30 s statement timeout at 09:40 and 14:51 UTC.
//
// Real Postgres, the reconciler's own statements (auditRetention.ts), the
// migration file itself.

import { expect, beforeAll, afterAll, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { AUDIT_TRIM_BATCH, auditOverCapOrgsQuery, auditRetentionPass, auditTrimOrgQuery } from './auditRetention';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-11-03-audit-org-live-time-index.sql'), 'utf8');
const RETAINED = `action <> 'auth.admin_token_used'`;
const dialect = new PgDialect();

// The planner uses a partial index only when it can prove the query implies the
// index predicate, so both statements state it verbatim, the action as a literal.
test('both retention statements filter on exactly the index predicate', () => {
  expect(MIGRATION).toContain("to_regclass('audit_org_live_time_idx')");
  expect(MIGRATION).toContain(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_org_live_time_idx\n    ON audit_events (org_id, created_at) INCLUDE (id)\n WHERE org_id IS NOT NULL AND ${RETAINED};`);
  expect(dialect.sqlToQuery(auditOverCapOrgsQuery(10_000, 90)).sql).toContain(`WHERE org_id IS NOT NULL AND ${RETAINED}`);
  expect(dialect.sqlToQuery(auditTrimOrgQuery('org_x', 10_000, 90)).sql).toContain(`WHERE org_id = $1 AND ${RETAINED}`);
});

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const prefix = `ae_retidx_${process.pid}_${Date.now().toString(36)}_`;
const ORG_ROWS = 2600, CAP = 2500, TOKEN_ROWS = 30, PLATFORM_ROWS = 6000;

type Node = Record<string, any>;
function nodesOf(plan: Node): Node[] {
  const out: Node[] = [];
  (function walk(n: Node) { out.push(n); (n.Plans ?? []).forEach(walk); })(plan);
  return out;
}

/** Plan of a statement as a generic plan of a prepared statement (prod runs prepared statements). */
async function genericPlan(q: { sql: string; params: unknown[] }, analyze: boolean): Promise<Node> {
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE audit_ret_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, ' : ''}FORMAT JSON) EXECUTE audit_ret_plan(${args})`) as any[];
    return row['QUERY PLAN'][0].Plan;
  } finally {
    await pg!.unsafe('DEALLOCATE audit_ret_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  // One connection: the plan_cache_mode SET and the PREPARE must share it.
  pg = intPg(1);
  // CI applies the hand lane before the suite. A local DB may not have it yet:
  // apply the real file, one statement at a time.
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg.unsafe(r.format);
  }
  orgId = await makeOrg(pg);
  // The prod shape: the org's rows interleaved in the heap with platform rows
  // (org_id NULL, 69% of prod's table) and its admin-token rows.
  await pg`INSERT INTO audit_events (id, org_id, action, metadata, created_at)
           SELECT ${prefix} || g,
                  CASE WHEN kind = 'platform' THEN NULL ELSE ${orgId} END,
                  CASE WHEN kind = 'token' THEN 'auth.admin_token_used' ELSE 'sandbox.expose' END,
                  jsonb_build_object('pad', repeat('x', 250)),
                  now() - g * interval '10 seconds'
             FROM (SELECT g, CASE WHEN g <= ${ORG_ROWS} THEN 'org'
                                  WHEN g <= ${ORG_ROWS + TOKEN_ROWS} THEN 'token'
                                  ELSE 'platform' END AS kind
                     FROM generate_series(1, ${ORG_ROWS + TOKEN_ROWS + PLATFORM_ROWS}) g
                    ORDER BY random()) s`;
  await pg.unsafe('VACUUM ANALYZE audit_events');
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM audit_events WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  if (orgId) await cleanupOrg(pg, orgId).catch(() => {});
  await pg.end();
});

describe('the audit retention', () => {
  dbTest('finds the over-cap org through the index alone', async () => {
    const plan = await genericPlan(dialect.sqlToQuery(auditOverCapOrgsQuery(CAP, 90)), true);
    const reads = nodesOf(plan).filter((n) => n['Relation Name'] === 'audit_events');
    expect(reads.length).toBeGreaterThan(0);
    for (const n of reads) {
      expect(n['Node Type']).toBe('Index Only Scan');
      expect(n['Index Name']).toBe('audit_org_live_time_idx');
    }
    const orgs = await pg!.unsafe(dialect.sqlToQuery(auditOverCapOrgsQuery(CAP, 90)).sql, [CAP, 90]) as any[];
    expect(orgs.map((r) => r.org_id)).toContain(orgId);
  });

  dbTest('ranks the org rows to trim through the index alone', async () => {
    const plan = await genericPlan(dialect.sqlToQuery(auditTrimOrgQuery(orgId, CAP, 90)), false);
    const nodes = nodesOf(plan);
    // The ranking: the one read keyed on the org. (How the DELETE then finds
    // its targets by id depends on the row estimate; prod's generic plan joins
    // through audit_events_pkey.)
    const rank = nodes.filter((n) => /org_id = \$1/.test(String(n['Index Cond'] ?? '')));
    expect(rank.length).toBe(1);
    expect(rank[0]!['Node Type']).toBe('Index Only Scan');
    expect(rank[0]!['Index Name']).toBe('audit_org_live_time_idx');
    expect(nodes.some((n) => n['Index Name'] === 'audit_org_time_idx')).toBe(false);
  });

  dbTest('trims the org to its cap and leaves its admin-token rows and the platform rows', async () => {
    const q = dialect.sqlToQuery(auditTrimOrgQuery(orgId, CAP, 90));
    const deleted = await pg!.unsafe(q.sql, q.params as any[]) as any[];
    expect(deleted.length).toBe(ORG_ROWS - CAP);
    const [left] = await pg!`
      SELECT count(*) FILTER (WHERE org_id = ${orgId} AND action <> 'auth.admin_token_used')::int AS kept,
             count(*) FILTER (WHERE org_id = ${orgId} AND action = 'auth.admin_token_used')::int AS tokens,
             count(*) FILTER (WHERE org_id IS NULL)::int AS platform
        FROM audit_events WHERE id LIKE ${prefix + '%'}` as any[];
    expect(left).toEqual({ kept: CAP, tokens: TOKEN_ROWS, platform: expect.any(Number) });
    expect(left.platform).toBeGreaterThan(0);
  });

  dbTest('a pass trims through the real statements; the tick after it sends none', async () => {
    const executed: string[] = [];
    const ex = {
      execute: async (query: any) => {
        const q = dialect.sqlToQuery(query);
        executed.push(q.sql);
        return await pg!.unsafe(q.sql, q.params as any[]) as unknown;
      },
    };
    // Only this org is over a cap it can reach: other tests' rows stay put.
    const limitsOf = (id: string) => (id === orgId
      ? { auditMaxRows: CAP - 100, auditMaxAgeDays: 90 }
      : { auditMaxRows: 1_000_000_000, auditMaxAgeDays: 100_000 });
    const state: { lastScanAt: number; backlog: string[] } = { lastScanAt: 0, backlog: [] };
    const now = Date.now();

    const first = await auditRetentionPass(ex, CAP - 100, 90, limitsOf, { now, state });
    expect(first.scanned).toBe(true);
    expect(first.reaped).toBe(100);
    expect(state.backlog).toEqual([orgId]);

    // Rows were trimmed, so the org is looked at once more; nothing new, so it drops off.
    executed.length = 0;
    const second = await auditRetentionPass(ex, CAP - 100, 90, limitsOf, { now: now + 60_000, state });
    expect(second).toEqual({ scanned: false, orgs: 1, reaped: 0 });
    expect(state.backlog).toEqual([]);

    executed.length = 0;
    const third = await auditRetentionPass(ex, CAP - 100, 90, limitsOf, { now: now + 120_000, state });
    expect(third).toEqual({ scanned: false, orgs: 0, reaped: 0 });
    expect(executed).toEqual([]);
  });

  // An org at its 500/s S3 write budget adds 30,000 rows a minute; one 20,000-row
  // batch per pass could never catch up. One pass drains it to its cap.
  dbTest('one pass drains an org backlog of several batches, and leaves its platform rows', async () => {
    const big = await makeOrg(pg!);
    const BIG_ROWS = 2 * AUDIT_TRIM_BATCH + 5_000, BIG_CAP = 1_000;
    try {
      await pg!`INSERT INTO audit_events (id, org_id, action, metadata, created_at)
               SELECT ${prefix} || 'big_' || g, ${big}, 'volume.file.write', '{}'::jsonb, now() - g * interval '1 millisecond'
                 FROM generate_series(1, ${BIG_ROWS}) g`;
      const ex = { execute: async (query: any) => { const q = dialect.sqlToQuery(query); return await pg!.unsafe(q.sql, q.params as any[]) as unknown; } };
      const state = { lastScanAt: Date.now(), backlog: [big] };
      const r = await auditRetentionPass(ex, BIG_CAP, 90, () => ({ auditMaxRows: BIG_CAP, auditMaxAgeDays: 90 }), { state });
      expect(r.reaped).toBe(BIG_ROWS - BIG_CAP);
      const [left] = await pg!`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${big}` as any[];
      expect(left.n).toBe(BIG_CAP);
      const [platform] = await pg!`SELECT count(*)::int AS n FROM audit_events WHERE id LIKE ${prefix + '%'} AND org_id IS NULL` as any[];
      expect(platform.n).toBe(PLATFORM_ROWS);
    } finally {
      await pg!`DELETE FROM audit_events WHERE org_id = ${big}`;
      await cleanupOrg(pg!, big).catch(() => {});
    }
  }, 120_000);
});
