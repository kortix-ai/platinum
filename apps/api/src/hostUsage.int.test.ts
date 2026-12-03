// Sold vs used per host, against a real database: the sampler turns each host's
// heartbeat measurements and each running VM's cgroup sample into one
// host_util_samples row per 5 minutes, and /internal/admin/host-usage.json turns
// those rows into the numbers an overcommit decision reads.
//
// Real Postgres; owns its fixtures; cleaned after. Assertions read only this
// file's host: the sampler covers the whole database by design.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { adminRoute } from './api/admin';
import { sampleHostUtil } from './capacitySampler';
import { supportedRamRatio } from './hostUsage';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbx: Record<string, string> = {};
const GiB = 1024 ** 3;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null }); await next(); });
app.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 240, cpu_allocated = 10, ram_total_mb = 393216, ram_allocated_mb = 20480,
             pool = 'general', last_heartbeat = now(),
             metadata = COALESCE(metadata, '{}'::jsonb) || ${pg.json({ mem_used_pct: 12.5, vm_slice_mem_pct: 30.25, cpu_used_pct: 7.5, freePageReporting: 'all' })}::jsonb
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  const fresh = new Date().toISOString();
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  // name → state, declared RAM, metadata.res
  const boxes: Record<string, [string, number, any]> = {
    a:        ['running', 4096, { memCurrentBytes: 1 * GiB, cpuPct: 50, at: fresh }],   // 25 %, 1 of 2 vCPU
    b:        ['running', 4096, { memCurrentBytes: 2 * GiB, cpuPct: 0, at: fresh }],    // 50 %
    c:        ['running', 8192, { memCurrentBytes: 6 * GiB, cpuPct: 10, at: fresh }],   // 75 %
    old:      ['running', 2048, { memCurrentBytes: 2 * GiB, cpuPct: 90, at: stale }],   // stale: not sampled
    poisonAt: ['running', 2048, { memCurrentBytes: 2 * GiB, cpuPct: 90, at: 'garbage' }],
    poisonMem:['running', 2048, { memCurrentBytes: 'abc', cpuPct: 'x', at: fresh }],
    future:   ['running', 2048, { memCurrentBytes: 2 * GiB, cpuPct: 90, at: new Date(Date.now() + 3600_000).toISOString() }],
    stopped:  ['stopped', 4096, {}],
  };
  for (const [name, [state, ram, res]] of Object.entries(boxes)) {
    sbx[name] = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
    await pg`UPDATE sandboxes SET ram_mb = ${ram}, cpu = 2, region = 'fr-par',
               metadata = COALESCE(metadata, '{}'::jsonb) || ${pg.json({ res })}::jsonb
             WHERE id = ${sbx[name]}`;
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_util_samples WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(Object.values(sbx))}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(Object.values(sbx))}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('the sampler records sold vs used per host; stale and poisoned VM samples count as unsampled; a bucket is written once', async () => {
  await sampleHostUtil();
  const [r] = await pg!`SELECT * FROM host_util_samples WHERE host_id = ${HOST}`;
  expect(r).toBeDefined();
  expect({
    region: r.region, pool: r.pool,
    cpu_total: r.cpu_total, cpu_allocated: r.cpu_allocated, cpu_used_pct: r.cpu_used_pct,
    ram_total_mb: Number(r.ram_total_mb), ram_allocated_mb: Number(r.ram_allocated_mb),
    mem_used_pct: r.mem_used_pct, vm_slice_mem_pct: r.vm_slice_mem_pct,
    running: r.running, stopped: r.stopped, vm_sampled: r.vm_sampled,
    vm_declared_mb: Number(r.vm_declared_mb), vm_used_mb: Number(r.vm_used_mb),
    residency_p50: r.residency_p50, residency_max: r.residency_max, vm_cpu_cores: r.vm_cpu_cores,
  }).toEqual({
    region: 'fr-par', pool: 'general',
    cpu_total: 240, cpu_allocated: 10, cpu_used_pct: 7.5,
    ram_total_mb: 393216, ram_allocated_mb: 20480,
    mem_used_pct: 12.5, vm_slice_mem_pct: 30.25,
    running: 7, stopped: 1, vm_sampled: 3,             // a, b, c; not old, poisonAt, poisonMem, future
    vm_declared_mb: 16384, vm_used_mb: 9216,          // 4+4+8 GiB declared, 1+2+6 GiB used
    residency_p50: 0.5, residency_max: 0.75,
    vm_cpu_cores: 1.2,                                // 0.5×2 + 0×2 + 0.1×2; poisoned cpuPct ignored
  });
  expect(r.residency_p90).toBeCloseTo(0.7, 6);
  expect(await sampleHostUtil()).toBe(0);
  expect(Number((await pg!`SELECT count(*)::int AS n FROM host_util_samples WHERE host_id = ${HOST}`)[0].n)).toBe(1);
});

dbTest('host-usage.json serves the pool series, the host row and the supported RAM ratio', async () => {
  const res = await app.request('/a/host-usage.json?hours=24');
  expect(res.status).toBe(200);
  const body: any = await res.json();
  expect(body.step_seconds).toBe(300);
  const host = body.hosts.find((h: any) => h.host_id === HOST);
  expect(host).toMatchObject({ pool: 'general', ram_physical_mb: 393216, ram_sold_mb: 20480, vm_used_mb: 9216, vm_declared_mb: 16384, residency: 0.563, slice_pct: 30.3, running: 7, stopped: 1, vm_sampled: 3, free_page_reporting: 'all' });
  const pool = body.pools.find((p: any) => p.pool === 'general' && p.series.length > 0);
  expect(pool).toBeDefined();
  expect(pool.summary.residency_p50).toBeGreaterThan(0);
  expect(pool.summary.slice_pct_max).toBeGreaterThanOrEqual(30.25);
  expect(typeof pool.summary.configured_ram_ratio).toBe('number');
  expect(body.thresholds.host_ram_refuse_pct).toBeGreaterThan(0);
});

dbTest('host-usage.json refuses a window outside 1..2160 hours', async () => {
  for (const h of ['0', '2161', 'x', '1.5']) {
    const res = await app.request(`/a/host-usage.json?hours=${h}`);
    expect(res.status).toBe(400);
    expect((await res.json() as any).code).toBe('invalid_request');
  }
});

dbTest('the supported RAM ratio follows config.ts: non-guest % + R × residency × 100 ≤ refuse %', async () => {
  // config.ts overcommit.ram_alloc_ratio: 7.1 % non-guest, 50 % residency, refuse at 90 → 1.66.
  expect(supportedRamRatio(7.1, 0.5, 90)).toBeCloseTo(1.658, 3);
  expect(supportedRamRatio(-3, 0.2, 90)).toBeCloseTo(4.5, 6);  // negative non-guest share clamps to 0
  expect(supportedRamRatio(95, 0.2, 90)).toBe(0);
  expect(supportedRamRatio(5, null, 90)).toBeNull();
});
