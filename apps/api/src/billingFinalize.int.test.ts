// Real-Postgres proof for the fenced metering watermark.
//
// These are the two bugs this file exists to keep dead:
//
//   1. OVER-BILL ON DELETE. The delete handler wrote state='stopping' and only
//      then ran the flush, which re-read state itself, saw a compute state, and
//      billed to now(). A 2vCPU/2GB box stopped for 30 days and then deleted was
//      charged ~$72 of cpu+ram for 30 days of sitting still.
//   2. DOUBLE-BILL UNDER CONCURRENCY. The anchor was MAX(billing_events.ts), read
//      in one statement and written in another, so two billers (two samplers
//      during a failover, or a sampler racing a stop/delete flush) both read the
//      same anchor and both billed the same seconds. A UNIQUE on
//      (sandbox_id, ts, size_class) does NOT catch it: each biller stamps its own
//      now(), so the rows are distinct and both insert cleanly.
//
// Everything here is scoped to fixture sandbox ids: the local dev CP shares this
// database and runs its own sampler, so absolute table counts are never safe. No
// test sleeps for real time; intervals are created by backdating the watermark.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { finalizeInterval, ensureWatermark } from './billingFinalize';
import { sampleUptime } from './billing';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];

// makeSandbox seeds cpu=1, ram_mb=512, disk_gb=2.
const CPU = 1;

async function seed(opts: { state?: string; watermarkSecsAgo?: number; stoppedSecsAgo?: number } = {}) {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: opts.state ?? 'running' });
  SBX.push(id);
  // Anchor every seeded timestamp to the CALLER'S clock, not the database's.
  //
  // These tests assert "at least N seconds were billed" by seeding a watermark N
  // seconds back and then calling finalizeInterval with `endAt: new Date()`.
  // Seeding with the database's now() compares two DIFFERENT clocks: Postgres
  // runs in a container whose clock can sit a fraction ahead of the host's, so
  // the elapsed interval came out a hair under N and the integer truncation in
  // the billing maths turned 90 into 89 — a flake that failed 1-4 assertions on
  // roughly half of full-suite runs, on main as well as here.
  //
  // Deriving the watermark from Date.now() makes it the same clock endAt is read
  // from, so elapsed is >= N by construction (endAt is sampled strictly later).
  // No assertion had to be loosened to accommodate skew that is not the
  // behaviour under test.
  const nowMs = Date.now();
  if (opts.watermarkSecsAgo != null) {
    const at = new Date(nowMs - opts.watermarkSecsAgo * 1000);
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = ${at}, storage_billed_through = ${at}
               WHERE sandbox_id = ${id}`;
  }
  if (opts.stoppedSecsAgo != null) {
    await pg!`UPDATE sandboxes SET stopped_at = ${new Date(nowMs - opts.stoppedSecsAgo * 1000)} WHERE id = ${id}`;
  }
  // started_at old enough that the compute clamp never truncates our interval.
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  return id;
}

const spec = (id: string) => ({ sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 512, diskGb: 2 });

async function cpuSecs(id: string): Promise<number> {
  const r = await pg!`SELECT COALESCE(SUM(quantity), 0)::bigint AS q FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'cpu'`;
  return Number(r[0].q);
}

async function watermark(id: string) {
  const r = await pg!`SELECT billed_through, finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return r[0] ?? null;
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

// ── 1. the delete over-bill ───────────────────────────────────────────────

dbTest('a box stopped 30 days ago and then deleted bills NOTHING for the idle gap', async () => {
  // Watermark 30 days back (nothing billed since), stopped 30 days back too.
  const id = await seed({ state: 'stopped', watermarkSecsAgo: 30 * 86400, stoppedSecsAgo: 30 * 86400 });
  // Exactly how the DELETE handler calls it: the pre-transition facts are passed
  // in, never re-read. A stopped box ends its interval at stopped_at.
  const stoppedAt = new Date(Date.now() - 30 * 86400 * 1000);
  const res = await finalizeInterval({ spec: spec(id), endAt: stoppedAt, computeUntil: false, terminal: true });
  // The interval ends at stopped_at, which equals the watermark, so zero seconds.
  // The old code billed 2_592_000 cpu-seconds here.
  expect(res.computeSecs).toBe(0);
  expect(await cpuSecs(id)).toBe(0);
  const wm = await watermark(id);
  expect(wm.finalized_at).not.toBeNull();
});

dbTest('a RUNNING box deleted bills only the un-sampled remainder, capped', async () => {
  const id = await seed({ state: 'running', watermarkSecsAgo: 90 });
  const res = await finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: true });
  expect(res.computeSecs).toBeGreaterThanOrEqual(90);
  expect(res.computeSecs).toBeLessThan(120);
  expect(await cpuSecs(id)).toBeGreaterThanOrEqual(90 * CPU);
});

