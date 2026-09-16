// THE CLAMP MUST DEFER, NOT DESTROY.
//
// boundedSecs caps one settlement at MAX_SAMPLE_SECS (900s). The sampler then
// advanced the watermark to the full sample instant anyway, so every second past
// the cap was stepped over and could never be billed — by that cycle or any
// later one. The module's own comments called this "customer-favourable
// under-billing", bounded at 15 minutes per sandbox. It is not bounded at all:
// it is a per-cycle write-off that recurs for as long as settlement is behind.
//
// Measured by an independent oracle under ordinary peak load: 181,972 clamped
// intervals across 100,000 sandboxes, 1,106,212,767 µ$ forgiven — 9.5% of
// wall-clock revenue, ~86x the sub-second floor the comments called dominant.
//
// The fix advances the watermark only to the instant actually billed, so a
// backlog is retired across consecutive cycles at 900s per cycle. That makes
// catch-up unbounded in TOTAL, which is its own hazard (one customer, one
// month-long lump), so the total is bounded separately and deliberately by
// billing.max_arrears_secs — and every second it writes off is counted and named.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sampleUptime, MAX_SAMPLE_SECS } from './billing';
import { K, loadConfig, setConfig } from './config';

// Written as a literal and set through a tolerant helper so this file still
// LOADS against a build that predates the knob: the point of a regression test
// is that its ASSERTIONS fail on the old behaviour, not that it cannot be
// compiled against it.
const MAX_ARREARS_KEY = 'billing.max_arrears_secs';
async function setArrears(secs: number): Promise<void> {
  try { await setConfig(MAX_ARREARS_KEY as any, secs, 'billingClampDeferral.int'); }
  catch { /* key not in the registry on the baseline build */ }
  await loadConfig();
}

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
                  K.CPU_PRICE, K.RAM_PRICE, K.STORAGE_PRICE, K.BILL_STORAGE,
                  MAX_ARREARS_KEY] as const;

/** A running sandbox whose compute watermark is `behindSecs` in the past. */
async function seed(behindSecs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'running' });
  SBX.push(id);
  // started_at well before the anchor so the compute clamp never truncates the
  // base — the only thing under test here is the MAX_SAMPLE_SECS clamp.
  await pg!`UPDATE sandboxes SET started_at = now() - interval '30 days' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

/** vCPU-seconds billed for this sandbox. cpu = 1, so this IS wall-clock seconds. */
async function cpuSecs(id: string): Promise<number> {
  const r = await pg!`SELECT COALESCE(SUM(quantity), 0)::bigint AS q FROM billing_events
                       WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'cpu'`;
  return Number(r[0].q);
}

/** Seconds between the watermark and now. Small = settled up to date. */
async function watermarkLagSecs(id: string): Promise<number> {
  const r = await pg!`SELECT EXTRACT(EPOCH FROM (now() - billed_through))::float8 AS s
                        FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return Number(r[0].s);
}

