// A SANDBOX THAT FELL BEHIND IS CAUGHT UP IN ONE SETTLEMENT, NOT 15 MIN AT A TIME.
//
// Prod 2026-10-28: the sampler fell ~20 h behind on the whole fleet. Each
// settlement billed at most MAX_SAMPLE_SECS (900 s), so a cycle retired 15 min
// of debt per sandbox — and with every archived box due every cycle, a cycle
// took ~12 min, so the backlog drained at ~1.3x wall-clock and would have
// crossed billing.max_arrears_secs before it cleared. Worse, every stop /
// archive / delete flush billed 900 s and WROTE OFF the rest (54,000 s per
// archived box in the logs), though the debt was well inside the arrears bound.
//
// max_arrears_secs is the one bound on debt; a single settlement now covers
// everything inside it.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { billingSamplerCounters } from './billingSamplerCounters';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';

const ACTOR = 'billingCatchUp.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.BILL_STORAGE,
                  K.BILLING_ENFORCED, 'billing.max_arrears_secs'] as const;
const H = 3600;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 24 * H);
  await loadConfig();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (HOST) await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

/** A 1 vCPU / 10 GiB sandbox in `state` whose watermarks sit `behindSecs` back. */
async function seed(state: string, behindSecs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET cpu = 1, ram_mb = 1024, disk_gb = 10, billable_since = NULL,
                                 started_at = now() - interval '30 days' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

/** Seconds each watermark still lags now(). */
async function lag(id: string): Promise<{ compute: number; storage: number }> {
  const [r] = await pg!`SELECT EXTRACT(EPOCH FROM now() - billed_through)::float8 AS c,
                               EXTRACT(EPOCH FROM now() - storage_billed_through)::float8 AS s
                          FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return { compute: Number(r.c), storage: Number(r.s) };
}

/** Wall-clock seconds billed per resource (cpu: 1 vCPU; storage: 10 GiB). */
async function billed(id: string): Promise<{ cpu: number; storage: number }> {
  const r = await pg!`SELECT size_class, SUM(quantity)::float8 AS q FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' GROUP BY 1`;
  const q = (c: string) => Number(r.find((x: any) => x.size_class === c)?.q ?? 0);
  return { cpu: q('cpu'), storage: q('storage') / 10 };
}

const forgiven = () => billingSamplerCounters().forgivenSecs ?? 0;

dbTest('the sampler settles a sandbox 6 h behind in one cycle', async () => {
  const id = await seed('running', 6 * H);
  await sampleUptime(undefined, { sandboxId: id });

  const l = await lag(id);
  expect(l.compute, 'compute watermark must be current after one cycle').toBeLessThan(5);
  expect(l.storage, 'storage watermark must be current after one cycle').toBeLessThan(5);
  const b = await billed(id);
  expect(b.cpu).toBeGreaterThanOrEqual(6 * H - 2);
  expect(b.storage).toBeGreaterThanOrEqual(6 * H - 2);
});

dbTest('a terminal flush 6 h behind bills all of it and writes nothing off', async () => {
  const id = await seed('running', 6 * H);
  const before = forgiven();
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
    endAt: new Date(), computeUntil: true, terminal: true,
  });
  expect(res.computeSecs).toBeGreaterThanOrEqual(6 * H - 2);
  expect(res.storageSecs).toBeGreaterThanOrEqual(6 * H - 2);
  expect(forgiven() - before, 'nothing inside max_arrears_secs may be written off').toBe(0);
});

dbTest('an archive flush 6 h behind bills all of its stopped storage', async () => {
  const id = await seed('stopped', 6 * H);
  const before = forgiven();
  const res = await finalizeInterval({
    spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
    endAt: new Date(), computeUntil: false, terminal: false, archive: true,
  });
  expect(res.storageSecs).toBeGreaterThanOrEqual(6 * H - 2);
  expect(forgiven() - before).toBe(0);
});

dbTest('max_arrears_secs still bounds the debt: 30 h behind bills 24 h and forgives 6 h', async () => {
  const id = await seed('running', 30 * H);
  const before = forgiven();
  await sampleUptime(undefined, { sandboxId: id });
  const b = await billed(id);
  expect(b.cpu).toBeGreaterThanOrEqual(24 * H - 2);
  expect(b.cpu).toBeLessThanOrEqual(24 * H + 2);
  expect(forgiven() - before).toBeGreaterThanOrEqual(6 * H * 2 - 4); // compute + storage
  expect((await lag(id)).compute).toBeLessThan(5);
});
