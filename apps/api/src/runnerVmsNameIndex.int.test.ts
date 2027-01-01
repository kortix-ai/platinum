// The runner controller finds a VM by its runner name, in its org, along runner_vms_org_runner_name_idx
// (migrations/2026-12-10-runner-vms-runner-name-index.sql), never by reading the org's every VM.
//
// PROD EU 2026-12-10 ~14:50 UTC: runner_vms held 78.7k rows, all of one org (5 live: it keeps a row per VM
// ever spawned), and saw 103 seq scans a minute. sweepOrphans (every pass of that org: one every 10 s and one
// per webhook wake) hashed all 78,772 rows (EXPLAIN ANALYZE: 3,021 buffers, 73 ms) to check 3 sandboxes, and a
// webhook's job record looked its VM up by name with a seq scan.
//
// Real Postgres, the real exported statement, the migration file itself, under the generic plan a prepared
// statement ends up with as well as a custom one. Shaped as prod: one org, every row of runner_vms its own, a few
// live; most of its sandboxes deleted.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';
import { orphanSandboxesQuery } from './runners/controller';

const MIGRATION = readFileSync(join(import.meta.dir, '../migrations/2026-12-10-runner-vms-runner-name-index.sql'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const DONE = 40_000;
let org = '';
let tpl = '';
const sbx = (g: number | string) => `sbx_rvn_${tag}_${g}`;
const runner = (g: number | string) => `pt-rvn-${tag}-${g}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1); // the plan_cache_mode SET and the PREPARE share one connection
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg);
  // every VM the org ever ran: done, its sandbox deleted
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at)
           SELECT ${sbx('')} || g, ${org}, 'acme/app', 'platinum-4vcpu', ${runner('')} || g, 'done', now() - make_interval(mins => g)
             FROM generate_series(1, ${DONE}::int) g`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, metadata, created_at, deleted_at)
           SELECT ${sbx('')} || g, ${org}, ${tpl}, 'deleted', 4, 8192, 20, jsonb_build_object('runner_name', ${runner('')}::text || g),
                  now() - make_interval(mins => g), now() - make_interval(mins => g) + interval '5 minutes'
             FROM generate_series(1, ${DONE}::int) g`;
  // live now: a busy VM with its sandbox, and an orphan (a sandbox still up whose VM row is done)
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at)
           VALUES (${sbx('live')}, ${org}, 'acme/app', 'platinum-4vcpu', ${runner('live')}, 'busy', now() - interval '10 minutes'),
                  (${sbx('orphan')}, ${org}, 'acme/app', 'platinum-4vcpu', ${runner('orphan')}, 'done', now() - interval '20 minutes')`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, metadata, created_at)
           VALUES (${sbx('live')}, ${org}, ${tpl}, 'running', 4, 8192, 20, ${pg.json({ runner_name: runner('live') })}, now() - interval '10 minutes'),
                  (${sbx('orphan')}, ${org}, ${tpl}, 'running', 4, 8192, 20, ${pg.json({ runner_name: runner('orphan') })}, now() - interval '20 minutes')`;
  await pg.unsafe('VACUUM (ANALYZE) runner_vms');
  await pg.unsafe('VACUUM (ANALYZE) sandboxes');
}, 180_000);

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM runner_vms WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${tpl}`.catch(() => {});
  if (org) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
}, 180_000);

const applyMigration = async () => {
  for (const stmt of MIGRATION.replace(/^--.*$/gm, '').replace(/\\gexec/g, ';').split(';').map((s) => s.trim()).filter(Boolean)) {
    const rows = await pg!.unsafe(stmt) as any[];
    for (const r of rows) if (typeof r?.format === 'string') await pg!.unsafe(r.format);
  }
  await pg!.unsafe('ANALYZE runner_vms');
};

const lit = (p: unknown) => typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`;

/** EXPLAIN ANALYZE `q` as a prepared statement under `mode`: every node, and the buffers the whole read touched. */
async function plan(q: { sql: string; params: unknown[] }, mode: 'force_generic_plan' | 'force_custom_plan') {
  await pg!.unsafe(`SET plan_cache_mode = ${mode}`);
  await pg!.unsafe(`PREPARE rvn_plan AS ${q.sql}`);
  try {
    const [row] = await pg!.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE rvn_plan${q.params.length ? `(${q.params.map(lit).join(', ')})` : ''}`) as any[];
    const top = row['QUERY PLAN'][0].Plan;
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
    return { nodes, buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0) };
  } finally {
    await pg!.unsafe('DEALLOCATE rvn_plan');
    await pg!.unsafe('RESET plan_cache_mode');
  }
}

const orphanRead = () => orphanSandboxesQuery(org).toSQL();
/** recordJob's lookup of the VM a job landed on (runners/jobs.ts), as it reads: the newest VM, last in the heap. */
const byName = () => ({ sql: `SELECT sandbox_id FROM runner_vms WHERE org_id = $1 AND runner_name = $2 AND sandbox_id NOT LIKE 'pending:%' LIMIT 1`, params: [org, runner('live')] });
const vmScans = (p: { nodes: any[] }) => p.nodes.filter((n) => n['Relation Name'] === 'runner_vms');

describe("the runner controller's lookups by runner name", () => {
  dbTest("sweepOrphans finds the org's sandbox whose VM row is no longer live, and not the live VM's", async () => {
    await applyMigration();
    const rows = await orphanSandboxesQuery(org);
    expect(rows.map((r) => r.id)).toEqual([sbx('orphan')]);
  }, 60_000);

  for (const mode of ['force_custom_plan', 'force_generic_plan'] as const) {
    dbTest(`read along runner_vms_org_runner_name_idx, never the org's every VM (${mode})`, async () => {
      await pg!.unsafe('DROP INDEX IF EXISTS runner_vms_org_runner_name_idx');
      await pg!.unsafe('ANALYZE runner_vms');
      const before = { orphan: await plan(orphanRead(), mode), name: await plan(byName(), mode) };
      await applyMigration();
      const after = { orphan: await plan(orphanRead(), mode), name: await plan(byName(), mode) };
      for (const p of [after.orphan, after.name]) {
        expect(vmScans(p).some((n) => n['Node Type'] === 'Seq Scan')).toBe(false);
        expect(vmScans(p).some((n) => n['Index Name'] === 'runner_vms_org_runner_name_idx')).toBe(true);
      }
      console.log(`[rvn] ${mode}: sweepOrphans ${after.orphan.buffers} buffers vs ${before.orphan.buffers}; by name ${after.name.buffers} vs ${before.name.buffers}`);
      expect(after.orphan.buffers * 10).toBeLessThan(before.orphan.buffers);
      expect(after.name.buffers * 10).toBeLessThan(before.name.buffers);
    }, 60_000);
  }
});
