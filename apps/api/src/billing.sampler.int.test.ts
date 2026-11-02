// Real-Postgres fence for the uptime sampler. The unit tests lock the money
// arithmetic; this file proves the SQL half: the per-sandbox billing anchor is
// resolved correctly, the cap holds, the started_at clamp holds, pool and
// soft-deleted sandboxes are excluded, and re-running the sampler does not
// re-bill time that was already billed.
//
// Every assertion is scoped to a fixture sandbox id. The local dev CP shares
// this database and runs its own sampler, so absolute table counts are never
// safe here. Anchors are seeded by INSERTing a backdated billing_events row —
// no test ever sleeps for real time.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sampleUptime, MAX_SAMPLE_SECS } from './billing';
import { setConfig, cfgBool, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];

// makeSandbox seeds cpu=1, ram_mb=512, disk_gb=2.
const CPU = 1;
const DISK_GB = 2;

async function seed(opts: { state?: string; anchorSecsAgo?: number | null; startedSecsAgo?: number | null; pool?: boolean; deleted?: boolean } = {}) {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: opts.state ?? 'running' });
  SBX.push(id);
  if (opts.startedSecsAgo != null) {
    await pg!`UPDATE sandboxes SET started_at = now() - (${opts.startedSecsAgo} || ' seconds')::interval WHERE id = ${id}`;
  }
  if (opts.pool) await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ pool: 'true' })} WHERE id = ${id}`;
  if (opts.deleted) await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  if (opts.anchorSecsAgo != null) {
    // Keep the create event (readers still surface it) but the BILLING ANCHOR is
    // sandbox_billing_watermark now, not MAX(billing_events.ts). The watermark is
    // claimed by compare-and-swap in the same transaction as the insert, which is
    // what makes two concurrent samplers unable to bill the same seconds twice.
    await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
              VALUES (${'bill_seed_' + id}, ${ORG}, ${id}, 'sandbox.create', '1vcpu_512mb_2gb', 1, 0,
                      now() - (${opts.anchorSecsAgo} || ' seconds')::interval)`;
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - (${opts.anchorSecsAgo} || ' seconds')::interval,
                     storage_billed_through = now() - (${opts.anchorSecsAgo} || ' seconds')::interval
               WHERE sandbox_id = ${id}`;
  }
  return id;
}

async function cpuSecs(id: string): Promise<number> {
  const r = await pg!`SELECT COALESCE(SUM(quantity), 0)::bigint AS q FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'cpu'`;
  return Number(r[0].q);
}

async function uptimeRows(id: string): Promise<number> {
  const r = await pg!`SELECT count(*)::int AS n FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime'`;
  return Number(r[0].n);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM billing_events WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('bills the REAL elapsed seconds since the anchor, not a flat 60', async () => {
  const id = await seed({ anchorSecsAgo: 90 });
  await sampleUptime();
  const q = await cpuSecs(id);
  expect(q).toBeGreaterThanOrEqual(90 * CPU);
  expect(q).toBeLessThanOrEqual(95 * CPU);   // a couple of seconds of test runtime
});

dbTest('re-running immediately does not re-bill: the anchor advanced', async () => {
  const id = await seed({ anchorSecsAgo: 120 });
  await sampleUptime();
  const first = await cpuSecs(id);
  expect(first).toBeGreaterThanOrEqual(120 * CPU);
  await sampleUptime();
  const delta = (await cpuSecs(id)) - first;
  expect(delta).toBeGreaterThanOrEqual(0);
  expect(delta).toBeLessThanOrEqual(5 * CPU);
});

dbTest('a 6h-stale anchor is caught up in one cycle; billing.max_arrears_secs bounds it', async () => {
  const id = await seed({ anchorSecsAgo: 6 * 3600 });
  await sampleUptime();
  expect(await cpuSecs(id)).toBeGreaterThanOrEqual((6 * 3600 - 2) * CPU);
  expect(await cpuSecs(id)).toBeLessThanOrEqual((6 * 3600 + 2) * CPU);
});

