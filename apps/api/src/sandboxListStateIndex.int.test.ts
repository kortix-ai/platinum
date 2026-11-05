// GET /v1/sandboxes?state=<a state most of the org's boxes are in> pages through
// sandboxes_org_state_created_idx in list order, not a bitmap of every such row
// sorted to cut one page.
//
// PROD 2026-11-05 (read-only EXPLAIN ANALYZE, org …ETZ3FV, 51,736 of its 52,569
// live sandboxes archived): state=archived LIMIT 200 OFFSET 10000 was a Bitmap
// Heap Scan of 28,094 blocks (27,404 from disk) and a top-N sort of 10,200 rows,
// 1,806 ms; that org's lists came in bursts at 4-30 s, two 503s at the 30 s
// statement timeout.
//
// Real Postgres, the route's own page statement (sandboxPage) built with the
// route's WHERE fragments, as a generic plan of a prepared statement, the
// migration file itself.
import { expect, beforeAll, afterAll, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, sql as sqlExpr } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { sandboxPage } from './api/sandboxes';
import { BUILDER_ORG_ID } from './seedBaker';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-11-05-sandboxes-org-state-created-index.sql'), 'utf8');

test('the migration builds the index the page walks, concurrently, after dropping an invalid copy', () => {
  expect(MIGRATION).toContain("to_regclass('sandboxes_org_state_created_idx')");
  expect(MIGRATION).toContain(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_org_state_created_idx\n    ON sandboxes (org_id, state, created_at DESC, id DESC)\n WHERE deleted_at IS NULL;');
});

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', other = '', tplId = '';
const ARCHIVED = 20_000, RUNNING = 300, OTHER = 8_000;

type Node = Record<string, any>;
const nodesOf = (plan: Node): Node[] => { const out: Node[] = []; (function walk(n: Node) { out.push(n); (n.Plans ?? []).forEach(walk); })(plan); return out; };

/** The route's WHERE for an org's list with ?state=<state> (api/sandboxes.ts GET /). */
const listWhere = (org: string, state: string) => and(
  eq(sandboxes.orgId, org), sqlExpr`deleted_at IS NULL`, sqlExpr`true`, sqlExpr`true`,
  eq(sandboxes.state, state as any), sqlExpr`true`, sqlExpr`true`, sqlExpr`org_id != ${BUILDER_ORG_ID}`)!;

async function genericPlan(state: string, limit: number, offset: number, analyze = false): Promise<Node> {
  const q = sandboxPage(db, listWhere(orgId, state), limit, offset).toSQL();
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE list_state_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, ' : ''}FORMAT JSON) EXECUTE list_state_plan(${args})`) as any[];
    return row['QUERY PLAN'][0].Plan;
  } finally {
    await pg!.unsafe('DEALLOCATE list_state_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  // One connection: the plan_cache_mode SET and the PREPARE must share it.
  pg = intPg(1);
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg.unsafe(r.format);
  }
  orgId = await makeOrg(pg);
  other = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  // The prod shape: one org's boxes almost all archived, a few running among
  // them in time, and another org's rows interleaved in the heap.
  const ins = (org: string, n: number, state: string, tag: string) => pg!`
    INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
    SELECT ${'sbx_lsi_' + tag + '_'} || ${org.slice(-6)} || '_' || g, ${org}, ${tplId}, ${state}, 1, 512, 2,
           now() - g * interval '7 seconds', 'microvm'
      FROM generate_series(1, ${n}) g`;
  await ins(orgId, ARCHIVED, 'archived', 'a');
  await ins(other, OTHER, 'archived', 'o');
  await ins(orgId, RUNNING, 'running', 'r');
  // VACUUM sets the visibility map: the index-only page then needs no heap,
  // as on a settled prod table (the org's rows are old).
  await pg.unsafe('VACUUM (ANALYZE) sandboxes');
}, 180_000);

afterAll(async () => {
  if (!pg) return;
  for (const o of [orgId, other]) {
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg.end();
});

/** The id page: the LIMIT/OFFSET node of the subquery (its 200 rows are then fetched by id and sorted). */
const pageOf = (plan: Node): Node => {
  const limit = nodesOf(plan).find((n) => n['Node Type'] === 'Limit');
  expect(limit, 'the page has a Limit node').toBeTruthy();
  return limit!;
};

dbTest('a deep page of the dominant state walks sandboxes_org_state_created_idx in order, without sorting the state', async () => {
  const page = nodesOf(pageOf(await genericPlan('archived', 200, 5000)));
  const names = page.map((n) => n['Index Name']).filter(Boolean);
  expect(names, JSON.stringify(names)).toContain('sandboxes_org_state_created_idx');
  expect(page.some((n) => n['Node Type'] === 'Sort'), 'the page sorts the rows of the state').toBe(false);
}, 60_000);

dbTest('the page reads index entries up to offset + limit, not every row of the state', async () => {
  const page = pageOf(await genericPlan('archived', 200, 5000, true));
  const touched = (page['Shared Hit Blocks'] ?? 0) + (page['Shared Read Blocks'] ?? 0);
  // 5,200 index entries; the old plan read every archived row's heap block.
  expect(touched, `page buffers ${touched}`).toBeLessThan(300);
  expect(page['Actual Rows']).toBe(200);
}, 60_000);

dbTest('a rare state keeps its page too', async () => {
  const names = nodesOf(await genericPlan('running', 200, 0)).map((n) => n['Index Name']).filter(Boolean);
  expect(names.some((n: string) => n.startsWith('sandboxes_')), JSON.stringify(names)).toBe(true);
}, 60_000);
