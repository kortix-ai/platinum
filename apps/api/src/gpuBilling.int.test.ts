// GPU-seconds once they have a price: what a sandbox, its organization and its member are charged under every
// billing.write_mode, by the stop flush, the minute sampler and the DELETE. The prices are
// injected: the shipped ones are 0 (gpuPricing.test.ts), where gpuMetering.int.test.ts is the behaviour. Real Postgres.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { getOrgPeriodUsage, getOrgUsage, getOrgUsageBySandbox, getOrgUsageSeries, getSandboxUsage, getUserSpendMicros, sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { mergeCapSegmentsChunk } from './billingSegmentMerge';
import { treeSpentMicros } from './sandboxBudget';
import { __resetPolicyForTest, __setPolicyForTest, K, loadConfig } from './config';
import { flushAudit } from './audit';
import { db } from './db/client';
import { billingSamplerCounters } from './billingSamplerCounters';
import { writerFenceHits } from './billingCutover';
import { closeDeletedWatermarks } from './reconciler';

const H100 = '10de:2330', UNLISTED = '10de:ffff';
/** Per GPU-hour, so an h100 is 1000 µ$ a second and any other model 250. */
const PRICES = { default: 900_000, h100: 3_600_000 };
const MODES = ['events', 'dual', 'accumulators'] as const;
let pg: ReturnType<typeof postgres>;
let ORG = '', HOST = '', TPL = '';
let saved: any[] = [];
const orgs: string[] = [];
const KEYS = [K.BILLING_ENFORCED, K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT, K.BILL_STORAGE];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, scopes: ['*'], userId: 'u_gpu' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

async function mode(m: typeof MODES[number]) {
  await pg`DELETE FROM app_config WHERE key = ANY(${KEYS})`;
  const rows: [string, unknown][] = [[K.BILLING_WRITE_MODE, m], [K.BILLING_ENFORCED, true], [K.BILL_STORAGE, true]];
  if (m === 'accumulators') rows.push([K.COMPACT_READ_FROM, new Date(0).toISOString()]);
  for (const [key, value] of rows) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, ${pg.json(value as any)}, 'gpu-billing')`;
  await loadConfig();
}
const since = () => Date.now() - 3_600_000;
/** Prices, each table in force from its instant. */
const setPrices = (...tables: [Date, Record<string, number>][]) =>
  __setPolicyForTest(K.GPU_HOUR_PRICES, tables.map(([from, table]) => ({ from: from.toISOString(), ...table })));
const EPOCH = new Date(0);
const usd = (micros: number) => micros / 1_000_000;
/** A sandbox running for 10 minutes, metered up to when it started. */
async function running(gpus: number, model: string | null = null) {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running', createdBy: 'u_gpu' });
  const from = new Date(Date.now() - 600_000);
  await pg`UPDATE sandboxes SET gpus = ${gpus}, started_at = ${from}, created_at = ${from} WHERE id = ${id}`;
  await pg`UPDATE sandboxes SET gpu_model = ${model} WHERE id = ${id}`;
  await pg`UPDATE sandbox_billing_watermark SET billed_through = ${from}, storage_billed_through = ${from} WHERE sandbox_id = ${id}`;
  return { id, from };
}
/** Moves everything settled so far a minute back, so another minute is owed. (seg_writer_at: the database refuses a watermark no segment writer moved.) */
async function owesAMinute(id: string) {
  await pg`UPDATE sandbox_billing_watermark SET seg_writer_at = clock_timestamp(), billed_through = billed_through - interval '60 seconds',
    storage_billed_through = storage_billed_through - interval '60 seconds' WHERE sandbox_id = ${id}`;
  await pg`UPDATE billing_usage_segments SET started_at = started_at - interval '60 seconds', settled_through = settled_through - interval '60 seconds',
    ended_at = ended_at - interval '60 seconds' WHERE sandbox_id = ${id}`;
  await pg`UPDATE billing_events SET ts = ts - interval '60 seconds' WHERE sandbox_id = ${id}`;
}
const sample = (id: string) => sampleUptime(undefined, { sandboxId: id });
const segments = (id: string) => pg`SELECT gpus, gpu_model AS model, gpu_price_micros::int AS price, billed_secs::int AS secs, close_reason AS why, ended_at IS NULL AS open,
    accrued_micros::float8 AS micros, (cpu_secs * cpu_price_micros + ram_gib_secs * ram_price_micros)::float8 AS other
  FROM billing_usage_segments WHERE sandbox_id = ${id} AND bill_state = 'compute' ORDER BY started_at, segment_version` as Promise<any[]>;
const events = (id: string) => pg`SELECT size_class, quantity::int AS quantity, unit_price_micros::int AS price, gpu_secs::int AS gpu_secs
  FROM billing_events WHERE sandbox_id = ${id} ORDER BY ts, size_class` as Promise<any[]>;
/** What was settled: accrued to the organization and to the member, and debited from the balance. */
async function settled() {
  const [r] = await pg`SELECT coalesce(sum(micros) FILTER (WHERE target = 'org'), 0)::float8 AS org, coalesce(sum(micros) FILTER (WHERE target = 'user'), 0)::float8 AS member,
      coalesce(sum(micros) FILTER (WHERE target = 'debit'), 0)::float8 AS debit, count(*) FILTER (WHERE target = 'debit')::int AS n
    FROM billing_settlement_outbox WHERE org_id = ${ORG}`;
  return r as unknown as { org: number; member: number; debit: number; n: number };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT * FROM app_config WHERE key = ANY(${KEYS})`;
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET gpu_total = 4, gpu_allocated = 1 WHERE id = ${HOST}`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  setPrices([EPOCH, PRICES]);
  orgs.push(ORG = await makeOrg(pg));
});
afterEach(__resetPolicyForTest);
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key = ANY(${KEYS})`;
  for (const r of saved) await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at})`;
  await loadConfig();
  await pg`DELETE FROM billing_writer_fence_hits WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ANY(${orgs}))`;
  for (const t of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ANY(${orgs})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ANY(${orgs}))`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ANY(${orgs})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  for (const o of orgs) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

