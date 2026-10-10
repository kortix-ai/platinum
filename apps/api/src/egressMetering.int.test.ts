// Network egress, against real rows: the host's cumulative counters become
// hourly increases exactly once (a replay, a counter going backwards, a new
// epoch and another host's report of an epoch it does not own); only the host
// a sandbox is on (or, for a final, ran on) opens an epoch; no increase passes
// 10 Gbit/s; and a settlement records, accrues and debits each increase once
// however often the sweep runs.
//
// Run:
//   DATABASE_URL=... bun test src/egressMetering.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, makeHost, makeHostCommand, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { ingestNetUsage, sampleEgressBilling } from './egressMetering';

const ACTOR = 'egressMetering.int';
const MIB = 1024 * 1024;
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.EGRESS_PRICE];
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', SBX = '', SBX2 = '';
const HOST_A = `host_egress_a_${process.pid}`, HOST_B = `host_egress_b_${process.pid}`;
let snapshot: any[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  // 'dual' writes the raw rows AND the accumulators; written as a row, the way
  // a fleet already on it has it.
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  // 1024 µ$ per GiB = 1 µ$ per MiB, so every amount below reads in MiB.
  await setConfig(K.EGRESS_PRICE, 1024, ACTOR);
  await loadConfig();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  TPL = await makeTemplate(pg);
  await makeHost(pg, { id: HOST_A });
  await makeHost(pg, { id: HOST_B });
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { createdBy: 'usr_egress_int' });
  SBX2 = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { createdBy: 'usr_egress_int' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_egress_cursor WHERE sandbox_id IN ${pg([SBX, SBX2])}`;
  await pg`DELETE FROM sandbox_egress_hourly WHERE sandbox_id IN ${pg([SBX, SBX2])}`;
  await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${ORG}`;
  await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg([SBX, SBX2])}`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg([HOST_A, HOST_B])}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg([SBX, SBX2])}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([HOST_A, HOST_B])}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

const hourly = async () => Number((await pg!`SELECT COALESCE(SUM(bytes), 0)::bigint AS b FROM sandbox_egress_hourly WHERE sandbox_id = ${SBX}`)[0].b);
const report = (host: string, epoch: string, bytes: number) =>
  ingestNetUsage(host, [{ sandboxId: SBX, epoch, egressBytes: bytes }]);

dbTest('cumulative counters become each increase exactly once', async () => {
  expect((await report(HOST_A, 'e1', 10 * MIB)).acked).toEqual([{ sandboxId: SBX, epoch: 'e1' }]);
  expect(await hourly()).toBe(10 * MIB);
  // A replay adds nothing and is still acked, so the host can drop it.
  expect((await report(HOST_A, 'e1', 10 * MIB)).acked.length).toBe(1);
  expect(await hourly()).toBe(10 * MIB);
  await report(HOST_A, 'e1', 15 * MIB);
  expect(await hourly()).toBe(15 * MIB);
  // Backwards inside an epoch: acked, nothing added, and later growth is
  // measured from the higher value, never billed twice.
  expect((await report(HOST_A, 'e1', 12 * MIB)).acked.length).toBe(1);
  expect(await hourly()).toBe(15 * MIB);
  await report(HOST_A, 'e1', 16 * MIB);
  expect(await hourly()).toBe(16 * MIB);
  // A new epoch (agent restart, or the sandbox moved) starts again at 0.
  await report(HOST_A, 'e2', 3 * MIB);
  expect(await hourly()).toBe(19 * MIB);
  // Another host reporting an epoch it does not own: ignored and not acked.
  expect((await report(HOST_B, 'e2', 50 * MIB)).acked).toEqual([]);
  expect(await hourly()).toBe(19 * MIB);
  // Unknown sandbox: acked and dropped. Malformed: skipped, not acked.
  const mixed = await ingestNetUsage(HOST_A, [
    { sandboxId: 'sbx_does_not_exist', epoch: 'x', egressBytes: 5 },
    { sandboxId: SBX, epoch: 'e3', egressBytes: -1 },
  ]);
  expect(mixed).toEqual({ acked: [{ sandboxId: 'sbx_does_not_exist', epoch: 'x' }], skipped: 1 });
  expect(await hourly()).toBe(19 * MIB);
});

dbTest('a settlement records, accrues and debits each increase once', async () => {
  await sampleEgressBilling();
  await sampleEgressBilling();
  const events = await pg!`SELECT quantity, unit_price_micros, user_id FROM billing_events
                            WHERE sandbox_id = ${SBX} AND event_type = 'sandbox.egress'`;
  expect(events.map((e: any) => [Number(e.quantity), Number(e.unit_price_micros), e.user_id]))
    .toEqual([[19 * MIB, 1024, 'usr_egress_int']]);
  const [org] = await pg!`SELECT accrued_micros, debited_micros FROM billing_usage_period_org WHERE org_id = ${ORG}`;
  expect([Number(org.accrued_micros), Number(org.debited_micros)]).toEqual([19, 19]);
  const [usr] = await pg!`SELECT accrued_micros FROM billing_usage_period_user WHERE org_id = ${ORG} AND user_id = 'usr_egress_int'`;
  expect(Number(usr.accrued_micros)).toBe(19);
  const ledger = await pg!`SELECT amount_micros, metadata->>'meter' AS meter FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`;
  expect(ledger.map((l: any) => [Number(l.amount_micros), l.meter])).toEqual([[-19, 'egress']]);

  // New bytes after a settlement are a new, separately keyed charge.
  await report(HOST_A, 'e2', 5 * MIB);
  await sampleEgressBilling();
  const [total] = await pg!`SELECT -SUM(amount_micros)::bigint AS m FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`;
  expect(Number(total.m)).toBe(21);

  // Bytes sent while metering is disabled are never billed, not even once it
  // is back on: the cursor moves, the hourly rows do not.
  const setMode = async (m: string) => {
    await pg!`UPDATE app_config SET value = ${pg!.json(m as any)}, updated_at = now() WHERE key = ${K.BILLING_WRITE_MODE}`;
    await loadConfig();
  };
  await setMode('disabled');
  await report(HOST_A, 'e2', 9 * MIB);
  await setMode('dual');
  await report(HOST_A, 'e2', 10 * MIB);
  await sampleEgressBilling();
  const [after] = await pg!`SELECT -SUM(amount_micros)::bigint AS m FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`;
  expect(Number(after.m)).toBe(22);
});

dbTest('only the host a sandbox is on opens an epoch; a final also from a host it ran on', async () => {
  const bytes2 = async () => Number((await pg!`SELECT COALESCE(SUM(bytes), 0)::bigint AS b FROM sandbox_egress_hourly WHERE sandbox_id = ${SBX2}`)[0].b);
  expect((await ingestNetUsage(HOST_B, [{ sandboxId: SBX2, epoch: 'b1', egressBytes: 50 * MIB }])).acked).toEqual([]);
  const finalB = () => ingestNetUsage(HOST_B, [{ sandboxId: SBX2, epoch: 'b1', egressBytes: 50 * MIB, final: true }]);
  expect((await finalB()).acked).toEqual([]);
  expect(await bytes2()).toBe(0);
  // The host it just left flushing its last counter.
  await makeHostCommand(pg!, { hostId: HOST_B, sandboxId: SBX2 }, { op: 'sandbox.create', status: 'done' });
  expect((await finalB()).acked).toEqual([{ sandboxId: SBX2, epoch: 'b1' }]);
  expect(await bytes2()).toBe(50 * MIB);
});

dbTest('an increase past 10 Gbit/s since the last report is clamped and never billed later', async () => {
  const bytes2 = async () => Number((await pg!`SELECT COALESCE(SUM(bytes), 0)::bigint AS b FROM sandbox_egress_hourly WHERE sandbox_id = ${SBX2}`)[0].b) - 50 * MIB;
  // SBX2 was created moments ago: a new epoch may hold at most 60 s of 10 Gbit/s.
  const CAP = 1.25e9 * 60;
  expect((await ingestNetUsage(HOST_A, [{ sandboxId: SBX2, epoch: 'big', egressBytes: 10 * CAP }])).acked.length).toBe(1);
  expect(await bytes2()).toBe(CAP);
  // The cursor kept the reported value: the clamped excess never comes back.
  await ingestNetUsage(HOST_A, [{ sandboxId: SBX2, epoch: 'big', egressBytes: 10 * CAP + MIB }]);
  expect(await bytes2()).toBe(CAP + MIB);
});
