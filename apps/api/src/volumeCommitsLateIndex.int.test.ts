// The late-index reaper's read (vol/lateIndex.ts pendingIndexSql, the sweep's every minute) goes along
// volume_commits_late_index_idx (migrations/2026-12-09-volume-commits-late-index.sql) and reads only the rows it
// can return.
//
// PROD 2026-12-09: 8,330 ms for 0 rows. The planner ANDed the "no index yet" index with the kept-roots index and
// read the latter whole (582,355 entries, 4,776 blocks from disk), so the read grew with every live commit.
//
// Real Postgres, the real exported statement, the migration file itself, under the generic plan a prepared
// statement ends up with. Shaped as prod: many volumes of live indexed commits, the unindexed ones nearly all
// expired, purged or a sub-path's, and a few live ones a host has yet to index.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg } from './test/factories';
import { pendingIndexSql } from './vol/lateIndex';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-12-09-volume-commits-late-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const VOLS = 400, LIVE_PER_VOL = 60;
const PENDING = [7, 123, 288];   // volumes with live commits a host has not indexed yet
let org = '';
const sha = (c: string) => c.repeat(64).slice(0, 64);
const vol = (i: number) => `vol_lateidx_${tag}_${i}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1); // the plan_cache_mode SET and the PREPARE share one connection
  org = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           SELECT ${`vol_lateidx_${tag}_`} || g, ${org}, ${`vol-lateidx-${tag}-`} || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${sha('f')}, 2, 100
             FROM generate_series(0, ${VOLS - 1}) g`;
  // Every volume: LIVE_PER_VOL live, indexed commits (the kept roots), then 10 unindexed ones that can never be
  // returned: 4 expired, 3 purged, 3 a sub-path's.
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at, expired_at, purged_at, sub_path)
           SELECT ${`vol_lateidx_${tag}_`} || v || '_c' || g, ${`vol_lateidx_${tag}_`} || v, ${org}, g, false, 'fast', 'sandbox', ${sha('a')},
                  CASE WHEN g <= ${LIVE_PER_VOL} THEN ${sha('b')} END, 1048576, true,
                  now() - (100 - g) * interval '1 minute',
                  CASE WHEN g > ${LIVE_PER_VOL} AND g <= ${LIVE_PER_VOL + 4} THEN now() - interval '2 days' END,
                  CASE WHEN g > ${LIVE_PER_VOL + 4} AND g <= ${LIVE_PER_VOL + 7} THEN now() - interval '1 day' END,
                  CASE WHEN g > ${LIVE_PER_VOL + 7} THEN 'sub/dir' ELSE '' END
             FROM generate_series(0, ${VOLS - 1}) v, generate_series(1, ${LIVE_PER_VOL + 10}) g`;
  // A few volumes with two live commits not indexed yet: the read returns each volume's newer one.
  for (const v of PENDING) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, size_bytes, s3_written, created_at)
             VALUES (${vol(v) + '_p1'}, ${vol(v)}, ${org}, 201, false, 'fast', 'sandbox', ${sha('c')}, 1048576, true, now() - interval '30 minutes'),
                    (${vol(v) + '_p2'}, ${vol(v)}, ${org}, 202, false, 'fast', 'sandbox', ${sha('d')}, 1048576, true, now() - interval '20 minutes')`;
  }
  // Prod's volume_commits is mostly all-visible; fresh rows have no visibility map until a VACUUM.
  await pg.unsafe('VACUUM (ANALYZE) volume_commits');
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM volumes WHERE id LIKE ${`vol_lateidx_${tag}_%`}`.catch(() => {});
  await pg.end();
});

const applyMigration = async () => {
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg!.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg!.unsafe(r.format);
  }
  await pg!.unsafe('ANALYZE volume_commits');
};

/** EXPLAIN ANALYZE the reaper's read under a forced generic plan: every node, its rows, and the buffers it touched. */
async function plan(limit: number) {
  const q = new PgDialect().sqlToQuery(pendingIndexSql(limit));
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE lateidx_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE lateidx_plan(${q.params.map((p) => String(p)).join(', ')})`) as any[];
    const top = row['QUERY PLAN'][0].Plan;
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
    return { nodes, buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0) };
  } finally {
    await pg!.unsafe('DEALLOCATE lateidx_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

const rowsOf = async (limit: number) => {
  const q = new PgDialect().sqlToQuery(pendingIndexSql(limit));
  return (await pg!.unsafe(q.sql, q.params as any[]) as any[]).filter((r) => String(r.volumeId).startsWith(`vol_lateidx_${tag}_`));
};

describe("the late-index reaper's read", () => {
  dbTest('returns each volume\'s newest live unindexed commit, and nothing expired, purged or a sub-path\'s', async () => {
    await applyMigration();
    const got = await rowsOf(200);
    expect(got.map((r) => r.id).sort()).toEqual(PENDING.map((v) => vol(v) + '_p2').sort());
  });

  dbTest('reads along volume_commits_late_index_idx, only the rows it can return', async () => {
    await pg!.unsafe('DROP INDEX IF EXISTS volume_commits_late_index_idx');
    await pg!.unsafe('ANALYZE volume_commits');
    const before = await plan(200);
    await applyMigration();
    const after = await plan(200);
    const scan = after.nodes.find((n) => n['Relation Name'] === 'volume_commits');
    expect(scan?.['Index Name']).toBe('volume_commits_late_index_idx');
    // The six pending rows (two per volume), never the 24,000 live indexed ones or the 4,000 that cannot qualify.
    expect(scan?.['Actual Rows']).toBeLessThanOrEqual(PENDING.length * 2);
    console.log(`[lateidx] reaper read: ${after.buffers} buffers along the partial index vs ${before.buffers} before it`);
    expect(after.buffers).toBeLessThan(20);
  });
});
