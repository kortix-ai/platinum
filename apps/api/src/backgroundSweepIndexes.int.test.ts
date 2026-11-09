// Two background sweeps read only the rows they use (migrations/2026-11-09-background-sweep-indexes.sql):
// the volume sweep's walk of a volume's kept commits (vol/gc.ts keptCommitsPageSql) and the auto-archive
// sweep's per-box probes of host_commands (reconciler.ts autoArchiveCandidatesSql).
//
// PROD 2026-11-09: the walk read every commit of a volume (~16% kept) and was the database's biggest
// reader from disk; the archive sweep took 16.4 s a pass, its probes reading every command of each box.
//
// Real Postgres, the real exported statements, the migration file itself, under the generic plan a
// prepared statement ends up with.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { keptCommitsPageSql } from './vol/gc';
import { autoArchiveCandidatesSql } from './reconciler';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-11-09-background-sweep-indexes.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const VOL = `vol_sweepidx_${tag}`;
const OTHER = `vol_sweepidx_o_${tag}`;
const BOXES = 20;
let org = '';
let host = '';
const boxes: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

// The walk's statement before this change: every commit of the volume, the expired ones dropped by the caller.
const allCommitsPageSql = (volumeId: string, limit: number) => sql`
  SELECT id, created_at::text AS at, image_sha, index_sha, (expired_at IS NULL AND purged_at IS NULL) AS kept
    FROM volume_commits WHERE volume_id = ${volumeId} ORDER BY created_at, id LIMIT ${limit}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1); // the plan_cache_mode SET and the PREPARE share one connection
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg.unsafe(r.format);
  }
  org = await makeOrg(pg);
  host = await makeHost(pg, {});
  const tpl = await makeTemplate(pg, {});
  // Two volumes of 3,000 commits each, shaped as prod's (2026-11-09, read-only): the newest commits kept
  // (69-97% of kept rows are among a volume's newest), a few older ones pinned, the oldest purged, the rest
  // expired. Kept here: the newest 450 plus every 100th older one (25) = 475.
  for (const v of [VOL, OTHER]) {
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
             VALUES (${v}, ${org}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${sha('f')}, 2, 3000)`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at, expired_at, purged_at)
             SELECT ${v + '_c'} || g, ${v}, ${org}, g, false, 'fast', 'sandbox', ${sha('a')}, ${sha('b')}, 1048576, true,
                    now() - (3001 - g) * interval '1 minute',
                    CASE WHEN g > 2550 OR g % 100 = 0 THEN NULL ELSE now() - interval '2 days' END,
                    CASE WHEN g > 2550 OR g % 100 = 0 OR g > 1500 THEN NULL ELSE now() - interval '1 day' END
               FROM generate_series(1, 3000) g`;
  }
  // Stopped boxes past a 1-day window, 300 commands each (one old start), as the archive sweep sees them.
  for (let i = 0; i < BOXES; i++) {
    const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'stopped' });
    await pg`UPDATE sandboxes SET auto_archive_days = 1, stopped_at = now() - interval '30 days' WHERE id = ${id}`;
    await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
             SELECT ${`cmd_sweepidx_${tag}_${i}_`} || g, ${host}, ${id}, CASE WHEN g = 1 THEN 'sandbox.start' ELSE 'volume.flush' END,
                    jsonb_build_object('pad', repeat('x', 400)), 'done', now() - interval '40 days' + g * interval '1 minute',
                    now() - interval '40 days' + g * interval '1 minute'
               FROM generate_series(1, 300) g`;
    boxes.push(id);
  }
  await pg.unsafe('ANALYZE volume_commits');
  await pg.unsafe('ANALYZE host_commands');
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM host_commands WHERE id LIKE ${`cmd_sweepidx_${tag}_%`}`.catch(() => {});
  if (boxes.length) await pg`DELETE FROM sandboxes WHERE id = ANY(${boxes})`.catch(() => {});
  await pg`DELETE FROM volumes WHERE id IN (${VOL}, ${OTHER})`.catch(() => {});
  if (host) await pg`DELETE FROM hosts WHERE id = ${host}`.catch(() => {});
  await pg.end();
});

/** EXPLAIN ANALYZE a statement under a forced generic plan: every node, and the buffers it touched. */
async function plan(frag: any) {
  const q = new PgDialect().sqlToQuery(frag);
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  await pg!.unsafe('SET plan_cache_mode = force_generic_plan');
  await pg!.unsafe(`PREPARE sweep_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE sweep_plan${args ? `(${args})` : ''}`) as any[];
    const top = row['QUERY PLAN'][0].Plan;
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
    return { nodes, buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0) };
  } finally {
    await pg!.unsafe('DEALLOCATE sweep_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

describe('the volume sweep walks only a volume\'s kept commits', () => {
  // Each kept commit once: a page boundary that lost its microseconds read the last row again.
  dbTest('pages through exactly the kept commits, oldest first, each once', async () => {
    const want = (await pg!`SELECT id FROM volume_commits WHERE volume_id = ${VOL} AND expired_at IS NULL AND purged_at IS NULL ORDER BY created_at, id`).map((r: any) => r.id);
    expect(want.length).toBe(475);
    const got: string[] = [];
    let from: { at: string; id: string } | null = null;
    for (;;) {
      const page = await pg!.unsafe(new PgDialect().sqlToQuery(keptCommitsPageSql(VOL, from, 150)).sql,
        new PgDialect().sqlToQuery(keptCommitsPageSql(VOL, from, 150)).params as any[]) as any[];
      for (const r of page) { expect(r.kept).toBe(true); got.push(r.id); }
      if (page.length < 150) break;
      from = { at: page[page.length - 1].at, id: page[page.length - 1].id };
    }
    expect(got).toEqual(want);
  });

  dbTest('reads the page along volume_commits_kept_roots_idx, a fraction of the old walk\'s buffers', async () => {
    // The whole walk of the volume, one page each way.
    const after = await plan(keptCommitsPageSql(VOL, null, 3000));
    const scan = after.nodes.find((n) => n['Relation Name'] === 'volume_commits');
    expect(scan?.['Index Name']).toBe('volume_commits_kept_roots_idx');
    expect(scan?.['Actual Rows']).toBe(475);
    const before = await plan(allCommitsPageSql(VOL, 3000));
    // The old walk read all 3,000 rows (purged and expired too) to keep 475 of them.
    expect(before.nodes.find((n) => n['Relation Name'] === 'volume_commits')?.['Actual Rows']).toBeGreaterThanOrEqual(3000);
    console.log(`[sweepidx] whole walk of one volume: ${after.buffers} buffers along the kept index vs ${before.buffers} for the old walk`);
    expect(after.buffers * 2).toBeLessThan(before.buffers);
  });
});

describe('the auto-archive sweep probes only a box\'s wake commands', () => {
  dbTest('both host_commands probes go along host_commands_sbx_wake_idx', async () => {
    const { nodes, buffers } = await plan(autoArchiveCandidatesSql());
    const probes = nodes.filter((n) => n['Relation Name'] === 'host_commands' && (n['Alias'] === 'u' || n['Alias'] === 'a'));
    expect(probes.length).toBe(2);
    for (const p of probes) expect(p['Index Name']).toBe('host_commands_sbx_wake_idx');
    console.log(`[sweepidx] archive candidates: ${buffers} buffers for ${BOXES} boxes of 300 commands`);
    // Not every command of every box: 20 boxes x 300 commands is ~ 20 x 60 heap pages along host_commands_sbx_idx.
    expect(buffers).toBeLessThan(BOXES * 20);
  });

  dbTest('the migration builds both indexes concurrently, partial on the rows the sweeps use', () => {
    expect(MIGRATION).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_kept_roots_idx\n    ON volume_commits (volume_id, created_at, id)\n WHERE expired_at IS NULL AND purged_at IS NULL;");
    expect(MIGRATION).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_sbx_wake_idx\n    ON host_commands (sandbox_id, op, created_at DESC)\n WHERE op IN ('sandbox.start', 'sandbox.resume', 'sandbox.fetch_snap', 'sandbox.unarchive');");
    expect(new PgDialect().sqlToQuery(keptCommitsPageSql(VOL, null)).sql).toContain('expired_at IS NULL AND purged_at IS NULL');
  });
});
