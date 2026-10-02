// A CHARGE MUST NOT BE SPLIT ACROSS TWO ACCOUNTING MONTHS.
//
// The clamp deferral stopped the sampler writing off everything past its
// 900-second cap, which means a settlement can now legitimately cover an
// interval that ENDS BEFORE the sample instant. An anchor at 23:00 on the last
// day of a month, sampled at 00:10 the next, bills 23:00-23:15 — last month's
// usage — and the row, the segment and the watermark all say so.
//
// The period accumulators and the ledger did not. Both derived their period
// from `sampledAt`, so those 8,100 microdollars of August accrued to September:
//
//   billing_events.ts                 2026-08-31T23:15:00Z   -> August
//   billing_usage_segments.period     2026-08-01T00:00:00Z   -> August
//   billing_usage_period_org          2026-09-01T00:00:00Z   -> September
//   credit_ledger metadata.period     2026-09-01T00:00:00Z   -> September
//
// That is not merely an audit-join inconvenience. billing_usage_period_org is
// the ENFORCEMENT READ PATH: a spend limit evaluates the month's accrual, so a
// month-end backlog raises September's total with August's usage and can trip a
// limit in the wrong month while leaving August's own total short. The invoice
// readers disagree with the accruals for the same reason.
//
// Both other producers already do this correctly and say why:
// billingFinalize derives its period from `endAt`, and requestMeter accrues a
// request captured at 23:00 and settled after midnight to the OLD period.
//
// MAX_ARREARS_SECS IS SET TO 0 (unlimited) so the anchor can be placed on the
// far side of a month boundary on any calendar day. In production the 24-hour
// bound keeps the anchor within a day of the sample, which is exactly the
// window a month-end outage occupies.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { sampleUptime, MAX_SAMPLE_SECS } from './billing';
import { periodStartMs } from './billingAccumulator';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import type { GateFlags } from './billingGate';

const MAX_ARREARS_KEY = 'billing.max_arrears_secs';
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
                  K.CPU_PRICE, K.RAM_PRICE, K.STORAGE_PRICE, K.BILL_STORAGE,
                  MAX_ARREARS_KEY] as const;

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
const ORGS: string[] = [];
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

/** Enforcement ON and allowlisted to one org, so a cycle can never charge a
 *  tenant this file did not create. */
const ON = (org: string): GateFlags => ({ enforced: true, allowlist: [org] });

const nowMs = Date.now();
/** 00:00 UTC on the 1st of the month we are in. */
const THIS_PERIOD_MS = periodStartMs(nowMs);
/** The month before it — where the clamped settlement below actually lands. */
const LAST_PERIOD_MS = periodStartMs(THIS_PERIOD_MS - 1);
/** Two hours before this month began: a full 900-second settlement fits inside
 *  the previous month with an hour and a quarter to spare. */
const CROSSING_ANCHOR_MS = THIS_PERIOD_MS - 2 * 3_600_000;

const iso = (ms: number) => new Date(ms).toISOString();

async function newOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  ORGS.push(org);
  await makeCreditAccount(pg!, org, 50_000_000);
  return org;
}

/** A running sandbox whose compute + storage anchors sit at `anchorMs`. */
async function seedAt(orgId: string, anchorMs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  // Well before the anchor, so the compute clamp never truncates the base: the
  // only thing shaping this interval is MAX_SAMPLE_SECS.
  await pg!`UPDATE sandboxes SET started_at = ${iso(anchorMs - 30 * 86_400_000)}::timestamptz WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = ${iso(anchorMs)}::timestamptz,
                   storage_billed_through = ${iso(anchorMs)}::timestamptz
             WHERE sandbox_id = ${id}`;
  return id;
}

/**
 * Metered microdollars whose interval ended inside `periodMs`.
 *
 * billing_events stores quantity and unit price, not money, so this recomputes
 * it the same way the sampler does. Storage is priced per GiB-HOUR; it is off in
 * this file, and the division is here so a future test that turns it on does not
 * quietly compare hours against seconds.
 */
async function eventMicros(sandboxId: string, periodMs: number): Promise<number> {
  const next = periodStartMs(periodMs + 40 * 86_400_000);
  const r = await pg!`SELECT COALESCE(SUM(
                          quantity::numeric * unit_price_micros::numeric
                          / CASE WHEN size_class = 'storage' THEN 3600 ELSE 1 END), 0) AS m
                        FROM billing_events
                       WHERE sandbox_id = ${sandboxId}
                         AND ts >= ${iso(periodMs)}::timestamptz
                         AND ts <  ${iso(next)}::timestamptz`;
  return Number(r[0].m);
}