dbTest('a non-running box with NO stopped_at bills nothing rather than inventing now()', async () => {
  // This is the exact shape that produced the original unbounded over-bill: the
  // old flush fell back to Date.now() and charged the whole idle gap.
  const id = await seed({ state: 'stopped', watermarkSecsAgo: 7 * 86400 });
  await pg!`UPDATE sandboxes SET stopped_at = NULL WHERE id = ${id}`;
  // No honest interval end exists, so the handler passes the epoch rather than
  // inventing now(). That is the whole point: bill nothing instead of the gap.
  const res = await finalizeInterval({ spec: spec(id), endAt: new Date(0), computeUntil: false, terminal: true });
  expect(res.billed).toBe(false);
  expect(await cpuSecs(id)).toBe(0);
});

// ── 2. the concurrency fence ──────────────────────────────────────────────

dbTest('two concurrent terminal flushes bill the interval EXACTLY once', async () => {
  const id = await seed({ state: 'running', watermarkSecsAgo: 300 });
  const [a, b] = await Promise.all([
    finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: true }),
    finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: true }),
  ]);
  // Exactly one wins; the loser writes nothing at all.
  expect([a.billed, b.billed].filter(Boolean).length).toBe(1);
  const secs = await cpuSecs(id);
  expect(secs).toBeGreaterThanOrEqual(300 * CPU);
  expect(secs).toBeLessThan(360 * CPU);   // NOT ~600: no double-bill
});

dbTest('a flush racing the sampler does not double-bill the same seconds', async () => {
  const id = await seed({ state: 'running', watermarkSecsAgo: 240 });
  await Promise.all([
    sampleUptime(),
    finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: false }),
  ]);
  const secs = await cpuSecs(id);
  // One of the two claimed [watermark -> now]; the other lost the CAS. Either way
  // the total is ONE interval, never the sum of both.
  expect(secs).toBeGreaterThanOrEqual(240 * CPU);
  expect(secs).toBeLessThan(320 * CPU);
});

dbTest('once finalized, no later sampler cycle can bill the sandbox again', async () => {
  const id = await seed({ state: 'running', watermarkSecsAgo: 120 });
  await finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: true });
  const after = await cpuSecs(id);
  // Sandbox is still state='running' in the row, so the sampler would happily pick
  // it up if finalized_at were not excluded by the JOIN.
  await sampleUptime();
  expect(await cpuSecs(id)).toBe(after);
});

// ── 3. the stop residual ──────────────────────────────────────────────────

dbTest('stopping flushes the residual since the last sample (previously lost revenue)', async () => {
  // 50s of real running time that no 60s tick ever covered. The old code dropped
  // it entirely, so a stop/start loop just under the tick billed ~$0.
  const id = await seed({ state: 'running', watermarkSecsAgo: 50 });
  const res = await finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: false });
  expect(res.computeSecs).toBeGreaterThanOrEqual(50);
  expect(await cpuSecs(id)).toBeGreaterThanOrEqual(50 * CPU);
  // Non-terminal, so the sandbox remains billable afterwards.
  const wm = await watermark(id);
  expect(wm.finalized_at).toBeNull();
});

dbTest('the watermark advances monotonically, so a stale endAt cannot rewind it', async () => {
  const id = await seed({ state: 'running', watermarkSecsAgo: 100 });
  await finalizeInterval({ spec: spec(id), endAt: new Date(), computeUntil: true, terminal: false });
  const before = (await watermark(id)).billed_through;
  // A late/duplicated flush carrying an OLD end instant must not move it back.
  await finalizeInterval({ spec: spec(id), endAt: new Date(Date.now() - 600_000), computeUntil: true, terminal: false });
  expect(new Date((await watermark(id)).billed_through).getTime())
    .toBeGreaterThanOrEqual(new Date(before).getTime());
});

dbTest('ensureWatermark is idempotent and never rewinds an existing anchor', async () => {
  const id = await seed({ state: 'running', watermarkSecsAgo: 100 });
  const before = (await watermark(id)).billed_through;
  await ensureWatermark(id, new Date());
  expect(new Date((await watermark(id)).billed_through).getTime())
    .toBe(new Date(before).getTime());
});
