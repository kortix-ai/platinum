// TIME SPENT PARKED IS NOT BILLED LATER.
//
// The sampler bills running / stopping (compute + storage) and stopped
// (storage). A sandbox parked anywhere else — failed-start, archived,
// migrating — is skipped, so its watermark freezes. Before billable_since,
// settlement caught the whole parked span up once the sandbox came back
// (bounded only by billing.max_arrears_secs): prod billed a sandbox storage for
// ~17 h it spent in failed-start, and paged billing_unsettled_age while it did.
//
// trg_sandbox_billable_since stamps the instant a sandbox leaves a non-billed
// state; the sampler and the stop/delete/resize flush floor both bases there.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval, type Spec } from './billingFinalize';
import { segmentInvariants } from './billingReconcile';
import { readBillingHealth, resetBillingHealthCache } from './billingHealth';
import { db } from './db/client';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';

const ACTOR = 'billingParkedGap.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.CPU_PRICE, K.RAM_PRICE,
                  K.STORAGE_PRICE, K.BILL_STORAGE, K.BILLING_ENFORCED, 'billing.max_arrears_secs'] as const;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  // dual: rows (quantities) AND segments (the accumulators representation) are
  // both written, so one run proves both; enforcement off so no money moves.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  __setPolicyForTest(K.CPU_PRICE, 9);
  __setPolicyForTest(K.RAM_PRICE, 3);
  __setPolicyForTest(K.STORAGE_PRICE, 72);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 86_400);
  await loadConfig();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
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

/** A sandbox whose BOTH watermarks sit `behindSecs` in the past, in `state`. */
async function seed(state: string, behindSecs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET cpu = 1, ram_mb = 1024, disk_gb = 10,
                                 started_at = now() - interval '30 days' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

const billableSince = async (id: string) =>
  (await pg!`SELECT billable_since FROM sandboxes WHERE id = ${id}`)[0].billable_since as Date | null;

/** Wall-clock storage seconds billed: disk 10 GiB, so GiB-seconds / 10. */
async function storageSecs(id: string): Promise<number> {
  const r = await pg!`SELECT COALESCE(SUM(quantity), 0)::float8 AS q FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'storage'`;
  return Number(r[0].q) / 10;
}

// ── the trigger ────────────────────────────────────────────────────────────

dbTest('leaving a non-billed state stamps billable_since; moving between billed states does not', async () => {
  const id = await seed('failed-start', 0);
  expect(await billableSince(id)).toBeNull();

  await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${id}`;
  const first = await billableSince(id);
  expect(first, 'failed-start -> starting must stamp').not.toBeNull();

  // starting is not billed either, so reaching running stamps again (later).
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  const second = await billableSince(id);
  expect(second!.getTime()).toBeGreaterThanOrEqual(first!.getTime());

  // Between billed states, and a same-state write: untouched.
  await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  expect((await billableSince(id))!.getTime()).toBe(second!.getTime());

  // The raw-SQL CASE shape the reconciler uses fires the trigger too.
  await pg!`UPDATE sandboxes SET state = 'archived' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = CASE WHEN id = ${id} THEN 'stopped' ELSE state END WHERE id = ${id}`;
  expect((await billableSince(id))!.getTime()).toBeGreaterThanOrEqual(second!.getTime());
});

// ── the sampler ────────────────────────────────────────────────────────────

dbTest('a sandbox back from 17 h in failed-start is billed from its return, not for the gap', async () => {
  const id = await seed('failed-start', 17 * 3600);
  await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  // Pretend it came back two minutes ago.
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '120 seconds' WHERE id = ${id}`;

  await sampleUptime(undefined, { sandboxId: id });

  const billed = await storageSecs(id);
  expect(billed, 'storage for the parked 17 h must not be billed').toBeLessThanOrEqual(125);
  expect(billed).toBeGreaterThanOrEqual(115);
  const [w] = await pg!`SELECT EXTRACT(EPOCH FROM now() - storage_billed_through)::float8 AS s,
                               EXTRACT(EPOCH FROM now() - billed_through)::float8 AS c
                          FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(Number(w.s), 'the storage watermark is current, so nothing is left to catch up').toBeLessThan(5);
  expect(Number(w.c)).toBeLessThan(5);

  // A second cycle bills only the few seconds since: no deferred remainder.
  await sampleUptime(undefined, { sandboxId: id });
  expect(await storageSecs(id)).toBeLessThanOrEqual(billed + 5);
});

dbTest('without a stamp the sampler still catches up an ordinary backlog (the clamp is unchanged)', async () => {
  const id = await seed('running', 3600);
  await sampleUptime(undefined, { sandboxId: id });
  // No parked state: this is a genuine settlement lag, billed 900 s per cycle.
  expect(await storageSecs(id)).toBe(900);
});

dbTest('a stopped sandbox keeps paying storage every cycle', async () => {
  const id = await seed('stopped', 300);
  await sampleUptime(undefined, { sandboxId: id });
  const s = await storageSecs(id);
  expect(s).toBeGreaterThanOrEqual(295);
  expect(s).toBeLessThanOrEqual(305);
});

dbTest('archived then unarchived: the archived span is not billed', async () => {
  const id = await seed('stopped', 10 * 3600);
  await pg!`UPDATE sandboxes SET state = 'archiving' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'archived' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'unarchiving' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '60 seconds' WHERE id = ${id}`;
  await sampleUptime(undefined, { sandboxId: id });
  expect(await storageSecs(id)).toBeLessThanOrEqual(65);
});

// ── the flush ──────────────────────────────────────────────────────────────

dbTest('a storage-only flush on a box back from failed-start (the /resize shape) bills nothing parked', async () => {
  const id = await seed('failed-start', 17 * 3600);
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '30 seconds' WHERE id = ${id}`;
  const spec: Spec = { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 };
  await finalizeInterval({ spec, endAt: new Date(), computeUntil: false, terminal: false });
  expect(await storageSecs(id)).toBeLessThanOrEqual(35);
});

dbTest('a terminal flush after returning from a parked state bills only since the return', async () => {
  const id = await seed('failed-start', 5 * 3600);
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  await pg!`UPDATE sandboxes SET billable_since = now() - interval '45 seconds' WHERE id = ${id}`;
  const spec: Spec = { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 };
  await finalizeInterval({ spec, endAt: new Date(), computeUntil: true, terminal: true });
  const cpu = await pg!`SELECT COALESCE(SUM(quantity), 0)::float8 AS q FROM billing_events
                          WHERE sandbox_id = ${id} AND size_class = 'cpu'`;
  expect(Number(cpu[0].q)).toBeLessThanOrEqual(50);
  expect(await storageSecs(id)).toBeLessThanOrEqual(50);
});

// ── the representations stay coherent ─────────────────────────────────────

dbTest('segments stay invariant across a park and return', async () => {
  const inv = await segmentInvariants(db as any);
  expect(inv.invariants).toEqual([]);
});

dbTest('the oldest-unsettled gauges do not report a just-returned sandbox as a backlog', async () => {
  const id = await seed('failed-start', 20 * 3600);
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  // Stamped by the trigger just now; not yet sampled.
  resetBillingHealthCache();
  const h = await readBillingHealth(db);
  expect(Number(h.oldest_unsettled_storage_s ?? 0)).toBeLessThan(20 * 3600);
  expect(Number(h.oldest_unsettled_compute_s ?? 0)).toBeLessThan(20 * 3600);
  await pg!`UPDATE sandbox_billing_watermark SET finalized_at = now() WHERE sandbox_id = ${id}`;
});
