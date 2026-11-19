// The public performance graph must measure what it says: successful
// create / resume / stop commands, queued → done, with the seed-baker org left
// out, and the same create / resume again for boxes that had a data volume
// mounted while the command ran. The rows are planted in a bucket 30 days ahead, which no other suite
// writes to, so the percentiles below come from these rows alone even on a
// shared database.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';
import { queryPerformance, performanceSql } from './status';
import { db } from './db/client';
import { sql } from 'drizzle-orm';

let pg: ReturnType<typeof postgres> | null = null;
let host = '', org = '', tpl = '', sbx = '', warm = '', madeWarmOrg = false;
let dedicated = '', onDedicated = '';
const boxes: string[] = [], vols: string[] = [];
const WARM_ORG = 'org_pool_warm_internal';
const B = 3 * 3600 * 1000;
const at = Math.floor((Date.now() + 30 * 86_400_000) / B) * B + 60_000;

async function cmd(op: string, secs: number, opts: { status?: string; sandboxId?: string; hostId?: string } = {}) {
  await makeHostCommand(pg!, { hostId: opts.hostId ?? host, sandboxId: opts.sandboxId ?? sbx }, {
    op, status: opts.status ?? 'done', createdAt: new Date(at), finishedAt: new Date(at + secs * 1000),
  });
}

// A volume mounted on `sandboxId` at `path` from 1 h before the commands,
// until `endedMin` minutes before them (null: still mounted).
async function mount(sandboxId: string, path: string, endedMin: number | null = null) {
  const v = `vol_statusperf_${vols.length}_${process.pid}`;
  vols.push(v);
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, mount_path)
            VALUES (${v}, ${org}, ${v}, 'vol', 'vold', 'volume', 'available', 10, ${path === '/' ? '/' : null})`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, created_at, unmounted_at)
            VALUES (${v + '_m'}, ${v}, ${org}, ${sandboxId}, ${host}, ${path}, ${endedMin == null ? 'mounted' : 'unmounted'},
                    ${new Date(at - 3_600_000)}, ${endedMin == null ? null : new Date(at - endedMin * 60_000)})`;
}

async function box(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl, hostId: host });
  boxes.push(id);
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  host = await makeHost(pg);
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg);
  sbx = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host });
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM bauth_organization WHERE id = ${WARM_ORG}`;
  if (!n) { await makeOrg(pg, { id: WARM_ORG, internal: true }); madeWarmOrg = true; }
  warm = await makeSandbox(pg, { orgId: WARM_ORG, templateId: tpl, hostId: host });

  for (const s of [1, 2, 3]) await cmd('sandbox.create', s);
  await cmd('sandbox.restore_clone', 4);                        // a create path too
  await cmd('sandbox.create', 500, { status: 'failed' });       // failures are not latency
  await cmd('sandbox.create', 900, { sandboxId: warm });        // seed-baker builders are not users
  await cmd('sandbox.start', 7);
  await cmd('sandbox.stop', 0.5);
  await cmd('sandbox.backup', 1000);                            // not one of the three verbs

  const withVol = await box(), rootOnly = await box(), unmounted = await box();
  await mount(withVol, '/workspace');
  await mount(rootOnly, '/');                                    // a root disk is not a volume
  await mount(unmounted, '/workspace', 30);                      // detached 30 min before
  await cmd('sandbox.create', 2, { sandboxId: withVol });
  await cmd('sandbox.start', 3, { sandboxId: withVol });
  await cmd('sandbox.create', 50, { sandboxId: rootOnly });
  await cmd('sandbox.start', 60, { sandboxId: unmounted });

  // A dedicated pool's host: one tenant's own capacity, paced by its own bursts.
  dedicated = await makeHost(pg);
  await pg`UPDATE hosts SET pool = ${`statusperf-${process.pid}`} WHERE id = ${dedicated}`;
  onDedicated = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: dedicated });
  boxes.push(onDedicated);
  await cmd('sandbox.create', 800, { sandboxId: onDedicated, hostId: dedicated });
  await cmd('sandbox.create', 800, { sandboxId: onDedicated, hostId: dedicated });
  await cmd('sandbox.stop', 900, { sandboxId: onDedicated, hostId: dedicated });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg([host, dedicated].filter(Boolean))}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(vols)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg([sbx, warm, ...boxes])}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg([sbx, warm, ...boxes])}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([host, dedicated].filter(Boolean))}`;
  await cleanupOrg(pg, org);
  if (madeWarmOrg) await cleanupOrg(pg, WARM_ORG);
  await pg.end();
});

