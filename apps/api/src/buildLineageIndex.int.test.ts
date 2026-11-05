// The lineage health read finds its window's builds through
// host_commands_build_created_idx, under the generic plan a prepared statement
// ends up with, never by walking every command of the window.
//
// PROD 2026-11-03: the read walked host_cmd_created_idx over the six hours,
// 33,381 rows removed by its op filter for 27 builds, 13,932 pages from disk,
// 8.7 s (read-only EXPLAIN ANALYZE). One placement at 13:54 UTC hit the 30 s
// statement timeout and placed without the lineage's health.
//
// Real Postgres, the real exported statement, the migration file itself.

import { expect, beforeAll, afterAll, describe, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { BUILD_GATED_OPS, BUILD_GATED_OPS_LITERAL_SQL } from './buildOps';
import { lineageAvoidHosts, lineageOutcomesQuery } from './buildScheduler';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-11-03-host-commands-build-created-index.sql'), 'utf8');
const LITERAL = `(${BUILD_GATED_OPS.map((o) => `'${o}'`).join(', ')})`;
const dialect = new PgDialect();

// The planner uses a partial index only when it can prove the query implies the
// index predicate. Adding an op to BUILD_GATED_OPS needs a new index whose
// predicate lists it, or the read silently goes back to the window walk.
test('the index holds exactly the BUILD_GATED_OPS, and the read names them as literals', () => {
  expect(MIGRATION).toContain("to_regclass('host_commands_build_created_idx')");
  expect(MIGRATION).toContain(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_build_created_idx\n    ON host_commands (created_at)\n WHERE op IN ${LITERAL};`);
  const lit = dialect.sqlToQuery(BUILD_GATED_OPS_LITERAL_SQL);
  expect(lit).toEqual({ sql: LITERAL, params: [] });
  expect(dialect.sqlToQuery(lineageOutcomesQuery('org_x', 'acme')).sql).toContain(`AND hc.op IN ${LITERAL}`);
});

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const hostIds: string[] = [];
const tplIds: string[] = [];
const REGION = `lin-idx-${process.pid}`;
const LINEAGE = `linidx-${process.pid}`;
const prefix = `cmd_linidx_${process.pid}_${Date.now().toString(36)}_`;

beforeAll(async () => {
  if (!DB_READY) return;
  // One connection: the plan_cache_mode SET and the PREPARE must share it.
  pg = intPg(1);
  // CI applies the hand lane before the suite. A local DB may not have it yet:
  // apply the real file, one statement at a time (CONCURRENTLY refuses a
  // multi-statement string, which runs as one implicit transaction).
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg.unsafe(r.format);
  }
  orgId = await makeOrg(pg);
  for (let i = 0; i < 2; i++) hostIds.push(await makeHost(pg, { state: 'draining', region: REGION }));
  const [bad, good] = hostIds as [string, string];
  // Three revisions of one lineage fail on `bad`, one builds on `good`.
  for (let i = 0; i < 4; i++) {
    const tpl = await makeTemplate(pg, { state: 'ready', region: REGION });
    tplIds.push(tpl);
    await pg`UPDATE templates SET org_id = ${orgId}, name = ${`${LINEAGE}-${(0xa0000000 + i).toString(16)}`} WHERE id = ${tpl}`;
    await pg`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, finished_at)
             VALUES (${prefix + 'b' + i}, ${i < 3 ? bad : good}, 'template.build_from_context', ${pg.json({ templateId: tpl })},
                     ${i < 3 ? 'failed' : 'done'}, now() - interval '1 hour', now())`;
  }
  // The prod shape around them: thousands of other commands in the window,
  // each with a payload the old read fetched only to drop it.
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, finished_at)
           SELECT ${prefix} || g, ${bad}, 'sandbox.start', jsonb_build_object('blob', repeat('y', 1500)), 'done',
                  now() - (g % 300) * interval '1 minute', now()
             FROM generate_series(1, 4000) g`;
  await pg.unsafe('ANALYZE host_commands');
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM host_commands WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  await pg`DELETE FROM host_events WHERE host_id = ANY(${hostIds})`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ANY(${tplIds})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`.catch(() => {});
  if (orgId) await cleanupOrg(pg, orgId).catch(() => {});
  await pg.end();
});

describe('the lineage health read', () => {
  dbTest('still finds the host a lineage keeps failing on', async () => {
    expect(await lineageAvoidHosts(orgId, `${LINEAGE}-c0000009`)).toEqual([hostIds[0]!]);
  });

  dbTest('reads host_commands through host_commands_build_created_idx under a generic plan', async () => {
    const q = dialect.sqlToQuery(lineageOutcomesQuery(orgId, LINEAGE));
    const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
    // Prod runs prepared statements (db/prepare.ts); after five executions the
    // server may keep a generic plan, in which bound values prove nothing about
    // a partial index's predicate. Force that plan.
    await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
    await pg!.unsafe(`PREPARE lin_idx_plan AS ${q.sql}`);
    try {
      const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE lin_idx_plan(${args})`) as any[];
      const plan = row['QUERY PLAN'][0].Plan;
      const nodes: any[] = [];
      (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(plan);
      const reads = nodes.filter((n) => n['Relation Name'] === 'host_commands');
      expect(reads.length).toBe(1);
      expect(reads[0]['Index Name']).toBe('host_commands_build_created_idx');
      // The four builds, not the 4,000 commands around them.
      expect((plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0)).toBeLessThan(100);
    } finally {
      await pg!.unsafe('DEALLOCATE lin_idx_plan');
      await pg!.unsafe('RESET plan_cache_mode');
    }
  });
});
