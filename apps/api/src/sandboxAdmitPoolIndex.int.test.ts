// The create admission's in-lock scan (sandbox_spawn_check_pool) reads the org's live sandboxes from
// sandboxes_admit_pool_idx (migrations/2026-12-07-sandboxes-admit-pool-index.sql), never their metadata.
//
// One org shaped like a create burst: 300 running sandboxes whose metadata is large enough to be TOASTed (a
// warm guest's metadata carries res, vmDisk, agent...), 8 still creating, and the rows the admission must not
// count: stopped, archived, failed-start, deleted, and the org's own unclaimed warm-pool browsers. The function's
// answers are pinned (in-flight count and the cpu, ram and disk sums, read off its refusals), and so is what one
// call reads: without the index every counted row's heap tuple and metadata are fetched, under the org's lock.
import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';

const pg = intPg(2);
let org = '', other = '', tpl = '';
const RUNNING = 300, PROVISIONING = 5, STARTING = 3;

// Seeded straight into sandboxes: the admission reads only these columns, and 300 creates through the API
// would test the create path, not this scan.
async function seed(n: number, state: string, opts: { cpu: number; ramMb: number; diskGb: number; pool?: boolean; deleted?: boolean; fat?: boolean }) {
  await pg`
    INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime, metadata, deleted_at)
    SELECT ${`sbx_admitidx_${state}_${opts.pool ? 'pool_' : ''}${opts.deleted ? 'del_' : ''}`} || ${org} || '_' || g,
           ${org}, ${tpl}, ${state}, ${opts.cpu}, ${opts.ramMb}, ${opts.diskGb}, now(), 'microvm',
           jsonb_build_object(
             'pool', ${opts.pool ? 'true' : null}::text,
             'res', CASE WHEN ${!!opts.fat} THEN (SELECT string_agg(md5(g::text || ':' || i::text || random()::text), '') FROM generate_series(1, 200) i) END),
           CASE WHEN ${!!opts.deleted} THEN now() END
      FROM generate_series(1, ${n}) g`;
}