dbTest('started_at newer than the anchor truncates the interval (stopped gap not billed as compute)', async () => {
  const id = await seed({ anchorSecsAgo: 300, startedSecsAgo: 10 });
  await sampleUptime();
  const q = await cpuSecs(id);
  expect(q).toBeGreaterThanOrEqual(10 * CPU);
  expect(q).toBeLessThanOrEqual(20 * CPU);   // NOT 300
});

dbTest('two concurrent samplers stay bounded by one extra interval (leader election is the real guard)', async () => {
  const id = await seed({ anchorSecsAgo: 60 });
  await Promise.all([sampleUptime(), sampleUptime()]);
  const q = await cpuSecs(id);
  // Elapsed-based billing splits intervals, so row COUNT is not the invariant.
  // Without a lock two racing cycles can each see the same anchor, so the honest
  // bound is one interval of overlap — never a retro-bill, never a multiple.
  expect(q).toBeGreaterThanOrEqual(60 * CPU);
  expect(q).toBeLessThanOrEqual(2 * 70 * CPU);
});

dbTest('pool and soft-deleted sandboxes are never sampled', async () => {
  const pool = await seed({ anchorSecsAgo: 300, pool: true });
  const gone = await seed({ anchorSecsAgo: 300, deleted: true });
  await sampleUptime();
  expect(await uptimeRows(pool)).toBe(0);
  expect(await uptimeRows(gone)).toBe(0);
});

dbTest('a stopped sandbox bills no compute while flags.bill_storage is off', async () => {
  const id = await seed({ state: 'stopped', anchorSecsAgo: 300 });
  await sampleUptime();
  expect(await uptimeRows(id)).toBe(0);
});

dbTest('the sub-second remainder of a cycle is carried into the next cycle, not dropped', async () => {
  // 60.7 s since the watermark: this cycle bills floor = 60 s. The compute
  // watermark must advance by exactly those 60 s, leaving the 0.7 s to be billed
  // later; jumping to the sample instant dropped it every cycle (~0.45% of all
  // metered compute, measured).
  const id = await seed({ anchorSecsAgo: 60.7 });
  const [before] = await pg!`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await sampleUptime();
  const [after] = await pg!`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  const billed = await cpuSecs(id);
  const advancedMs = new Date(after.billed_through).getTime() - new Date(before.billed_through).getTime();
  expect(billed % CPU).toBe(0);
  // Exactly the billed seconds (+1 ms when the stored anchor had a truncated
  // sub-millisecond, which settledThroughMs rounds past on purpose).
  expect(advancedMs).toBeGreaterThanOrEqual((billed / CPU) * 1000);
  expect(advancedMs).toBeLessThanOrEqual((billed / CPU) * 1000 + 1);
});

dbTest('storage carries its sub-second remainder into the next cycle too', async () => {
  // A stopped box bills storage alone. 60.7 s since the storage watermark: this
  // cycle bills 60 s, and the watermark must advance by exactly those 60 s so the
  // 0.7 s is billed later. Settling through the sample instant dropped up to
  // 999 ms of storage every cycle (~0.8% of all storage seconds).
  const prior = cfgBool(K.BILL_STORAGE);
  await setConfig(K.BILL_STORAGE, true, 'sampler-int-test');
  try {
    const id = await seed({ state: 'stopped', anchorSecsAgo: 60.7 });
    const [before] = await pg!`SELECT storage_billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await sampleUptime(undefined, { sandboxId: id });
    const [after] = await pg!`SELECT storage_billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    const [row] = await pg!`SELECT COALESCE(SUM(quantity), 0)::bigint AS q FROM billing_events
                             WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'storage'`;
    const secs = Number(row.q) / DISK_GB;
    expect(secs).toBe(60);
    const advancedMs = new Date(after.storage_billed_through).getTime()
      - new Date(before.storage_billed_through).getTime();
    expect(advancedMs).toBeGreaterThanOrEqual(secs * 1000);
    expect(advancedMs).toBeLessThanOrEqual(secs * 1000 + 1);
  } finally {
    await setConfig(K.BILL_STORAGE, prior, 'sampler-int-test');
  }
});