for (const m of MODES) {
  for (const [gpus, model, perSecond] of [[2, H100, 1000], [1, UNLISTED, 250], [1, null, 250]] as const) {
    dbTest(`${m}: ${gpus} GPU(s) of ${model ?? 'an unknown model'} are charged on top of the rest, by the flush, the sampler and the DELETE`, async () => {
      await mode(m);
      const { id, from } = await running(gpus, model);
      await finalizeInterval({
        spec: { sandboxId: id, orgId: ORG, userId: 'u_gpu', cpu: 1, ramMb: 512, diskGb: 2 },
        endAt: new Date(from.getTime() + 300_000), computeUntil: true, terminal: false,
      });
      expect((await getSandboxUsage(ORG, id, since())).cost_breakdown_usd.gpu).toBeCloseTo(usd(300 * gpus * perSecond), 5);
      await sample(id);
      await owesAMinute(id);
      expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);

      const u = await getSandboxUsage(ORG, id, since());
      const { cpu, ram, storage, gpu } = u.cost_breakdown_usd;
      expect(u.gpu_seconds).toBeGreaterThanOrEqual(658 * gpus);
      expect(u.gpu_seconds).toBe(u.cpu_seconds * gpus);
      expect(gpu).toBeCloseTo(usd(u.gpu_seconds * perSecond), 5);
      expect(Math.min(cpu, ram, storage)).toBeGreaterThan(0);
      expect(u.cost_usd).toBeCloseTo(cpu + ram + storage + gpu, 5);

      // Every reader of spend, the limits' included, has the same number. The settlements round once each.
      const micros = u.cost_usd * 1e6;
      const near = (v: number, by = 1) => expect(Math.abs(v - micros)).toBeLessThanOrEqual(by);
      const s = await settled();
      expect(s.n).toBe(3);
      for (const v of m === 'events' ? [s.debit] : [s.org, s.member, s.debit]) near(v, 3); // events mode accrues no period
      const month = new Date(); const start = Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1);
      if (from.getTime() >= start) {
        near((await getOrgPeriodUsage(ORG, start)).total_usd * 1e6);
        near(await getUserSpendMicros(ORG, 'u_gpu', start));
      }
      near(await treeSpentMicros(ORG, id, new Date(since())));
      near((await getOrgUsage(ORG, since())).total_usd * 1e6);
      const [row] = (await getOrgUsageBySandbox(ORG, since())).by_sandbox;
      near(row.cost_usd * 1e6);
      expect([row.gpu_model, row.gpu_seconds, row.gpu_hours]).toEqual([model === H100 ? 'h100' : model, u.gpu_seconds, u.gpu_hours]);
      expect(row.gpu_cost_usd).toBeCloseTo(gpu, 5);
      expect(u.gpu_hours).toBeCloseTo(u.gpu_seconds / 3600, 4);
      const { points } = await getOrgUsageSeries(ORG, since(), 'hour');
      near(points.reduce((sum: number, p: any) => sum + p.cost_usd, 0) * 1e6, 3);
      expect(points.reduce((sum: number, p: any) => sum + p.gpu_seconds, 0)).toBeCloseTo(u.gpu_seconds, 0);
    });
  }

  dbTest(`${m}: a price change bills each side at its own price, and an unpriced side nothing`, async () => {
    await mode(m);
    const { id } = await running(2, H100);
    for (const [i, h100] of [0, 3_600_000, 7_200_000, 0].entries()) {
      setPrices([EPOCH, { default: 0, h100 }]);
      if (i) await owesAMinute(id);
      await sample(id);
    }
    const u = await getSandboxUsage(ORG, id, since());
    expect(u.gpu_seconds).toBe(u.cpu_seconds * 2);
    // 2 GPUs for about a minute at 1000 µ$ a second, and as long at 2000.
    const micros = u.cost_breakdown_usd.gpu * 1e6;
    if (m === 'events') {
      const rows = await events(id);
      expect(rows.filter((r) => r.size_class === 'gpu').map((r) => r.price)).toEqual([3_600_000, 7_200_000]);
      expect(rows.filter((r) => r.size_class === 'cpu').map((r) => r.gpu_secs === null)).toEqual([false, true, true, false]);
      expect(micros).toBeCloseTo(rows.reduce((sum, r) => sum + (r.size_class === 'gpu' ? r.quantity * r.price / 3600 : 0), 0), 0);
    } else {
      const segs = await segments(id);
      expect(segs.map((s) => [s.price, s.model, s.why, s.open])).toEqual([
        [null, H100, 'price', false], [3_600_000, H100, 'price', false], [7_200_000, H100, 'price', false], [null, H100, null, true]]);
      expect(micros).toBeCloseTo(segs.reduce((sum, s) => sum + 2 * s.secs * (s.price ?? 0) / 3600, 0), 0);
      for (const s of segs) expect(s.micros).toBeCloseTo(s.other + 2 * s.secs * (s.price ?? 0) / 3600, 3);
    }
    expect(micros).toBeGreaterThanOrEqual(2 * 59 * 3000);
  });

  for (const by of ['the sampler', 'the flush', 'the DELETE'] as const) {
    dbTest(`${m}: a price change inside one unsettled interval charges the seconds before it at the old price, by ${by}`, async () => {
      await mode(m);
      const { id, from } = await running(2, H100);
      // Free for 300 s; the second that started before the change is free too. Then 1000 µ$ a second, and 2000 from 400 s.
      const at = (secs: number) => new Date(from.getTime() + secs * 1000);
      setPrices([EPOCH, { default: 0 }], [at(300.5), { default: 0, h100: 3_600_000 }], [at(400), { default: 0, h100: 7_200_000 }]);
      if (by === 'the sampler') for (let i = 0; i < 3; i++) await sample(id);
      else if (by === 'the flush') {
        const spec = { sandboxId: id, orgId: ORG, userId: 'u_gpu', cpu: 1, ramMb: 512, diskGb: 2 };
        const r = await finalizeInterval({ spec, endAt: at(500), computeUntil: true, terminal: false });
        expect([r.billed, r.computeSecs]).toEqual([true, 500]);
      } else expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);

      const u = await getSandboxUsage(ORG, id, since());
      const secs = u.cpu_seconds;
      expect(secs).toBeGreaterThanOrEqual(by === 'the flush' ? 500 : 600);
      expect(u.gpu_seconds).toBe(2 * secs);
      const micros = 2 * (99 * 1000 + (secs - 400) * 2000);
      expect(u.cost_breakdown_usd.gpu).toBeCloseTo(usd(micros), 5);
      expect(Math.abs((await settled()).debit - u.cost_usd * 1e6)).toBeLessThanOrEqual(3);
      if (m === 'events') expect((await events(id)).filter((r) => r.size_class === 'cpu').map((r) => r.quantity)).toEqual([301, 99, secs - 400]);
      else expect((await segments(id)).map((s) => [s.price, s.secs, s.why])).toEqual([
        // A DELETE marks all it closes itself 'delete'.
        [null, 301, 'price'], [3_600_000, 99, by === 'the DELETE' ? 'delete' : 'price'], [7_200_000, secs - 400, { 'the sampler': null, 'the flush': 'stop', 'the DELETE': 'delete' }[by]]]);
    });
  }

  dbTest(`${m}: an interval longer than the arrears bound is billed up to it once, however many price changes are in it`, async () => {
    await mode(m);
    const spec = (id: string) => ({ sandboxId: id, orgId: ORG, userId: 'u_gpu', cpu: 1, ramMb: 512, diskGb: 2 });
    // 100,000 s are owed, the bound is 86,400. The changes: inside it, on it, past it, and none.
    for (const [changes, terminal, gpuMicros] of [
      [[50_000], true, 36_400 * 1000], [[50_000], false, 36_400 * 1000], [[86_000], false, 400 * 1000],
      [[50_000, 90_000, 95_000], true, 36_400 * 1000], [[90_000], true, 0], [[], true, 0],
    ] as const) {
      const { id } = await running(1, H100);
      const from = new Date(Date.now() - 100_000_000), at = (secs: number) => new Date(from.getTime() + secs * 1000);
      await pg`UPDATE sandboxes SET started_at = ${from}, created_at = ${from}, billable_since = ${from} WHERE id = ${id}`;
      await pg`UPDATE sandboxes SET gpu_model = ${H100} WHERE id = ${id}`;
      await pg`UPDATE sandbox_billing_watermark SET billed_through = ${from}, storage_billed_through = ${from} WHERE sandbox_id = ${id}`;
      setPrices([EPOCH, { default: 0 }], ...changes.map((secs, i) => [at(secs), { default: 0, h100: 3_600_000 * (i + 1) }] as [Date, Record<string, number>]));
      const before = billingSamplerCounters().forgivenSecs;
      const r = await finalizeInterval({ spec: spec(id), endAt: at(100_000), computeUntil: true, terminal });
      const u = await getSandboxUsage(ORG, id, from.getTime() - 1000);
      expect([changes, r.computeSecs, r.storageSecs, u.cpu_seconds]).toEqual([changes, 86_400, 86_400, 86_400]);
      expect(u.cost_breakdown_usd.gpu).toBeCloseTo(usd(gpuMicros), 5);
      // What is past the bound is written off once. A stop leaves the storage part to the sampler.
      expect(billingSamplerCounters().forgivenSecs - before).toBe(terminal ? 2 * 13_600 : 13_600);
      const [w] = await pg`SELECT billed_through = ${at(100_000)} AS compute, extract(epoch FROM storage_billed_through - ${from}::timestamptz)::int AS storage
        FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      expect([w.compute, w.storage]).toEqual([true, terminal ? 100_000 : 86_400]);
    }
  });

  // How the database turns a part's watermark update down: with an error, or as its billing fence does, by updating no row.
  const REFUSALS = [['second part fails', 100_000, "RAISE EXCEPTION 'refused'"], ['second part updates no row', 100_000, 'RETURN NULL'], ['first part updates no row', 50_000, 'RETURN NULL']] as const;
  for (const terminal of [true, false]) for (const [what, reaches, refuse] of REFUSALS) {
    dbTest(`${m}: a ${terminal ? 'delete' : 'stop'} whose ${what} keeps nothing, and the retry charges the whole interval once`, async () => {
      await mode(m);
      const { id } = await running(1, H100);
      const from = new Date(Date.now() - 100_000_000), at = (secs: number) => new Date(from.getTime() + secs * 1000);
      await pg`UPDATE sandboxes SET started_at = ${from}, created_at = ${from}, billable_since = ${from} WHERE id = ${id}`;
      await pg`UPDATE sandboxes SET gpu_model = ${H100} WHERE id = ${id}`;
      await pg`UPDATE sandbox_billing_watermark SET billed_through = ${from}, storage_billed_through = ${from} WHERE sandbox_id = ${id}`;
      setPrices([EPOCH, { default: 0 }], [at(50_000), { default: 0, h100: 3_600_000 }]);
      const state = async () => JSON.stringify([
        await pg`SELECT * FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`, await segments(id), await events(id), await settled(),
      ]);
      const forgiven = () => billingSamplerCounters().forgivenSecs;
      const spec = { sandboxId: id, orgId: ORG, userId: 'u_gpu', cpu: 1, ramMb: 512, diskGb: 2 };
      const flush = (tx?: any) => finalizeInterval({ spec, endAt: at(100_000), computeUntil: true, terminal, tx });
      const [owed, counted] = [await state(), forgiven()];

      const fn = `gpu_part_${id.replace(/\W/g, '').toLowerCase()}`;
      await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${refuse}; END $$;
        CREATE TRIGGER ${fn} BEFORE UPDATE ON sandbox_billing_watermark FOR EACH ROW
          WHEN (NEW.sandbox_id = '${id}' AND NEW.billed_through = '${at(reaches).toISOString()}') EXECUTE FUNCTION ${fn}()`);
      try {
        // A refused first part is a lost claim, as for any interval. A refused second part is reported.
        const refused = (tx?: any) => flush(tx).then((r) => r.billed ? 'settled' : 'nothing', () => 'failed');
        const answer = reaches === 50_000 ? 'nothing' : 'failed';
        expect(await refused()).toBe(answer);
        expect([await state(), forgiven()]).toEqual([owed, counted]);
        // A stop goes on and commits its own work: nothing of the first part may go with it.
        await db.transaction(async (tx) => { expect(await refused(tx)).toBe(answer); });
        expect([await state(), forgiven()]).toEqual([owed, counted]);
      } finally {
        await pg.unsafe(`DROP FUNCTION ${fn}() CASCADE`);
      }
      // A transaction that settles and then rolls back wrote nothing off either.
      await db.transaction(async (tx) => { expect((await flush(tx)).computeSecs).toBe(86_400); throw new Error('rolled back'); }).catch((e) => { if (e.message !== 'rolled back') throw e; });
      expect([await state(), forgiven()]).toEqual([owed, counted]);

      const r = await flush();
      const u = await getSandboxUsage(ORG, id, from.getTime() - 1000);
      expect([r.computeSecs, r.storageSecs, u.cpu_seconds]).toEqual([86_400, 86_400, 86_400]);
      expect(u.cost_breakdown_usd.gpu).toBeCloseTo(36.4, 5);
      expect(Math.abs((await settled()).debit - u.cost_usd * 1e6)).toBeLessThanOrEqual(2);
      expect(forgiven() - counted).toBe(terminal ? 2 * 13_600 : 13_600);
      expect((await flush()).computeSecs).toBe(0);
      expect(forgiven() - counted).toBe(terminal ? 2 * 13_600 : 13_600);
    });
  }

  dbTest(`${m}: after the prices go back to 0, priced time still reads at what it was charged`, async () => {
    await mode(m);
    const { id, from } = await running(2, H100);
    await sample(id);
    const priced = await getSandboxUsage(ORG, id, since());
    expect(priced.cost_breakdown_usd.gpu).toBeCloseTo(usd(priced.gpu_seconds * 1000), 5);

    setPrices([EPOCH, PRICES], [from, { default: 0 }]);
    await owesAMinute(id);
    await sample(id);
    expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);
    const u = await getSandboxUsage(ORG, id, since());
    expect(u.gpu_seconds).toBeGreaterThanOrEqual(priced.gpu_seconds + 2 * 60);
    expect(u.cost_breakdown_usd.gpu).toBeCloseTo(priced.cost_breakdown_usd.gpu, 6);
    if (m !== 'events') expect((await segments(id)).map((s) => [s.price, s.why])).toEqual([[3_600_000, 'price'], [null, 'delete']]);
    if (m !== 'accumulators') expect((await events(id)).filter((r) => r.size_class === 'gpu').map((r) => r.price)).toEqual([3_600_000]);
    const near = (v: number) => expect(Math.abs(v - u.cost_usd * 1e6)).toBeLessThanOrEqual(3);
    near((await settled()).debit);
    near(await treeSpentMicros(ORG, id, new Date(since())));
    near((await getOrgUsage(ORG, since())).total_usd * 1e6);
    near((await getOrgUsageBySandbox(ORG, since())).by_sandbox[0].cost_usd * 1e6);
    near((await getOrgUsageSeries(ORG, since(), 'hour')).points.reduce((sum: number, p: any) => sum + p.cost_usd, 0) * 1e6);
  });

  dbTest(`${m}: a GPU price changes nothing of a sandbox without GPUs`, async () => {
    await mode(m);
    const { id } = await running(0, null);
    await sample(id);
    await owesAMinute(id);
    expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);
    const u = await getSandboxUsage(ORG, id, since());
    expect([u.gpu_seconds, u.cost_breakdown_usd.gpu]).toEqual([0, 0]);
    expect((await events(id)).filter((r) => r.size_class === 'gpu' || r.gpu_secs !== null)).toEqual([]);
    for (const s of await segments(id)) {
      expect([s.gpus, s.model, s.price]).toEqual([0, null, null]);
      expect(s.micros).toBeCloseTo(s.other, 5);
    }
  });
}

