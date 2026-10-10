// Two ways the per-org spend gate could brick a tenant, both against the real DB.
//
// 1. A hard limit of 0. `overLimitCache.set(orgId, spend >= usageLimitMicros)` is
//    unconditionally TRUE at 0, so EVERY spend-increasing request 402s forever —
//    and the threshold-email loop is guarded on `limit > 0`, so the org is never
//    told why. (The per-USER endpoint has always rejected 0 for exactly this
//    reason; the org endpoint accepted it.) setUsageLimits now refuses to write 0,
//    and a 0 already in the table is read as "no limit".
//
// 2. A stale `true` that never evicts. If the org's credit_accounts row goes away,
//    the sweep stops seeing the org and the cached `true` used to sit in the map
//    for the life of the process — a permanent 402 for an org that has no limit
//    at all any more.
//
// Run: `bun test src/spendLimits.zerolimit.int.test.ts`
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import {
  setUsageLimits, getUsageLimits, evaluateSpendLimits, isOverLimit,
  effectiveHardLimit, monthStartMs,
} from './spendLimits';

// This suite runs a FULL sweep (the eviction path is only correct over the whole
// population), which visits every org in the dev database that has a limit set.
// Neutralise the mail provider so a threshold that happens to be crossed on
// somebody's dev org can't send a real email from a test run.
process.env.MAILTRAP_API_TOKEN = '';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';