async function cycle(id: string): Promise<void> {
  // Scoped to ONE sandbox. sampleUptime is fleet-wide by design, and an
  // unscoped call here would settle every other fixture in this database.
  await sampleUptime(undefined, { sandboxId: id });
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingClampDeferral.int');
  await setConfig(K.CPU_PRICE, 9, 'billingClampDeferral.int');
  await setConfig(K.RAM_PRICE, 3, 'billingClampDeferral.int');
  await setConfig(K.BILL_STORAGE, false, 'billingClampDeferral.int');
  await pg`DELETE FROM app_config WHERE key = ${K.BILLING_RESUME_AT}`;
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
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

// ── 1. the headline ────────────────────────────────────────────────────────

dbTest('an hour of arrears is billed IN FULL across cycles, not clamped away', async () => {
  await setArrears(0);   // no write-off: prove the deferral in isolation
  const id = await seed(3600);

  // Four cycles: 3600s of debt at 900s per cycle. No sleeping — the debt is in
  // the watermark, not in wall-clock, which is the whole reason it can be
  // drained faster than real time.
  for (let i = 0; i < 4; i++) await cycle(id);

  // Before the fix this was exactly MAX_SAMPLE_SECS: the first cycle billed 900
  // and moved the watermark to now(), and every cycle after it had nothing left
  // to bill. 2,700 seconds — three quarters of the customer's usage — were
  // destroyed, silently, with the cycle log reporting a healthy `capped=1`.
  const billed = await cpuSecs(id);
  expect(billed).toBeGreaterThanOrEqual(3600);
  // Never MORE than the wall-clock owed: deferral must not become double-billing.
  expect(billed).toBeLessThan(3600 + 30);
  // And the sandbox is now current.
  expect(await watermarkLagSecs(id)).toBeLessThan(30);
});

// ── 2. where the watermark actually lands ──────────────────────────────────

dbTest('one capped cycle advances the watermark by exactly what it billed', async () => {
  await setArrears(0);
  const id = await seed(3600);

  await cycle(id);

  expect(await cpuSecs(id)).toBe(MAX_SAMPLE_SECS);
  // 3600 behind, 900 billed → 2700 still owed. The old code left ~0 here, which
  // is what made the loss invisible: every gauge said the sandbox was current.
  const lag = await watermarkLagSecs(id);
  expect(lag).toBeGreaterThan(3600 - MAX_SAMPLE_SECS - 30);
  expect(lag).toBeLessThan(3600 - MAX_SAMPLE_SECS + 30);
});

// ── 3. and the row says the same thing ─────────────────────────────────────

dbTest('a capped row is stamped at the instant it settled through, not at the sample', async () => {
  await setArrears(0);
  const id = await seed(3600);

  await cycle(id);

  // ts IS the end of the interval the row covers. Every reader treats it that
  // way, and alert-cron's cutoverUncoveredRows asserts it outright by requiring
  // a segment whose span contains it — so a row stamped at the sample instant
  // while its segment ends 45 minutes earlier would page on every capped
  // settlement above the coverage boundary.
  const r = await pg!`SELECT EXTRACT(EPOCH FROM (be.ts - w.billed_through))::float8 AS drift
                        FROM billing_events be
                        JOIN sandbox_billing_watermark w ON w.sandbox_id = be.sandbox_id
                       WHERE be.sandbox_id = ${id} AND be.event_type = 'sandbox.uptime'`;
  expect(r.length).toBeGreaterThan(0);
  for (const row of r) expect(Math.abs(Number(row.drift))).toBeLessThan(0.002);
});

// ── 4. an ordinary cycle is untouched ──────────────────────────────────────

dbTest('an uncapped cycle still settles through to the sample instant', async () => {
  await setArrears(0);
  const id = await seed(120);

  await cycle(id);

  expect(await cpuSecs(id)).toBe(120);
  // The sub-second remainder keeps rolling forward exactly as it always did:
  // the watermark is the sample instant, not base + 120s.
  expect(await watermarkLagSecs(id)).toBeLessThan(1);
});

// ── 5. the catch-up is BOUNDED, and the bound is loud ──────────────────────

dbTest('arrears past billing.max_arrears_secs are written off, counted and named', async () => {
  // 30 minutes of tolerance against 2 hours of debt: 5,400 seconds must be
  // written off, and the remaining 1,800 billed over two cycles.
  await setArrears(1800);
  const { billingSamplerCounters, __resetBillingSamplerCounters } = await import('./billingSamplerCounters');
  const id = await seed(7200);
  __resetBillingSamplerCounters();

  await cycle(id);

  // The first cycle bills the clamp's worth, FROM the bound rather than from the
  // true anchor.
  expect(await cpuSecs(id)).toBe(MAX_SAMPLE_SECS);
  const c1 = billingSamplerCounters();
  expect(c1.forgivenSandboxes).toBe(1);
  expect(c1.forgivenSecs).toBeGreaterThanOrEqual(7200 - 1800 - 30);
  expect(c1.forgivenSecs).toBeLessThanOrEqual(7200 - 1800 + 30);

  // Second cycle drains the rest; nothing further is written off, because the
  // sandbox is now inside the bound.
  await cycle(id);
  expect(await cpuSecs(id)).toBeGreaterThanOrEqual(1800);
  expect(await cpuSecs(id)).toBeLessThan(1800 + 30);
  expect(await watermarkLagSecs(id)).toBeLessThan(30);
  expect(billingSamplerCounters().forgivenSecs).toBe(c1.forgivenSecs);

  await setArrears(0);
});