dbTest('accumulators: a priced sandbox adds no row; dual keeps its rows and its segments equal', async () => {
  await mode('accumulators');
  const a = await running(1, H100);
  for (let i = 0; i < 3; i++) { if (i) await owesAMinute(a.id); await sample(a.id); }
  expect([(await events(a.id)).length, (await segments(a.id)).length]).toEqual([0, 1]);

  await mode('dual');
  const d = await running(1, H100);
  for (let i = 0; i < 3; i++) { if (i) await owesAMinute(d.id); await sample(d.id); }
  const [seg, ...more] = await segments(d.id);
  expect(more).toEqual([]);
  const micros = (await events(d.id)).filter((r) => r.size_class !== 'storage')
    .reduce((sum, r) => sum + r.quantity * r.price / (r.size_class === 'gpu' ? 3600 : 1), 0);
  expect(seg.micros).toBeCloseTo(micros, 3);
});

dbTest('a DELETE charges GPU time at the price of its own time, not of the control plane\'s clock', async () => {
  await mode('accumulators');
  const { id } = await running(1, H100);
  const [{ now }] = await pg`SELECT now() AS now`;
  setPrices([EPOCH, { default: 0 }], [new Date(now.getTime() - 4_000), { default: 0, h100: 3_600_000 }]);
  await pg`UPDATE sandbox_billing_watermark SET seg_writer_at = clock_timestamp(), billed_through = now() - interval '3.2 seconds', storage_billed_through = now() - interval '3.2 seconds' WHERE sandbox_id = ${id}`;
  setSystemTime(new Date(Date.now() - 5_000));
  try {
    expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);
  } finally { setSystemTime(); }
  expect((await segments(id)).map((s) => [s.price, s.secs, s.why])).toEqual([[3_600_000, 3, 'delete']]);
});

