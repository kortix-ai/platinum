// GET /v1/sandboxes reads one org's rows through sandboxes_org_created_idx
// (migrations/2026-10-18-sandboxes-org-list-index.sql), never the global live
// set.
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

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-10-18-sandboxes-org-list-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
let quietOrg = '', busyOrg = '', tplId = '';
const prefix = `sbx_li_${process.pid}_${Date.now().toString(36)}_`;

async function explain(text: string, params: unknown[]) {
  const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params as any[]) as any[];
  const plan = row['QUERY PLAN'][0].Plan;
  const nodes: any[] = [];
  (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(plan);
  return { nodes, blocks: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0) };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  // CI applies the hand lane before the suite; a local DB may not have it yet.
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) {
    await pg.unsafe(stmt);
  }
  quietOrg = await makeOrg(pg);
  busyOrg = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  // The prod shape: the listed org has a few dozen live rows, older than the
  // thousands another org created since.
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT ${prefix} || 'q' || g, ${quietOrg}, ${tplId}, 'running', 1, 512, 2, now() - interval '2 days' + g * interval '1 second', 'microvm'
             FROM generate_series(1, 60) g`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT ${prefix} || 'b' || g, ${busyOrg}, ${tplId}, 'running', 1, 512, 2, now() - interval '1 day' + g * interval '1 second', 'microvm'
             FROM generate_series(1, 8000) g`;
  await pg.unsafe('ANALYZE sandboxes');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${prefix + '%'}`.catch(() => {});
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`.catch(() => {});
  for (const o of [quietOrg, busyOrg]) if (o) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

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

  dbTest('through sandboxes_org_created_idx, a few blocks, not the 8,000 newer rows', async () => {
    const { nodes, blocks } = await explain(LIST, [quietOrg, BUILDER_ORG_ID]);
    const reads = nodes.filter((n) => n['Relation Name'] === 'sandboxes');
    expect(reads.length).toBe(1);
    expect(reads[0]['Index Name']).toBe('sandboxes_org_created_idx');
    expect(nodes.some((n) => n['Node Type'] === 'Sort' || n['Node Type'] === 'Incremental Sort')).toBe(false);
    expect(blocks).toBeLessThan(60);
  });

  dbTest('the paginated count reads one org too', async () => {
    const { nodes, blocks } = await explain(
      `SELECT count(*)::int AS count FROM sandboxes WHERE org_id = $1 AND deleted_at IS NULL AND org_id != $2`,
      [quietOrg, BUILDER_ORG_ID]);
    expect(nodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'sandboxes')).toBe(false);
    expect(blocks).toBeLessThan(60);
  });
});
