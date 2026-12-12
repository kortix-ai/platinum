// A complete volume save report (vol/hostApi.ts hostVolSave, every heartbeat of every host) zeroes the dirty bytes
// of the host's live mounts it no longer lists (clearUnlistedDirtySql) along volume_mounts_dirty_host_idx
// (migrations/2026-12-10-volume-mounts-dirty-host-index.sql): the host's few dirty rows, not its every live mount.
//
// PROD EU 2026-12-10: for one host the read went through volume_mounts_host_idx and fetched all 3,070 of its live
// rows from the heap (1,710 buffers) to find 1 of the fleet's 2 dirty ones; cold, 1-3 s in IO/AioIoCompletion.
//
// Real Postgres, the real exported statement (rolled back after each plan: it is an UPDATE), the migration file
// itself, under the generic plan a prepared statement ends up with. Shaped as prod: a host with thousands of live
// mounts, almost none dirty, and many ended rows.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg } from './test/factories';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { clearUnlistedDirtySql } from './vol/hostApi';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-12-10-volume-mounts-dirty-host-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const LIVE = 3_000, ENDED = 10_000;
let org = '', host = '', vol = '';
const mnt = (k: string) => `vm_mdh_${tag}_${k}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1); // the plan_cache_mode SET and the PREPARE share one connection
  org = await makeOrg(pg);
  host = await makeHost(pg);
  vol = `vol_mdh_${tag}`.slice(0, 40);
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver) VALUES (${vol}, ${org}, ${vol}, 1, 'available', 'vol', 'vold')`;
  const mounts = (n: number, k: string, ended: boolean) => pg!`
    INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, dirty_bytes, unmounted_at)
    SELECT ${mnt(k)} || g, ${vol}, ${org}, ${`sbx_mdh_${tag}_${k}`} || g, ${host}, '/data', ${ended ? 'unmounted' : 'mounted'}, 0, ${ended ? pg!`now()` : null}
      FROM generate_series(1, ${n}::int) g`;
  await mounts(LIVE, 'l', false);
  await mounts(ENDED, 'e', true);
  // dirty: one the host still lists, one it no longer lists, one unflushed (its own report ends it), one ended
  await pg`UPDATE volume_mounts SET dirty_bytes = 4096 WHERE id IN (${mnt('l1')}, ${mnt('l2')}, ${mnt('l3')}, ${mnt('e1')})`;
  await pg`UPDATE volume_mounts SET state = 'unflushed' WHERE id = ${mnt('l3')}`;
  await pg.unsafe('VACUUM (ANALYZE) volume_mounts');
}, 180_000);

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${vol}`.catch(() => {});
  await pg`DELETE FROM volumes WHERE id = ${vol}`.catch(() => {});
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${host}`.catch(() => {});
  if (org) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
}, 180_000);

const applyMigration = async () => {
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg!.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg!.unsafe(r.format);
  }
  await pg!.unsafe('ANALYZE volume_mounts');
};

/** The host lists every live mount but l2 (and the unflushed l3, which its own report ends). */
const listed = () => Array.from({ length: LIVE }, (_, i) => mnt(`l${i + 1}`)).filter((id) => id !== mnt('l2') && id !== mnt('l3'));
const lit = (p: unknown) => typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`;

/** EXPLAIN ANALYZE the report's clear as a generic-plan prepared statement, rolled back: its nodes and buffers. */
async function plan() {
  const q = new PgDialect().sqlToQuery(clearUnlistedDirtySql(host, listed()));
  let out: { nodes: any[]; buffers: number } | null = null;
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  try {
    await pg!.begin(async (tx) => {
      await tx.unsafe(`PREPARE mdh_plan AS ${q.sql}`);
      const [row] = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE mdh_plan(${q.params.map(lit).join(', ')})`) as any[];
      await tx.unsafe('DEALLOCATE mdh_plan');
      const top = row['QUERY PLAN'][0].Plan;
      const nodes: any[] = [];
      (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
      out = { nodes, buffers: nodes.filter((n) => n['Relation Name'] === 'volume_mounts' && n['Node Type'] !== 'ModifyTable')
        .reduce((a, n) => a + (n['Shared Hit Blocks'] ?? 0) + (n['Shared Read Blocks'] ?? 0), 0) };
      throw new Error('rollback');
    }).catch((e) => { if ((e as Error).message !== 'rollback') throw e; });
  } finally {
    await pg!.unsafe('RESET plan_cache_mode');
  }
  return out!;
}

describe("a complete volume save report's dirty-bytes clear", () => {
  dbTest("zeroes only the host's live, unlisted, non-unflushed dirty row", async () => {
    await applyMigration();
    // As hostVolSave runs it: through the app's client (its jsonb parameter is sent as text there).
    await db.transaction(async (tx: any) => {
      await tx.execute(clearUnlistedDirtySql(host, listed()));
      const dirty = await tx.execute(sql`SELECT id FROM volume_mounts WHERE volume_id = ${vol} AND dirty_bytes > 0 ORDER BY id`) as any[];
      expect(Array.from(dirty, (r: any) => r.id)).toEqual([mnt('e1'), mnt('l1'), mnt('l3')]);
      throw new Error('rollback');
    }).catch((e: unknown) => { if ((e as Error).message !== 'rollback') throw e; });
  }, 60_000);

  dbTest('reads along volume_mounts_dirty_host_idx, not every live mount of the host', async () => {
    await pg!.unsafe('DROP INDEX IF EXISTS volume_mounts_dirty_host_idx');
    await pg!.unsafe('ANALYZE volume_mounts');
    const before = await plan();
    await applyMigration();
    const after = await plan();
    const scans = after.nodes.filter((n) => n['Relation Name'] === 'volume_mounts' && n['Node Type'] !== 'ModifyTable');
    expect(scans.some((n) => n['Index Name'] === 'volume_mounts_dirty_host_idx')).toBe(true);
    expect(scans.some((n) => n['Node Type'] === 'Seq Scan')).toBe(false);
    console.log(`[mdh] dirty clear: ${after.buffers} buffers along the partial index vs ${before.buffers} before it`);
    expect(after.buffers * 10).toBeLessThan(before.buffers);
  }, 60_000);
});