dbTest('several boards of one type on one host are charged at the price of its name, by the flush and the DELETE', async () => {
  await mode('accumulators');
  setPrices([EPOCH, { default: 900_000, h100: 3_600_000, '10de:2331': 7_200_000 }]);
  const { id } = await running(1, 'h100'); // what a start will stamp there
  await sample(id);
  await owesAMinute(id);
  expect((await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' })).status).toBe(200);
  expect((await segments(id)).map((s) => [s.model, s.price])).toEqual([['h100', 3_600_000]]);
});

dbTest('a sandbox that starts again on another model is charged at that model\'s price from there on', async () => {
  await mode('accumulators');
  const { id } = await running(1, UNLISTED);
  await sample(id);
  await pg`UPDATE sandboxes SET gpu_model = ${H100} WHERE id = ${id}`;
  await owesAMinute(id);
  await sample(id);
  expect((await segments(id)).map((s) => [s.model, s.price, s.why])).toEqual([[UNLISTED, 900_000, 'resize'], [H100, 3_600_000, null]]);
});

dbTest('GET /v1/sandboxes/:id/usage names the model and has the GPU hours and their cost', async () => {
  await mode('events');
  for (const [gpus, model, name] of [[2, H100, 'h100'], [1, UNLISTED, UNLISTED], [0, null, null]] as const) {
    const { id } = await running(gpus, model);
    await sample(id);
    const u = await (await app.request(`/v1/sandboxes/${id}/usage`)).json() as any;
    expect([u.gpus, u.gpu_model, u.gpu_seconds > 0, u.gpu_hours > 0, u.cost_breakdown_usd.gpu > 0]).toEqual([gpus, name, !!gpus, !!gpus, !!gpus]);
  }
});

dbTest('a merge keeps segments of different GPU prices and models apart', async () => {
  await mode('dual');
  const { id, from } = await running(1, H100);
  const parts = [[H100, 5], [H100, 5], [H100, 7], [UNLISTED, 7], [UNLISTED, null], [UNLISTED, null]] as const;
  for (const [i, [model, price]] of parts.entries()) {
    const at = new Date(from.getTime() + i * 60_000), to = new Date(at.getTime() + 60_000);
    await pg`INSERT INTO billing_usage_segments (id, sandbox_id, org_id, user_id, started_at, ended_at, period_start, bill_state, cpu, ram_mb,
        cpu_price_micros, ram_price_micros, cpu_secs, ram_gib_secs, accrued_micros, billed_secs, settle_count, settled_through, close_reason, segment_version, gpus, gpu_model, gpu_price_micros)
      VALUES (${`seg_p${i}_${id}`}, ${id}, ${ORG}, 'u_gpu', ${at}, ${to}, date_trunc('month', ${from}::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 'compute', 1, 512,
        1, 1, 60, 30, 90, 60, 1, ${to}, 'cap_next', ${i * 2}, 1, ${model}, ${price})`;
  }
  await mergeCapSegmentsChunk(pg as any, { after: id.slice(0, -1), sandboxes: 1, apply: true });
  expect((await segments(id)).map((s) => [s.model, s.price, s.secs])).toEqual([[H100, 5, 120], [H100, 7, 60], [UNLISTED, 7, 60], [UNLISTED, null, 120]]);
});

// The billing fence itself (migration 0085): with the compact-read boundary set it refuses a watermark update that writes
// no segment, which is every one in events mode, and leaves a row behind. That row has to outlive the split's rollback.
for (const changes of [[50_000], [50_000, 70_000]]) {
  dbTest(`a delete across ${changes.length} price change(s) the billing fence refuses stays owed, past the reconciler's deadline too`, async () => {
    for (const inside of [false, true]) {
      await mode('events');
      const { id } = await running(1, H100);
      const deleted = new Date(Date.now() - 25 * 3_600_000), from = new Date(deleted.getTime() - 80_000_000);
      const at = (secs: number) => new Date(from.getTime() + secs * 1000);
      await pg`UPDATE sandboxes SET started_at = ${from}, created_at = ${from}, billable_since = ${from} WHERE id = ${id}`;
      await pg`UPDATE sandboxes SET gpu_model = ${H100} WHERE id = ${id}`;
      await pg`UPDATE sandbox_billing_watermark SET billed_through = ${from}, storage_billed_through = ${from} WHERE sandbox_id = ${id}`;
      await pg`UPDATE sandboxes SET deleted_at = ${deleted} WHERE id = ${id}`;
      await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${K.COMPACT_READ_FROM}, ${pg.json(from.toISOString())}, 'gpu-billing')`;
      await loadConfig();
      setPrices([EPOCH, { default: 0 }], ...changes.map((secs) => [at(secs), { default: 0, h100: 3_600_000 }] as [Date, Record<string, number>]));
      const flush = (terminal: boolean, tx?: any) =>
        finalizeInterval({ spec: { sandboxId: id, orgId: ORG, userId: 'u_gpu', cpu: 1, ramMb: 512, diskGb: 2 }, endAt: deleted, computeUntil: true, terminal, tx });
      const hits = () => pg`SELECT terminal, write_mode, old_billed_through = ${from} AS whole, position('sandbox_billing_watermark' IN query) > 0 AS query, backend_pid > 0 AS pid
        FROM billing_writer_fence_hits WHERE sandbox_id = ${id} ORDER BY id` as Promise<any[]>;
      const mark = async () => (await pg`SELECT billed_through = ${from} AS owed, finalized_at IS NOT NULL AS closed FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`)[0];
      const hit = { write_mode: 'events', whole: true, query: true, pid: true };

      const refused = async (terminal: boolean) => inside ? db.transaction((tx) => flush(terminal, tx)) : flush(terminal);
      expect((await refused(false)).billed).toBe(false);
      expect([...await hits()]).toEqual([{ terminal: false, ...hit }]);
      expect((await refused(true)).billed).toBe(false);
      expect([...await hits()]).toEqual([{ terminal: false, ...hit }, { terminal: true, ...hit }]);
      // What refuses the accumulators cutover counts them.
      expect((await writerFenceHits(undefined, { sandboxIds: [id] })).count).toBe(2);
      await closeDeletedWatermarks();
      expect({ ...await mark() }).toEqual({ owed: true, closed: false });

      // A control plane that writes segments settles all of it: 80,000 s, the GPU from 50,000 s on.
      await pg`UPDATE app_config SET value = ${pg.json('dual')} WHERE key = ${K.BILLING_WRITE_MODE}`;
      await loadConfig();
      const r = await flush(true);
      expect([r.computeSecs, (await mark()).closed]).toEqual([80_000, true]);
      expect((await segments(id)).filter((g) => g.price > 0).reduce((n, g) => n + g.secs, 0)).toBe(30_000);
      expect((await hits()).length).toBe(2);
    }
  });
}
