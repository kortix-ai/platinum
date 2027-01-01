// The free monthly allowance of API runner VMs (allowance.ts), against real
// Postgres. Charges are made the way billing makes them: a flush debit row
// recorded in the settlement outbox and shipped to the ledger
// (billingSettlementShip.ts), under the flush's own key shape
// (billingFinalize.ts usageIdempotencyKey) and metadata. Metered usage that
// was never charged is a billing_events row with no debit.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate, makeSandbox } from '../test/factories';
import { db } from '../db/client';
import { K, apiRunnerFreeMinutes, cfgJson, loadConfig, setConfig } from '../config';
import { flushAudit } from '../audit';
import { finalizeInterval, quotedPrices, usageIdempotencyKey } from '../billingFinalize';
import { recordSettlementRows, shipSettlement, type SettlementKind } from '../billingSettlementShip';
import { periodStartMs } from '../billingAccumulator';
import { sampleUptime } from '../billing';
import {
  ALLOWANCE_REGION, MIN_CREDIT_MICROS, allowanceCapMicros, allowanceOrgs, allowancePass, apiRunnerDebitedMicros, creditAllowance, monthKey,
} from './allowance';
import { API_RUNNER_METADATA } from './apiRunners';
import { minuteMicros, sizeFor } from './labels';

const pg = intPg();
const WHO = 'allowance.int.test';
const ORGS: string[] = [];
const SBX: string[] = [];
let TPL = '';
let prevOverrides: unknown = {};

beforeAll(async () => {
  if (!DB_READY) return;
  TPL = await makeTemplate(pg);
  await loadConfig();
  prevOverrides = cfgJson(K.ORG_OVERRIDES) ?? {};
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.ORG_OVERRIDES, prevOverrides, WHO);
  await loadConfig();
  await flushAudit();
  for (const id of SBX) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const o of ORGS) {
    await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_settlement_claims WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
}, 120_000);

const org = async () => { const o = await makeOrg(pg); ORGS.push(o); return o; };