dbTest('create, resume and stop median per bucket, successful user commands only', async () => {
  const perf = await queryPerformance();
  const point = (key: string) =>
    perf.metrics.find((m) => m.key === key)!.series.find((p) => Date.parse(p.t) === at - 60_000);
  // create: {1, 2, 3, 4, 2, 50} → 2.5. With the failed 500 s and the warm 900 s it would be 3,
  // and with the dedicated pool's two 800 s creates 3.5.
  expect(point('create')?.median_s).toBe(2.5);
  expect(point('resume')?.median_s).toBe(7);                     // {7, 3, 60}
  expect(point('stop')?.median_s).toBe(0.5);                     // not the dedicated host's 900 s
  // with volume: only the box that had a data volume mounted while it ran.
  // The root-disk-only create (50 s) and the start after the detach (60 s) are not.
  expect(point('create_volume')?.median_s).toBe(2);
  expect(point('resume_volume')?.median_s).toBe(3);
});

// Prod 2026-11-04: `sandbox_id NOT IN (SELECT id FROM sandboxes WHERE org_id = warm)`
// stopped fitting in work_mem as the warm pool's sandboxes piled up; Postgres then
// rescans that subquery for every command, the query ran past the 30 s
// statement_timeout and /status.json served `performance: null` (every prod
// deploy's smoke failed on it). With work_mem at its floor the plan must still
// be anti/semi joins, never a per-row SubPlan.
dbTest('the performance query never rescans a subquery per command, whatever work_mem is', async () => {
  const firstBucket = Math.floor(Date.now() / 1000 / (3 * 3600)) - 55;
  const plan = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL work_mem = '64kB'`);
    const r = (await tx.execute(sql`EXPLAIN ${performanceSql(firstBucket)}`)) as any[];
    return r.map((row) => String(row['QUERY PLAN'] ?? Object.values(row)[0])).join('\n');
  });
  expect(plan).not.toContain('SubPlan');
  expect(plan).toMatch(/Anti Join/);
});

// Prod 2026-11-04 10:30: with the general-pool and warm-pool filters inside the
// host_commands scan, the planner took the general hosts for one row and read
// host_commands once PER HOST through cmd_host_status_idx (a bitmap heap scan
// each), and the query ran into the 30 s statement_timeout on every try. The
// table is read once, in a CTE of its own, whatever join the planner prefers:
// here every join is forced to a nested loop, and the scan still sits directly
// under its CTE.
dbTest('host_commands is read once, in its own CTE, never once per host', async () => {
  const firstBucket = Math.floor(Date.now() / 1000 / (3 * 3600)) - 55;
  const plan = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
    await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
    const r = (await tx.execute(sql`EXPLAIN ${performanceSql(firstBucket)}`)) as any[];
    return r.map((row) => String(row['QUERY PLAN'] ?? Object.values(row)[0]));
  });
  expect(plan.filter((l) => / on host_commands\b/.test(l))).toHaveLength(1);
  const cte = plan.findIndex((l) => /CTE cmds/.test(l));
  expect(cte).toBeGreaterThanOrEqual(0);
  expect(plan[cte + 1], plan.join('\n')).toMatch(/Scan (using \S+ )?on host_commands/);
});