const check = (cap: number, maxCpu: number, maxRam: number, maxDisk: number) => pg`
  SELECT admitted, inflight, resource, used::bigint AS used, cap::bigint AS cap
    FROM sandbox_spawn_check_pool(${org}, ${cap}, 1, 512, 2, ${maxCpu}, ${maxRam}, ${maxDisk})`;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg);
  await seed(RUNNING, 'running', { cpu: 2, ramMb: 1024, diskGb: 4, fat: true });
  await seed(PROVISIONING, 'provisioning', { cpu: 1, ramMb: 512, diskGb: 2, fat: true });
  await seed(STARTING, 'starting', { cpu: 1, ramMb: 512, diskGb: 2, fat: true });
  // Not counted: each excluded by one clause of the predicate.
  await seed(40, 'stopped', { cpu: 8, ramMb: 8192, diskGb: 50, fat: true });
  await seed(10, 'archived', { cpu: 8, ramMb: 8192, diskGb: 50 });
  await seed(5, 'failed-start', { cpu: 8, ramMb: 8192, diskGb: 50 });
  await seed(7, 'running', { cpu: 8, ramMb: 8192, diskGb: 50, deleted: true });
  await seed(4, 'running', { cpu: 8, ramMb: 8192, diskGb: 50, pool: true, fat: true });
  // The rest of the fleet: on prod the org is a few hundred of 280k rows, and the planner reaches it by index.
  // With only this org in the table a sequential scan is cheapest, and the test would not see prod's plan.
  other = await makeOrg(pg);
  await pg`
    INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
    SELECT 'sbx_admitidx_fleet_' || ${other} || '_' || g, ${other}, ${tpl},
           (ARRAY['running', 'stopped', 'archived'])[1 + g % 3], 1, 512, 2, now(), 'microvm'
      FROM generate_series(1, 20000) g`;
  // Prod's sandboxes is 99.6% all-visible (pg_class.relallvisible 59,059 of 59,273 pages, 2026-12-07), so its
  // planner costs an index-only scan with almost no heap fetches. Fresh test rows have no visibility map, and
  // the planner would weigh a plan prod never sees. VACUUM sets it, as autovacuum keeps it on prod.
  await pg.unsafe('VACUUM (ANALYZE) sandboxes');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM sandboxes WHERE org_id IN (${org}, ${other})`;
  await cleanupOrg(pg, org);
  if (other) await cleanupOrg(pg, other);
  await pg.end();
});

dbTest('the admission counts and sums exactly the live, non-stopped, non-pool sandboxes', async () => {
  const inflight = PROVISIONING + STARTING;
  const cpu = RUNNING * 2 + inflight, ram = RUNNING * 1024 + inflight * 512, disk = RUNNING * 4 + inflight * 2;
  expect((await check(inflight, 1e6, 1e9, 1e6))[0]).toMatchObject({ admitted: false, inflight, resource: 'inflight' });
  expect((await check(1000, cpu, 1e9, 1e6))[0]).toMatchObject({ admitted: false, resource: 'cpu', used: String(cpu) });
  expect((await check(1000, 1e6, ram, 1e6))[0]).toMatchObject({ admitted: false, resource: 'ram_mb', used: String(ram) });
  expect((await check(1000, 1e6, 1e9, disk))[0]).toMatchObject({ admitted: false, resource: 'disk_gb', used: String(disk) });
  expect((await check(1000, 1e6, 1e9, 1e6))[0]).toMatchObject({ admitted: true, inflight });
});

dbTest('one admission reads the index, not each counted sandbox and its metadata', async () => {
  // One connection, called once first: the first call in a session plans the function's statement, and
  // planning alone reads about a thousand catalog blocks (sandboxes carries dozens of indexes).
  const c = await pg.reserve();
  try {
    await c`SELECT * FROM sandbox_spawn_check_pool(${org}, 1000, 1, 512, 2, 1000000, 1000000000, 1000000)`;
    const [{ 'QUERY PLAN': plan }] = await c`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT * FROM sandbox_spawn_check_pool(${org}, 1000, 1, 512, 2, 1000000, 1000000000, 1000000)` as any;
    const top = (Array.isArray(plan) ? plan : JSON.parse(plan))[0].Plan;
    const blocks = Number(top['Shared Hit Blocks'] ?? 0) + Number(top['Shared Read Blocks'] ?? 0);
    const [{ 'QUERY PLAN': inner }] = await c`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT s.state, s.cpu, s.ram_mb, s.disk_gb FROM sandboxes s
       WHERE s.org_id = ${org} AND s.deleted_at IS NULL
         AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
         AND (s.metadata->>'pool') IS DISTINCT FROM 'true'` as any;
    const node = (Array.isArray(inner) ? inner : JSON.parse(inner))[0].Plan;
    console.log(`[admit-pool-index] one warm sandbox_spawn_check_pool call over ${RUNNING + PROVISIONING + STARTING} counted rows: `
      + `${blocks} blocks; its scan: ${node['Node Type']} on ${node['Index Name'] ?? '-'}, `
      + `${Number(node['Shared Hit Blocks'] ?? 0) + Number(node['Shared Read Blocks'] ?? 0)} blocks`);
    // Read through each counted row's heap tuple and TOASTed metadata (main's plan), a warm call touches every
    // row's metadata chunks; from the covering index it is the index range plus visibility checks.
    expect(node['Index Name']).toBe('sandboxes_admit_pool_idx');
    expect(blocks).toBeLessThan(400);
  } finally {
    c.release();
  }
});

// The prod shape: a burst of one org's creates, each admission holding the org's advisory lock while it scans.
// 100 calls through 10 connections (CI's Postgres caps connections; the lock serializes them either way).
// Logged, not asserted (wall time depends on the machine); the block count above is the assertion.
dbTest('a burst of 100 admissions on one org (logged)', async () => {
  const burst = intPg(10);
  try {
    const one = async () => {
      const t0 = performance.now();
      await burst`SELECT * FROM sandbox_spawn_check_pool(${org}, 1000, 1, 512, 2, 1000000, 1000000000, 1000000)`;
      return performance.now() - t0;
    };
    await Promise.all(Array.from({ length: 100 }, one));            // connections open, plans cached
    const t0 = performance.now();
    const ms = (await Promise.all(Array.from({ length: 100 }, one))).sort((a, b) => a - b);
    console.log(`[admit-pool-index] 100 admissions on one org through 10 connections: wall ${(performance.now() - t0).toFixed(0)} ms, `
      + `per call p50 ${ms[50]!.toFixed(1)} ms, p95 ${ms[95]!.toFixed(1)} ms, max ${ms[99]!.toFixed(1)} ms`);
  } finally {
    await burst.end();
  }
});
