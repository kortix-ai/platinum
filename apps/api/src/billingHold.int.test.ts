// A starting browser's sandbox is not billed until the browser is handed out (billingHold.ts):
// the sampler skips it while it is held, its hand-out starts billing at that instant, and a create
// that never hands it out bills nothing of its start (Dev 2026-12-06: each of 7 failed creates billed
// its sandbox about 22 s). Real Postgres, the real sampler and the real terminal flush.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import { forfeitUnbilled, startBilling } from './billingHold';

const ACTOR = 'billingHold.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.BILL_STORAGE,
                  K.BILLING_ENFORCED, 'billing.max_arrears_secs'] as const;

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
  __setPolicyForTest(K.MAX_ARREARS_SECS, 24 * 3600);
  // Production has a compact-read boundary. Keep the real writer fence
  // armed for hand-outs and forfeits, including dual-mode event assertions.
  await pg`INSERT INTO app_config (key, value, updated_by)
           VALUES (${K.COMPACT_READ_FROM}, ${pg.json('2026-01-01T00:00:00Z')}, ${ACTOR})`;
  await loadConfig();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_writer_fence_hits WHERE sandbox_id = ${id}`;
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

/** A running 1 vCPU sandbox whose billing started `sinceSecs` ago (its create), held or not. */
async function seed(sinceSecs: number, held: boolean): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET cpu = 1, ram_mb = 1024, disk_gb = 10, billable_since = NULL,
                                 started_at = now() - (${sinceSecs} || ' seconds')::interval WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${sinceSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${sinceSecs} || ' seconds')::interval, held = ${held ? true : null}
             WHERE sandbox_id = ${id}`;
  return id;
}
const cpuSecs = async (id: string) => Number((await pg!`SELECT COALESCE(SUM(quantity), 0)::float8 AS q FROM billing_events
  WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'cpu'`)[0].q);
const heldNow = async (id: string) => !!(await pg!`SELECT 1 FROM sandbox_billing_watermark WHERE sandbox_id = ${id} AND held IS TRUE`).length;
const terminalFlush = (id: string) => finalizeInterval({
  spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 1024, diskGb: 10 },
  endAt: new Date(), computeUntil: true, terminal: true,
});

dbTest('a held sandbox is never sampled; one not held is, from its create', async () => {
  const held = await seed(300, true);
  const plain = await seed(300, false);
  await sampleUptime(undefined, { sandboxId: held });
  await sampleUptime(undefined, { sandboxId: plain });
  expect(await cpuSecs(held)).toBe(0);
  expect(await cpuSecs(plain)).toBeGreaterThanOrEqual(298);
});

dbTest('a create that never hands its browser out bills nothing: the terminal flush after the forfeit bills 0 s', async () => {
  // The control: a create that ran 300 s and then failed, deleted without the forfeit, bills all 300 s.
  const before = await seed(300, true);
  expect((await terminalFlush(before)).computeSecs).toBeGreaterThanOrEqual(298);
  const failed = await seed(300, true);
  expect(await forfeitUnbilled(failed)).toBe(true);
  const flush = await terminalFlush(failed);
  expect(flush.computeSecs).toBe(0);
  expect(flush.micros).toBe(0);
  expect(await cpuSecs(failed)).toBe(0);
});

dbTest('a browser handed out is billed from its hand-out on, by the sampler and the terminal flush, as any sandbox', async () => {
  const id = await seed(300, true);
  // Handed out 60 s ago, after a 240 s start that is never billed.
  const handedOut = new Date(Date.now() - 60_000);
  expect(await startBilling(id, handedOut)).toBe(true);
  expect(await heldNow(id)).toBe(false);
  await sampleUptime(undefined, { sandboxId: id });
  const sampled = await cpuSecs(id);
  expect(sampled).toBeGreaterThanOrEqual(58);
  expect(sampled).toBeLessThanOrEqual(65);
  // Lifted once: a second call changes nothing, and the forfeit no longer applies to it.
  expect(await startBilling(id, new Date())).toBe(false);
  expect(await forfeitUnbilled(id)).toBe(false);
});

dbTest('the forfeit and the start never touch a sandbox that is not held, and never move a watermark back', async () => {
  const plain = await seed(300, false);
  expect(await forfeitUnbilled(plain)).toBe(false);
  expect(await startBilling(plain, new Date())).toBe(false);
  expect((await terminalFlush(plain)).computeSecs).toBeGreaterThanOrEqual(298);
  // A hand-out instant older than the watermark leaves the watermark where it is.
  const held = await seed(10, true);
  const [w0] = await pg!`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${held}`;
  expect(await startBilling(held, new Date(Date.now() - 3_600_000))).toBe(true);
  const [w1] = await pg!`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${held}`;
  expect(new Date(w1.billed_through).getTime()).toBe(new Date(w0.billed_through).getTime());
});