/** A sandbox of `orgId`; an API runner VM unless `runner` is false. */
async function sandbox(orgId: string, runner = true) {
  const id = await makeSandbox(pg, { orgId, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  await pg`UPDATE sandboxes SET cpu = 2, metadata = ${pg.json(runner ? { ...API_RUNNER_METADATA } : {})} WHERE id = ${id}`;
  return id;
}

/** Metered usage of the sandbox (cpu-seconds at 1 µ$ each: the row's µ$ is its quantity). */
const metered = (id: string, orgId: string, micros: number) => pg`
  INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
  VALUES (${`be_al_${ulid()}`}, ${orgId}, ${id}, 'sandbox.uptime', 'cpu', ${micros}, 1, now())`;

/**
 * A settled charge for the sandbox: the debit row a flush records, shipped to
 * the ledger. `kind`/`key` other than a flush's model the other meters' debits.
 */
async function charged(id: string, orgId: string, micros: number, opts: { periodMs?: number; kind?: SettlementKind; key?: string } = {}) {
  const period = new Date(periodStartMs(opts.periodMs ?? Date.now())).toISOString();
  const at = `${new Date().toISOString()}#${ulid()}`;
  const key = opts.key ?? usageIdempotencyKey(id, at, at);
  await recordSettlementRows(db, [{
    key, kind: opts.kind ?? 'flush', target: 'debit', orgId, sandboxId: id, periodStart: period, micros,
    metadata: { sandboxId: id, computeSecs: 60, storageSecs: 60, terminal: false, source: 'flush', period },
  }]);
  expect((await shipSettlement(key)).status).toBe('shipped');
}

/** A credit another region's leader already wrote for this month. */
const otherRegionCredit = (orgId: string, region: string, micros: number) => pg`
  INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, idempotency_key, actor_type)
  VALUES (${`cl_al_${ulid()}`}, ${orgId}, ${micros}, 0, 'grant', ${`runner-allowance:${orgId}:${monthKey(Date.now())}:${region}:${micros}`}, 'system')`;

const allowanceRows = (orgId: string) => pg<Array<{ amount_micros: string; type: string; idempotency_key: string }>>`
  SELECT amount_micros, type, idempotency_key FROM credit_ledger
   WHERE org_id = ${orgId} AND idempotency_key LIKE 'runner-allowance:%' ORDER BY created_at, id`;

describe('the free monthly allowance', () => {
  dbTest('the month\'s charged API runner usage is credited back as a grant, up to the cap, once', async () => {
    const o = await org();
    const cap = allowanceCapMicros(o);
    expect(apiRunnerFreeMinutes(o)).toBe(3000);
    expect(cap).toBe(Math.floor(3000 * minuteMicros(sizeFor(2), quotedPrices()).total));
    expect(cap).toBeGreaterThan(MIN_CREDIT_MICROS);

    const runner = await sandbox(o);
    const plain = await sandbox(o, false);
    await charged(runner, o, 50_000);
    await charged(plain, o, 999_999);                                // not a runner: never credited
    expect(await apiRunnerDebitedMicros(o)).toBe(50_000);
    expect(await allowanceOrgs()).toContain(o);

    expect(await creditAllowance(o)).toMatchObject({ debited: 50_000, granted: 50_000, credited: 50_000, creditedHere: 50_000 });
    expect((await creditAllowance(o)).granted).toBe(0);              // a replay writes nothing
    await charged(runner, o, MIN_CREDIT_MICROS - 1);                 // under a cent: waits
    expect((await creditAllowance(o)).granted).toBe(0);
    await charged(runner, o, 1);
    expect((await creditAllowance(o)).granted).toBe(MIN_CREDIT_MICROS);
    const rows = await allowanceRows(o);
    expect(rows.map((r) => Number(r.amount_micros))).toEqual([50_000, MIN_CREDIT_MICROS]);
    expect(rows.every((r) => r.type === 'grant'
      && r.idempotency_key.startsWith(`runner-allowance:${o}:${monthKey(Date.now())}:${ALLOWANCE_REGION}:`))).toBe(true);

    // Past the cap: credited up to it, then nothing more.
    await charged(runner, o, cap * 2);
    expect((await creditAllowance(o)).credited).toBe(cap);
    expect((await creditAllowance(o)).granted).toBe(0);
    const [sum] = await pg`SELECT COALESCE(SUM(amount_micros), 0)::float8 AS s FROM credit_ledger WHERE org_id = ${o} AND idempotency_key LIKE 'runner-allowance:%'`;
    expect(Number(sum.s)).toBe(cap);
  });

  // REVIEW #4024 billing: enabling debit enforcement mid-month credited the
  // whole month's metered usage, including the part nobody was charged for.
  dbTest('usage metered before debits were on for the org is never credited; what was charged after is', async () => {
    const o = await org();
    const id = await sandbox(o);
    await metered(id, o, 80_000);                                    // enforcement off: metered, no debit
    expect((await creditAllowance(o))).toMatchObject({ debited: 0, granted: 0 });
    await metered(id, o, 30_000); await charged(id, o, 30_000);      // enforcement on: metered and charged
    expect(await creditAllowance(o)).toMatchObject({ debited: 30_000, granted: 30_000, credited: 30_000 });
    expect((await allowanceRows(o)).map((r) => Number(r.amount_micros))).toEqual([30_000]);
  });

  // REVIEW #4024 billing: one region's usage was compared with every region's
  // credits, so an org with runners in two regions was under-credited.
  dbTest('two regions: each region is credited for its own charges, and all regions share one cap', async () => {
    const o = await org();
    const cap = allowanceCapMicros(o);
    const id = await sandbox(o);
    await charged(id, o, 50_000);
    await otherRegionCredit(o, 'other-region', 40_000);               // the other region's runners, already credited
    expect(await creditAllowance(o)).toMatchObject({ debited: 50_000, granted: 50_000, creditedHere: 50_000, credited: 90_000 });
    expect((await creditAllowance(o)).granted).toBe(0);

    // The other region nearly fills the cap: this region gets only the room left,
    // even under a cent, because it fills the cap.
    await otherRegionCredit(o, 'third-region', cap - 90_000 - 5_000);
    await charged(id, o, 60_000);
    expect(await creditAllowance(o)).toMatchObject({ granted: 5_000, credited: cap, creditedHere: 55_000 });
    await charged(id, o, 60_000);
    expect((await creditAllowance(o)).granted).toBe(0);

    // The same org's credit, read for the other region, sees only that region's share.
    expect((await creditAllowance(o, Date.now(), 'other-region'))).toMatchObject({ creditedHere: 40_000, credited: cap, granted: 0 });
  });

  // The charges above are written the way a flush writes them. This one goes
  // through billing's own settlement (finalizeInterval), so a change to the
  // flush's key or metadata (sandboxId, period) cannot silently stop the
  // allowance from seeing real charges. The first interval settles with debits
  // off for the org, the second with them on: only the second is credited.
  dbTest('a real uptime settlement of a runner VM is credited; one settled with debits off is not', async () => {
    const o = await org();
    const settle = async (enforced: boolean) => {
      const id = await sandbox(o);
      const at = new Date(Date.now() - 600_000);
      await pg`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
      await pg`UPDATE sandbox_billing_watermark SET billed_through = ${at}, storage_billed_through = ${at} WHERE sandbox_id = ${id}`;
      const r = await finalizeInterval({
        spec: { sandboxId: id, orgId: o, userId: null, cpu: 2, ramMb: 8192, diskGb: 20 },
        endAt: new Date(), computeUntil: true, terminal: true,
        flags: enforced ? { enforced: true, allowlist: [o] } : { enforced: false, allowlist: null },
      });
      expect(r.billed).toBe(true);
      return r.debitedMicros;
    };

    expect(await settle(false)).toBe(0);                              // debits off: metered, never charged
    expect(await creditAllowance(o)).toMatchObject({ debited: 0, granted: 0 });
    const charged = await settle(true);                               // debits on: charged
    expect(charged).toBeGreaterThan(MIN_CREDIT_MICROS);
    expect(await creditAllowance(o)).toMatchObject({ debited: charged, granted: charged });
    expect((await allowanceRows(o)).map((r) => Number(r.amount_micros))).toEqual([charged]);
  });

  // The sampler charges an org one debit per cycle (key 'cycle:...') for all its
  // sandboxes; a runner VM that runs across cycles is charged mostly there, and
  // only its last interval by the flush at its delete. Its share of the cycle
  // debit is on that debit (metadata.runnerMicros), and the allowance credits it.
  dbTest('a runner VM charged by a sampler cycle beside an ordinary sandbox: its share and its flush are credited, once', async () => {
    const o = await org();
    const runner = await sandbox(o);
    const plain = await sandbox(o, false);
    const at = new Date(Date.now() - 600_000);
    for (const id of [runner, plain]) {
      await pg`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
      await pg`UPDATE sandbox_billing_watermark SET billed_through = ${at}, storage_billed_through = ${at} WHERE sandbox_id = ${id}`;
    }
    await sampleUptime({ enforced: true, allowlist: [o] }, { orgId: o });
    const cycles = await pg<Array<{ amount_micros: string; metadata: any }>>`
      SELECT amount_micros, metadata FROM credit_ledger WHERE org_id = ${o} AND idempotency_key LIKE 'cycle:%'`;
    expect(cycles).toHaveLength(1);
    const debit = -Number(cycles[0]!.amount_micros);
    const share = cycles[0]!.metadata.runnerMicros?.[runner] as number;
    expect(Object.keys(cycles[0]!.metadata.runnerMicros ?? {})).toEqual([runner]);   // the ordinary sandbox is not a runner's
    expect(share).toBeGreaterThan(MIN_CREDIT_MICROS);
    expect(share).toBeLessThan(debit);                                               // the ordinary sandbox paid the rest

    // The runner is deleted: its last interval is settled by its flush.
    const r = await finalizeInterval({
      spec: { sandboxId: runner, orgId: o, userId: null, cpu: 2, ramMb: 8192, diskGb: 20 },
      endAt: new Date(), computeUntil: true, terminal: true, flags: { enforced: true, allowlist: [o] },
    });
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${runner}`;
    const flushed = r.debitedMicros;

    await allowancePass();
    await allowancePass();
    expect(await apiRunnerDebitedMicros(o)).toBe(share + flushed);
    expect((await allowanceRows(o)).map((x) => Number(x.amount_micros))).toEqual([share + flushed]);
  });

  dbTest('only this month\'s uptime charges of runner VMs count', async () => {
    const o = await org();
    const id = await sandbox(o);
    const lastMonth = periodStartMs(Date.now()) - 1;
    // It started last month and ran across the month boundary.
    await pg`UPDATE sandboxes SET created_at = ${new Date(lastMonth - 3_600_000).toISOString()}::timestamptz WHERE id = ${id}`;
    await charged(id, o, 70_000, { periodMs: lastMonth });           // filed under last month
    await charged(id, o, 20_000, { kind: 'egress', key: `egress:${id}:${ulid()}` }); // another meter's debit
    expect(await apiRunnerDebitedMicros(o)).toBe(0);
    expect(await apiRunnerDebitedMicros(o, lastMonth)).toBe(70_000);
    await charged(id, o, 25_000);
    expect(await apiRunnerDebitedMicros(o)).toBe(25_000);
  });

  dbTest('0 free minutes for one org (an override) credits nothing; the pass covers every org with API runners', async () => {
    const none = await org();
    const some = await org();
    await setConfig(K.ORG_OVERRIDES, { ...(prevOverrides as object), [none]: { apiRunnerFreeMinutes: 0 } }, WHO);
    await loadConfig();
    expect(allowanceCapMicros(none)).toBe(0);
    await charged(await sandbox(none), none, 70_000);
    await charged(await sandbox(some), some, 70_000);
    const p = await allowancePass();
    expect(p.failed).toBe(0);
    expect((await allowanceRows(none)).length).toBe(0);
    expect((await allowanceRows(some)).map((r) => Number(r.amount_micros))).toEqual([70_000]);
    await setConfig(K.ORG_OVERRIDES, prevOverrides, WHO);
    await loadConfig();
  });
});
