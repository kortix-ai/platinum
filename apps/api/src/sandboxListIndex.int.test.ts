// GET /v1/sandboxes must keep both page reads and exact org counts bounded,
// including large histories of undeleted, non-running sandboxes.
//
// PROD 2026-10-18: an org with 53 live sandboxes listed by walking
// sandboxes_created_idx across 72,869 other orgs' rows (496 ms quiet, past the
// 30 s statement_timeout under load: 37 list 503s in 8 h).
//
// Real Postgres, the migration file itself, the handler's statement shape.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { BUILDER_ORG_ID } from './seedBaker';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { sandboxChildPage } from './api/sandboxes';

const MIGRATIONS = [
  '2026-10-18-sandboxes-org-list-index.sql',
  '2026-10-23-sandboxes-org-live-count-index.sql',
  '2026-07-26-sandbox-parent-index.sql',
].map(file => readFileSync(join(import.meta.dir, '../migrations', file), 'utf8'));

let pg: ReturnType<typeof postgres> | null = null;
let quietOrg = '', busyOrg = '', tplId = '';
const prefix = `sbx_li_${process.pid}_${Date.now().toString(36)}_`;

async function explain(text: string, params: unknown[]) {
  const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params as any[]) as any[];
  const plan = row['QUERY PLAN'][0].Plan;
  return { blocks: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0) };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  // CI applies the hand lane before the suite; a local DB may not have it yet.
  for (const migration of MIGRATIONS) {
    for (const stmt of migration.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) {
      await pg.unsafe(stmt);
    }
  }
  quietOrg = await makeOrg(pg);
  busyOrg = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  // The prod shape: the listed org has a few dozen live rows, older than the
  // thousands another org created since.
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT ${prefix} || 'q' || g, ${quietOrg}, ${tplId}, 'running', 1, 512, 2, now() - interval '2 days' + g * interval '1 second', 'microvm'
             FROM generate_series(1, 60) g`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime, parent_id)
           SELECT ${prefix} || 'b' || g, ${busyOrg}, ${tplId},
                  CASE g % 4 WHEN 0 THEN 'running' WHEN 1 THEN 'stopped'
                       WHEN 2 THEN 'archived' ELSE 'failed' END,
                  1, 512, 2, now() - interval '1 day' + g * interval '1 second', 'microvm',
                  CASE WHEN g BETWEEN 2 AND 61 THEN ${prefix + 'b1'} ELSE NULL END
             FROM generate_series(1, 8000) g`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, deleted_at, runtime)
           SELECT ${prefix} || 'd' || g, ${busyOrg}, ${tplId}, 'stopped', 1, 512, 2, now(), 'microvm'
             FROM generate_series(1, 600) g`;
  // Model a settled history: index-only scans should not visit every heap page
  // merely because this fixture inserted all its historical rows a moment ago.
  await pg.unsafe('VACUUM (ANALYZE) sandboxes');
}, 60_000);

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${quietOrg}, ${busyOrg}) AND parent_id IS NOT NULL`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  for (const o of [quietOrg, busyOrg]) if (o) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
}, 60_000);

describe('an org list reads only that org', () => {
  // The handler's WHERE and ORDER BY (api/sandboxes.ts GET /), with the
  // always-true filters drizzle renders as `true` left out.
  const LIST = `SELECT id FROM sandboxes
                 WHERE org_id = $1 AND deleted_at IS NULL AND org_id != $2
                 ORDER BY created_at DESC, id DESC LIMIT 50`;

  dbTest('the newest 50 of 60 come back in order', async () => {
    const rows = await pg!.unsafe(LIST, [quietOrg, BUILDER_ORG_ID]) as any[];
    expect(rows.length).toBe(50);
    expect(rows[0].id).toBe(`${prefix}q60`);
    expect(rows[49].id).toBe(`${prefix}q11`);
  });

  dbTest('a small org page stays bounded beside 8,000 newer rows', async () => {
    const { blocks } = await explain(LIST, [quietOrg, BUILDER_ORG_ID]);
    expect(blocks).toBeLessThan(60);
  });

  dbTest('the paginated count reads one org too', async () => {
    const { blocks } = await explain(
      `SELECT count(*)::int AS count FROM sandboxes WHERE org_id = $1 AND deleted_at IS NULL AND org_id != $2`,
      [quietOrg, BUILDER_ORG_ID]);
    expect(blocks).toBeLessThan(60);
  });

  dbTest('an exact large-org count includes stopped history without reading the whole heap', async () => {
    const query = `SELECT count(*)::int AS count FROM sandboxes
                     WHERE org_id = $1 AND deleted_at IS NULL AND org_id != $2`;
    const params = [busyOrg, BUILDER_ORG_ID];
    const [row] = await pg!.unsafe(query, params);
    expect(row.count).toBe(8000);
    const { blocks } = await explain(query, params);
    // A count-only org index is compact because repeated org keys deduplicate.
    // A heap scan or the wide ordered-page index exceeds this read budget.
    // Do not pin an index name or planner node: equivalent bounded plans are OK.
    expect(blocks).toBeLessThan(60);
  });

  dbTest('a child page does not scan newer siblings in the same org', async () => {
    const statement = sandboxChildPage(db, and(
      eq(sandboxes.orgId, busyOrg),
      eq(sandboxes.parentId, prefix + 'b1'),
      isNull(sandboxes.deletedAt),
    )!, 50, 0);
    const rows = await statement;
    expect(rows.map(row => row.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `${prefix}b${61 - i}`));
    const query = statement.toSQL();
    const { blocks } = await explain(query.sql, query.params);
    // Sixty member keys plus fifty primary-key fetches, not 8,000 wide rows.
    expect(blocks).toBeLessThan(300);
  });
});