// A synthetic usage row so the org has real period spend to compare a limit
// against. sandbox_id / user_id carry no FK, so no host/template/sandbox graph is
// needed. 1000 vCPU-seconds at 10 µ$ = 10,000 µ$ ($0.01).
const SPEND_MICROS = 10_000;
const seedSpend = async () => {
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'be_test_' + Math.random().toString(36).slice(2)}, ${ORG}, 'sbx_test', NULL,
                    'sandbox.uptime', 'cpu', 1000, 10, now())`;
};
const storeRawLimit = async (micros: number | null) => {
  await pg!`INSERT INTO credit_accounts (org_id, balance_micros, usage_limit_micros, period_start, updated_at)
            VALUES (${ORG}, 0, ${micros}, ${new Date(monthStartMs())}, now())
            ON CONFLICT (org_id) DO UPDATE SET usage_limit_micros = ${micros},
                                               period_start = ${new Date(monthStartMs())}, updated_at = now()`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await seedSpend();
});

afterAll(async () => {
  if (!pg) return;
  // Financial tables are NO ACTION on org_id — cleanupOrg deletes in FK order.
  await cleanupOrg(pg, ORG);
  await pg.end();
});

// ── the pure reader ────────────────────────────────────────────────────────

dbTest('effectiveHardLimit maps null/0/negative/garbage to "no limit"', () => {
  expect(effectiveHardLimit(null)).toBeNull();
  expect(effectiveHardLimit(undefined)).toBeNull();
  expect(effectiveHardLimit(0)).toBeNull();
  expect(effectiveHardLimit('0')).toBeNull();       // bigint columns come back as strings
  expect(effectiveHardLimit(-1)).toBeNull();
  expect(effectiveHardLimit(NaN)).toBeNull();
  expect(effectiveHardLimit('nonsense')).toBeNull();
  // Real limits survive, including the bigint-as-string shape.
  expect(effectiveHardLimit(1)).toBe(1);
  expect(effectiveHardLimit('5000000')).toBe(5_000_000);
});

// ── 1. a 0 hard limit ──────────────────────────────────────────────────────

dbTest('setUsageLimits REFUSES a 0 hard limit and writes nothing', async () => {
  await storeRawLimit(null);
  await expect(setUsageLimits(ORG, 0, null)).rejects.toThrow(/must be a positive number/);
  const [row] = await pg!`SELECT usage_limit_micros FROM credit_accounts WHERE org_id = ${ORG}`;
  expect(row.usage_limit_micros).toBeNull();        // refused BEFORE the upsert
  expect(isOverLimit(ORG)).toBe(false);
});

dbTest('setUsageLimits also refuses a negative or non-finite limit', async () => {
  await expect(setUsageLimits(ORG, -1, null)).rejects.toThrow(/positive/);
  await expect(setUsageLimits(ORG, NaN, null)).rejects.toThrow(/positive/);
  await expect(setUsageLimits(ORG, 1_000, NaN)).rejects.toThrow(/usage alert/);
});

dbTest('null still clears a limit (the supported way to remove one)', async () => {
  await setUsageLimits(ORG, 1_000_000, null);
  expect((await getUsageLimits(ORG)).usageLimitMicros).toBe(1_000_000);
  await setUsageLimits(ORG, null, null);
  expect((await getUsageLimits(ORG)).usageLimitMicros).toBeNull();
  expect(isOverLimit(ORG)).toBe(false);
});

dbTest('a 0 already STORED in the table does not block the org', async () => {
  await storeRawLimit(0);
  // The arithmetic that bricked it: spend >= 0 is true at any spend, including 0.
  expect(SPEND_MICROS >= 0).toBe(true);

  await evaluateSpendLimits([ORG]);                 // scoped: no other tenant touched
  expect(isOverLimit(ORG)).toBe(false);             // ...and the gate stays open

  // Reads report "no limit" too, so the UI shows no phantom $0.00 cap and the
  // Σ(member caps) ≤ org cap check doesn't reject every per-member allocation.
  const limits = await getUsageLimits(ORG);
  expect(limits.usageLimitMicros).toBeNull();
  expect(limits.periodSpendMicros).toBe(SPEND_MICROS);
});

dbTest('a real limit still blocks once spend crosses it (the gate isn’t just disabled)', async () => {
  await storeRawLimit(SPEND_MICROS - 1);            // limit just under actual spend
  await evaluateSpendLimits([ORG]);
  expect(isOverLimit(ORG)).toBe(true);

  await storeRawLimit(SPEND_MICROS + 1);            // raise it above spend
  await evaluateSpendLimits([ORG]);
  expect(isOverLimit(ORG)).toBe(false);
});

// ── 2. stale-true eviction ─────────────────────────────────────────────────

dbTest('a stale over-limit flag is evicted when the credit_accounts row disappears', async () => {
  await storeRawLimit(SPEND_MICROS - 1);
  await evaluateSpendLimits([ORG]);
  expect(isOverLimit(ORG)).toBe(true);              // legitimately blocked right now

  // The org's account row goes away (offboarding, ops cleanup, a tenant delete).
  await pg!`DELETE FROM credit_accounts WHERE org_id = ${ORG}`;

  // A scoped sweep can't evict — it doesn't know the full population.
  await evaluateSpendLimits([ORG]);
  expect(isOverLimit(ORG)).toBe(true);

  // The full sweep does: the org has no limit row, so it must stop being blocked.
  await evaluateSpendLimits();
  expect(isOverLimit(ORG)).toBe(false);
});

dbTest('evaluateSpendLimits with an unusable scope is a no-op, not a full sweep', async () => {
  await storeRawLimit(SPEND_MICROS - 1);
  await evaluateSpendLimits([ORG]);
  expect(isOverLimit(ORG)).toBe(true);
  // An id that can't go into a Postgres array literal must match nothing rather
  // than silently widening to every org.
  await evaluateSpendLimits(["bogus','injected"]);
  expect(isOverLimit(ORG)).toBe(true);              // untouched, definitely not evicted
  await evaluateSpendLimits([]);
  expect(isOverLimit(ORG)).toBe(true);
});

// ── 3. cost-reducing writes stay open at the cap ───────────────────────────

dbTest('an over-limit org can still stop and archive, but not start', async () => {
  await storeRawLimit(SPEND_MICROS - 1);
  await evaluateSpendLimits([ORG]);
  expect(isOverLimit(ORG)).toBe(true);
  const { internalRequest } = await import('./compat/core/dispatch');
  const auth = { orgId: ORG, role: 'member', userId: null } as any;
  // Reaching the handler (404 for an unknown sandbox) proves the gate let it by.
  for (const op of ['stop', 'pause', 'archive']) {
    expect((await internalRequest(auth, 'POST', `/sbx_nope_${ORG}/${op}`)).status).toBe(404);
  }
  expect((await internalRequest(auth, 'POST', `/sbx_nope_${ORG}/start`)).status).toBe(402);
  expect((await internalRequest(auth, 'POST', `/sbx_nope_${ORG}/exec`, { cmd: 'true' })).status).toBe(402);
});