async function accrual(org: string, periodMs: number) {
  const r = await pg!`SELECT accrued_micros, debited_micros, settle_count
                        FROM billing_usage_period_org
                       WHERE org_id = ${org} AND period_start = ${iso(periodMs)}::timestamptz`;
  return r.length
    ? { accrued: Number(r[0].accrued_micros), debited: Number(r[0].debited_micros), settles: Number(r[0].settle_count) }
    : null;
}

/** Every usage debit this org has, with the period each one claims to pay for. */
async function ledger(org: string) {
  const r = await pg!`SELECT amount_micros, metadata->>'period' AS period, idempotency_key
                        FROM credit_ledger
                       WHERE org_id = ${org} AND type = 'usage'
                       ORDER BY created_at`;
  return r.map((x: any) => ({
    micros: Math.abs(Number(x.amount_micros)),
    period: x.period ? new Date(String(x.period)).toISOString() : null,
    key: String(x.idempotency_key),
  }));
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  // dual: rows AND accumulators, so the two representations can be compared.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'billingPeriodCrossing.int');
  __setPolicyForTest(K.CPU_PRICE, 9);
  __setPolicyForTest(K.RAM_PRICE, 3);
  await setConfig(K.BILL_STORAGE, false, 'billingPeriodCrossing.int');
  __setPolicyForTest(K.MAX_ARREARS_SECS, 0);
  await loadConfig();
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
  for (const org of ORGS) {
    await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${org}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

// ── 1. the headline ────────────────────────────────────────────────────────

dbTest('a settlement that ends last month accrues and is charged to last month', async () => {
  const org = await newOrg();
  const id = await seedAt(org, CROSSING_ANCHOR_MS);

  await sampleUptime(ON(org), { orgId: org });

  // The clamp fired and the row is stamped at the end of the interval billed —
  // an hour and a quarter before this month began.
  const last = await eventMicros(id, LAST_PERIOD_MS);
  const current = await eventMicros(id, THIS_PERIOD_MS);
  expect(last).toBeGreaterThan(0);
  expect(current).toBe(0);

  const r = await pg!`SELECT ts::text AS t, quantity FROM billing_events
                       WHERE sandbox_id = ${id} AND size_class = 'cpu'`;
  expect(r.length).toBe(1);
  expect(Number(r[0].quantity)).toBe(MAX_SAMPLE_SECS);
  expect(new Date(String(r[0].t)).getTime()).toBe(CROSSING_ANCHOR_MS + MAX_SAMPLE_SECS * 1000);

  // The segment already derived its period from the settlement's end.
  const seg = await pg!`SELECT period_start::text AS p FROM billing_usage_segments
                         WHERE sandbox_id = ${id}`;
  expect(seg.length).toBeGreaterThan(0);
  for (const s of seg) expect(new Date(String(s.p)).toISOString()).toBe(iso(LAST_PERIOD_MS));

  // THE DEFECT. Before the fix, this row did not exist and the whole amount sat
  // under `iso(THIS_PERIOD_MS)` instead.
  const lastAcc = await accrual(org, LAST_PERIOD_MS);
  expect(lastAcc, 'last month must have an accrual row').not.toBeNull();
  expect(lastAcc!.accrued).toBe(last);
  expect(await accrual(org, THIS_PERIOD_MS), 'this month must have no accrual').toBeNull();

  // …and the money agrees with it.
  const rows = await ledger(org);
  expect(rows.length).toBe(1);
  expect(rows[0].period).toBe(iso(LAST_PERIOD_MS));
  expect(rows[0].micros).toBe(last);
  expect(lastAcc!.debited).toBe(last);
});

// ── 2. one batch, two months ───────────────────────────────────────────────

dbTest('a batch spanning the boundary splits into two accruals and two debits', async () => {
  // The case a single period label cannot express, and the reason the period is
  // part of the idempotency key: two debits under one key would dedupe, and the
  // second month's charge would be silently forgiven.
  const org = await newOrg();
  const crossing = await seedAt(org, CROSSING_ANCHOR_MS);
  const ordinary = await seedAt(org, Date.now() - 120_000);

  await sampleUptime(ON(org), { orgId: org });

  const lastMicros = await eventMicros(crossing, LAST_PERIOD_MS);
  const thisMicros = await eventMicros(ordinary, THIS_PERIOD_MS);
  expect(lastMicros).toBeGreaterThan(0);
  expect(thisMicros).toBeGreaterThan(0);

  const lastAcc = await accrual(org, LAST_PERIOD_MS);
  const thisAcc = await accrual(org, THIS_PERIOD_MS);
  expect(lastAcc).not.toBeNull();
  expect(thisAcc).not.toBeNull();
  expect(lastAcc!.accrued).toBe(lastMicros);
  expect(thisAcc!.accrued).toBe(thisMicros);
  // One settlement accrued to each, not two to one.
  expect(lastAcc!.settles).toBe(1);
  expect(thisAcc!.settles).toBe(1);

  // TWO ledger rows, distinct keys, and not a microdollar lost between them.
  const rows = await ledger(org);
  expect(rows.length).toBe(2);
  expect(new Set(rows.map((x) => x.key)).size).toBe(2);
  expect(new Set(rows.map((x) => x.period))).toEqual(new Set([iso(LAST_PERIOD_MS), iso(THIS_PERIOD_MS)]));
  expect(rows.reduce((s, x) => s + x.micros, 0)).toBe(lastMicros + thisMicros);

  // The cash truth per period matches the debit that moved for it.
  const byPeriod = new Map(rows.map((x) => [x.period, x.micros]));
  expect(lastAcc!.debited).toBe(byPeriod.get(iso(LAST_PERIOD_MS))!);
  expect(thisAcc!.debited).toBe(byPeriod.get(iso(THIS_PERIOD_MS))!);
});

// ── 3. every write mode, because the debit is written in all of them ───────

for (const mode of ['events', 'accumulators'] as const) {
  dbTest(`the ledger period follows the interval in ${mode} mode too`, async () => {
    // The accrual rows are a dual/accumulators artefact, but the DEBIT is
    // written in every mode, and a debit stamped with the wrong month
    // misattributes the charge on its own. `events` has no accumulators at all;
    // `accumulators` has no raw rows, so its usage evidence IS the segment.
    if (mode === 'accumulators') {
      // The mode refuses to be selected until a cutover boundary exists, and
      // rightly so. Placed a year before anything this file settles, so no
      // segment straddles it and the planner behaves exactly as in dual.
      await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
                VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${iso(CROSSING_ANCHOR_MS - 365 * 86_400_000)}::text),
                        'billingPeriodCrossing.int', now())
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      await loadConfig();
    }
    await setConfig(K.BILLING_WRITE_MODE, mode, 'billingPeriodCrossing.int');
    await loadConfig();
    try {
      const org = await newOrg();
      const id = await seedAt(org, CROSSING_ANCHOR_MS);

      await sampleUptime(ON(org), { orgId: org });

      const rows = await ledger(org);
      expect(rows.length).toBe(1);
      expect(rows[0].period).toBe(iso(LAST_PERIOD_MS));

      // …and whichever representation this mode writes says the same month.
      if (mode === 'events') {
        expect(await eventMicros(id, LAST_PERIOD_MS)).toBe(rows[0].micros);
        expect(await eventMicros(id, THIS_PERIOD_MS)).toBe(0);
      } else {
        const seg = await pg!`SELECT period_start::text AS p FROM billing_usage_segments
                               WHERE sandbox_id = ${id}`;
        expect(seg.length).toBeGreaterThan(0);
        for (const x of seg) expect(new Date(String(x.p)).toISOString()).toBe(iso(LAST_PERIOD_MS));
        const acc = await accrual(org, LAST_PERIOD_MS);
        expect(acc!.accrued).toBe(rows[0].micros);
        expect(await accrual(org, THIS_PERIOD_MS)).toBeNull();
      }
    } finally {
      await setConfig(K.BILLING_WRITE_MODE, 'dual', 'billingPeriodCrossing.int');
      await pg!`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
      await loadConfig();
    }
  });
}

// ── 4. an ordinary cycle is untouched ──────────────────────────────────────

dbTest('an uncapped settlement still accrues to the month it is sampled in', async () => {
  const org = await newOrg();
  const id = await seedAt(org, Date.now() - 120_000);

  await sampleUptime(ON(org), { orgId: org });

  const micros = await eventMicros(id, THIS_PERIOD_MS);
  expect(micros).toBeGreaterThan(0);
  const acc = await accrual(org, THIS_PERIOD_MS);
  expect(acc!.accrued).toBe(micros);
  expect(acc!.debited).toBe(micros);
  expect(await accrual(org, LAST_PERIOD_MS)).toBeNull();

  const rows = await ledger(org);
  expect(rows.length).toBe(1);
  expect(rows[0].period).toBe(iso(THIS_PERIOD_MS));
});
