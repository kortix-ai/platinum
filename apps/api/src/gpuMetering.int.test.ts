// GPU-seconds of a sandbox: in its usage under every billing.write_mode, on rows and segments that exist anyway, in no
// cost, and never folded into a record that counted another number of GPUs. Real Postgres, at the routes, the stop
// flush, the minute sampler and the segment merge.
import { afterAll, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { billingReadDb } from './billingReadDb';
import { getOrgUsageBySandbox, getSandboxUsage, sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { mergeCapSegmentsChunk } from './billingSegmentMerge';
import { K, loadConfig } from './config';
import { flushAudit } from './audit';

let pg: ReturnType<typeof postgres>;
let ORG = '', HOST = '', TPL = '';
let saved: any[] = [];
const KEYS = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, scopes: ['*'], userId: 'u_gpu' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

/** `accumulators` reads the segments; the other two still read the rows, as before a cutover. */
async function mode(m: 'events' | 'dual' | 'accumulators') {
  await pg`DELETE FROM app_config WHERE key = ANY(${KEYS})`;
  const rows: [string, unknown][] = [[K.BILLING_WRITE_MODE, m], [K.BILLING_ENFORCED, false]];
  if (m === 'accumulators') rows.push([K.COMPACT_READ_FROM, new Date(0).toISOString()]);
  for (const [key, value] of rows) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, ${pg.json(value as any)}, 'gpu-metering')`;
  await loadConfig();
}
const since = () => Date.now() - 3_600_000;
/** A sandbox running for `secs`, metered up to when it started. */
async function running(gpus: number, secs = 600) {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running', createdBy: 'u_gpu' });
  const from = new Date(Date.now() - secs * 1000);
  await pg`UPDATE sandboxes SET gpus = ${gpus}, started_at = ${from}, created_at = ${from} WHERE id = ${id}`;
  await pg`UPDATE sandbox_billing_watermark SET billed_through = ${from}, storage_billed_through = ${from} WHERE sandbox_id = ${id}`;
  return { id, from };
}
const segments = (id: string) => pg`SELECT id, gpus, billed_secs::int AS secs, close_reason AS why, ended_at IS NULL AS open FROM billing_usage_segments
  WHERE sandbox_id = ${id} AND bill_state = 'compute' ORDER BY started_at, segment_version` as Promise<any[]>;
async function openSegment(id: string, from: Date, secs: number, gpus = 0) {
  const to = new Date(from.getTime() + secs * 1000), seg = `seg_${id}`;
  await pg`INSERT INTO billing_usage_segments (id, sandbox_id, org_id, user_id, started_at, period_start, bill_state, cpu, ram_mb,
      cpu_price_micros, ram_price_micros, cpu_secs, ram_gib_secs, accrued_micros, billed_secs, settle_count, settled_through, segment_version, gpus)
    SELECT ${seg}, ${id}, ${ORG}, 'u_gpu', ${from}, date_trunc('month', ${to}::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 'compute', 1, 512,
      cpu_price_micros, ram_price_micros, ${secs}, ${secs / 2}, 0, ${secs}, 1, ${to}, 0, ${gpus}
      FROM billing_usage_segments WHERE id = ${PRICED}`;
  await pg`UPDATE sandbox_billing_watermark SET seg_writer_at = clock_timestamp(), billed_through = ${to}, storage_billed_through = ${to} WHERE sandbox_id = ${id}`;
  return seg;
}
let PRICED = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT * FROM app_config WHERE key = ANY(${KEYS})`;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET gpu_total = 4, gpu_allocated = 1 WHERE id = ${HOST}`;
});
beforeEach(async () => { if (DB_READY) await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`; });
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key = ANY(${KEYS})`;
  for (const r of saved) await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at})`;
  await loadConfig();
  for (const t of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

for (const m of ['events', 'dual', 'accumulators'] as const) {
  dbTest(`${m}: a stop flush, the minute sampler and a DELETE all record the GPUs, on no row of their own`, async () => {
    await mode(m);
    const { id, from } = await running(2);
    const cpu = await running(0);
    // The caller's spec does not name the GPUs: the settlement reads them from the sandbox.
    const spec = { orgId: ORG, userId: 'u_gpu', cpu: 1, ramMb: 512, diskGb: 2 };
    for (const s of [id, cpu.id]) {
      await finalizeInterval({ spec: { sandboxId: s, ...spec }, endAt: new Date(from.getTime() + 300_000), computeUntil: true, terminal: false });
    }
    expect((await getSandboxUsage(ORG, id, since())).gpu_seconds).toBe(600);
    await sampleUptime(undefined, { sandboxId: id });
    await sampleUptime(undefined, { sandboxId: cpu.id });
    const sampled = await getSandboxUsage(ORG, id, since());
    expect(sampled.gpu_seconds).toBeGreaterThanOrEqual(1198);
    expect(sampled.gpu_seconds).toBe(sampled.cpu_seconds * 2);

    // One more minute, which only the DELETE settles. (seg_writer_at: the database refuses a watermark no segment writer moved.)
    await pg`UPDATE sandbox_billing_watermark SET seg_writer_at = clock_timestamp(), billed_through = billed_through - interval '60 seconds' WHERE sandbox_id = ${id}`;
    await pg`UPDATE billing_usage_segments SET started_at = started_at - interval '60 seconds', settled_through = settled_through - interval '60 seconds'
             WHERE sandbox_id = ${id} AND ended_at IS NULL AND bill_state = 'compute'`;
    expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);
    const last = await getSandboxUsage(ORG, id, since());
    expect(last.gpu_seconds - sampled.gpu_seconds).toBeGreaterThanOrEqual(120);
    expect(last.gpu_seconds).toBe(last.cpu_seconds * 2);
    const c = last.cost_breakdown_usd;
    expect(last.cost_usd).toBeCloseTo(c.cpu + c.ram + c.storage + c.requests + c.residential, 5);

    const usage = (await getOrgUsageBySandbox(ORG, since())).by_sandbox;
    expect(usage.find((r: any) => r.sandbox_id === id).gpu_seconds).toBe(last.gpu_seconds);
    expect(usage.find((r: any) => r.sandbox_id === cpu.id).gpu_seconds).toBe(0);
    // As many rows as the sandbox without GPUs, plus its DELETE's; and nothing on that one's.
    const rows = async (s: string) => (await pg`SELECT size_class, gpu_secs FROM billing_events WHERE sandbox_id = ${s}`) as any[];
    expect(new Set((await rows(id)).map((r) => r.size_class))).toEqual(new Set(m === 'accumulators' ? [] : ['cpu', 'ram_gib']));
    expect((await rows(cpu.id)).every((r) => r.gpu_secs === null)).toBe(true);
    if (m !== 'events') {
      expect((await segments(id)).every((s) => s.gpus === 2)).toBe(true);
      expect((await segments(cpu.id)).every((s) => s.gpus === 0)).toBe(true);
    }
  });
}

dbTest('a segment open across the upgrade ends, and only on a sandbox with GPUs', async () => {
  await mode('dual');
  // Any metered sandbox: the prices its segments carry are the ones the next settlement compares.
  const any = await running(0);
  await sampleUptime(undefined, { sandboxId: any.id });
  PRICED = (await segments(any.id))[0].id;
  const gpu = await running(1, 600), cpu = await running(0, 600);
  const g = await openSegment(gpu.id, gpu.from, 300), c = await openSegment(cpu.id, cpu.from, 300);
  await sampleUptime(undefined, { sandboxId: gpu.id });
  await sampleUptime(undefined, { sandboxId: cpu.id });
  const gs = await segments(gpu.id);
  expect(gs.map((s) => [s.id === g, s.gpus, s.why, s.open])).toEqual([[true, 0, 'resize', false], [false, 1, null, true]]);
  expect(gs[0].secs).toBe(300);
  expect((await segments(cpu.id)).map((s) => [s.id, s.gpus, s.open])).toEqual([[c, 0, true]]);
});

dbTest('the DELETE that settles in one batch ends such a segment too', async () => {
  await mode('accumulators');
  const gpu = await running(1, 600), cpu = await running(0, 600);
  await openSegment(gpu.id, gpu.from, 300);
  await openSegment(cpu.id, cpu.from, 300);
  for (const s of [gpu, cpu]) expect((await app.request(`/v1/sandboxes/${s.id}`, { method: 'DELETE' })).status).toBe(200);
  const gs = await segments(gpu.id);
  expect(gs.map((s) => s.gpus)).toEqual([0, 1]);
  expect(gs[1].secs).toBeGreaterThanOrEqual(299);
  expect((await segments(cpu.id)).length).toBe(1);
});

dbTest('a merge keeps segments that counted different GPUs apart', async () => {
  await mode('dual');
  const { id, from } = await running(1, 600);
  for (const [i, gpus] of [0, 0, 1, 1].entries()) {
    const at = new Date(from.getTime() + i * 60_000), to = new Date(at.getTime() + 60_000);
    await pg`INSERT INTO billing_usage_segments (id, sandbox_id, org_id, user_id, started_at, ended_at, period_start, bill_state, cpu, ram_mb,
        cpu_price_micros, ram_price_micros, cpu_secs, ram_gib_secs, accrued_micros, billed_secs, settle_count, settled_through, close_reason, segment_version, gpus)
      VALUES (${`seg_m${i}_${id}`}, ${id}, ${ORG}, 'u_gpu', ${at}, ${to}, date_trunc('month', ${from}::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 'compute', 1, 512,
        1, 1, 60, 30, 90, 60, 1, ${to}, 'cap_next', ${i * 2}, ${gpus})`;
  }
  await mergeCapSegmentsChunk(pg as any, { after: id.slice(0, -1), sandboxes: 1, apply: true });
  expect((await segments(id)).map((s) => [s.gpus, s.secs])).toEqual([[0, 120], [1, 120]]);
});

for (const m of ['events', 'accumulators'] as const) {
  dbTest(`${m}: a sandbox deleted while a sampler cycle settles it keeps that interval's GPUs`, async () => {
    await mode(m);
    const { id } = await running(2);
    // A DELETE that lands once the cycle has read its candidates: it takes the row out of every later read.
    const read = billingReadDb();
    const execute = read.execute.bind(read);
    let reads = 0;
    const spy = spyOn(read, 'execute').mockImplementation((async (q: any) => {
      const out = await execute(q);
      if (reads++ === 0) await pg`UPDATE sandboxes SET deleted_at = now(), state = 'stopping' WHERE id = ${id}`;
      return out;
    }) as any);
    try { await sampleUptime(undefined, { sandboxId: id }); } finally { spy.mockRestore(); }
    const u = await getSandboxUsage(ORG, id, since());
    expect(u.cpu_seconds).toBeGreaterThanOrEqual(599);
    expect(u.gpu_seconds).toBe(u.cpu_seconds * 2);
  });

  dbTest(`${m}: GPU usage outlives the sandbox's row, as its CPU usage does`, async () => {
    await mode(m);
    const { id } = await running(2);
    await sampleUptime(undefined, { sandboxId: id });
    const before = await getSandboxUsage(ORG, id, since());
    expect(before.gpu_seconds).toBeGreaterThanOrEqual(1198);
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    const after = await getSandboxUsage(ORG, id, since());
    expect([after.gpu_seconds, after.cpu_seconds]).toEqual([before.gpu_seconds, before.cpu_seconds]);
    const row = (await getOrgUsageBySandbox(ORG, since())).by_sandbox.find((r: any) => r.sandbox_id === id);
    expect([row.gpu_seconds, row.cost_usd]).toEqual([before.gpu_seconds, before.cost_usd]);
  });
}
