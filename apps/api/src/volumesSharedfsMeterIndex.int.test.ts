// The shared-volume meter's page read (vol/sharedfsMeter.ts sharedfsPageSql, every pass of the volume sweep) goes
// along volumes_sharedfs_live_id_idx (migrations/2026-12-09-volumes-sharedfs-meter-index.sql) and reads only shared
// volumes.
//
// PROD 2026-12-09: one 1,000-row page took 134 ms and 5,699 buffers (597 from disk). The planner bitmap-scanned every
// live vold volume, filtered all but the shared ones out (31,867 rows removed for 1,143 kept) and sorted them, again
// for every page of every pass.
//
// Real Postgres, the real exported statement, the migration file itself, under the generic plan a prepared
// statement ends up with. Shaped as prod: many live block volumes, ~1,100 live shared ones, a few deleted.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg } from './test/factories';
import { sharedfsPageSql } from './vol/sharedfsMeter';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-12-09-volumes-sharedfs-meter-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const BLOCK = 30_000, SHARED = 1_100, SHARED_DELETED = 300;
const REGION = `sfsidx-${tag}`;
let org = '';
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1); // the plan_cache_mode SET and the PREPARE share one connection
  org = await makeOrg(pg);
  const insert = (n: number, fsType: string, deleted: boolean, prefix: string) => pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, fs_type, region, deleted_at)
    SELECT ${`vol_sfsidx_${tag}_${prefix}_`} || lpad(g::text, 6, '0'), ${org}, ${`sfsidx-${tag}-${prefix}-`} || g, 'vol', 'vold', 'volume',
           'available', 1, 1073741824, ${sha('f')}, 2, 0, ${fsType}, ${REGION}, ${deleted ? pg!`now()` : null}
      FROM generate_series(1, ${n}) g`;
  await insert(BLOCK, 'block', false, 'b');
  await insert(SHARED, 'sharedfs', false, 's');
  await insert(SHARED_DELETED, 'sharedfs', true, 'd');
  await pg.unsafe('VACUUM (ANALYZE) volumes');
}, 120_000);

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM volumes WHERE id LIKE ${`vol_sfsidx_${tag}_%`}`.catch(() => {});
  await pg.end();
}, 120_000);

const applyMigration = async () => {
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg!.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg!.unsafe(r.format);
  }
  await pg!.unsafe('ANALYZE volumes');
};

/** EXPLAIN ANALYZE the meter's first page under a forced generic plan: every node, and the buffers it touched. */
async function plan() {
  const q = new PgDialect().sqlToQuery(sharedfsPageSql('', REGION));
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE sfsidx_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE sfsidx_plan(${q.params.map((p) => typeof p === 'number' ? String(p) : `'${String(p)}'`).join(', ')})`) as any[];
    const top = row['QUERY PLAN'][0].Plan;
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
    return { nodes, buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0) };
  } finally {
    await pg!.unsafe('DEALLOCATE sfsidx_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

describe("the shared-volume meter's page read", () => {
  dbTest('returns the live shared volumes of the region in id order, never a deleted or block one', async () => {
    await applyMigration();
    const q = new PgDialect().sqlToQuery(sharedfsPageSql('', REGION));
    const got = await pg!.unsafe(q.sql, q.params as any[]) as any[];
    expect(got.length).toBe(1000);
    expect(got.every((r) => String(r.id).startsWith(`vol_sfsidx_${tag}_s_`))).toBe(true);
    expect(got.map((r) => r.id)).toEqual([...got.map((r) => r.id)].sort());
  }, 60_000);

  dbTest('reads along volumes_sharedfs_live_id_idx, only shared volumes', async () => {
    await pg!.unsafe('DROP INDEX IF EXISTS volumes_sharedfs_live_id_idx');
    await pg!.unsafe('ANALYZE volumes');
    const before = await plan();
    await applyMigration();
    const after = await plan();
    const scan = after.nodes.find((n) => n['Relation Name'] === 'volumes');
    expect(scan?.['Index Name']).toBe('volumes_sharedfs_live_id_idx');
    // No row is read and filtered out (the index holds only live shared volumes; the region filter could only drop
    // another region's, and this database has none), and nothing is sorted: the index is in the page's order.
    expect(scan?.['Rows Removed by Filter'] ?? 0).toBe(0);
    expect(after.nodes.some((n) => n['Node Type'] === 'Sort')).toBe(false);
    console.log(`[sfsidx] meter page: ${after.buffers} buffers along the partial index vs ${before.buffers} before it`);
    expect(after.buffers * 4).toBeLessThan(before.buffers);
  }, 60_000);
});
