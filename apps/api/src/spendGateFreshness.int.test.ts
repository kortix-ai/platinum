// The spend gate's verdict has an identity: which period it was computed for,
// and when. Before that it was a bare boolean, and two things followed.
//
//   1. A `true` computed on the 31st kept 402-ing every mutating request on the
//      1st. The org's spend had reset to zero and the cache could not tell.
//   2. The only thing that cleared it was the next successful sweep — and
//      evaluateSpendLimits swallows its per-org errors, so an evaluator that was
//      failing left the block in place indefinitely with nothing logged.
//
// Both are asserted here against the REAL evaluator and real usage rows, then
// the clock is moved rather than the cache poked, so the test proves the gate's
// behaviour and not a setter's.
import { expect, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { ulid } from 'ulid';

const pg = intPg(2);
afterAll(async () => { await pg.end(); });

const MONTH = (y: number, m: number) => Date.UTC(y, m, 1);

/** A billable usage row this month, priced so the org lands over any small cap. */
async function seedUsage(orgId: string, micros: number, at: Date) {
  await pg`INSERT INTO billing_events
    (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
    VALUES (${'bill_' + ulid()}, ${orgId}, ${'sbx_gate_' + ulid()}, NULL,
            'sandbox.uptime', 'cpu', NULL, ${micros}, 1, ${at})`;
}

dbTest('an over-limit verdict blocks in the period it was computed for, and only that period', async () => {
  const { evaluateSpendLimits, isOverLimit, setUsageLimits, monthStartMs, __resetSpendGate } = await import('./spendLimits');
  __resetSpendGate();
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await setUsageLimits(orgId, 1_000, null);           // $0.001 cap
    await seedUsage(orgId, 5_000, new Date());          // well over it
    await evaluateSpendLimits([orgId]);

    const now = Date.now();
    expect(isOverLimit(orgId, now)).toBe(true);

    // The same verdict, read from the NEXT period. The org's spend has reset;
    // the cached `true` describes a month that is over.
    const d = new Date(now);
    const nextPeriod = MONTH(d.getUTCFullYear(), d.getUTCMonth() + 1) + 60_000;
    expect(monthStartMs(nextPeriod)).not.toBe(monthStartMs(now));
    expect(isOverLimit(orgId, nextPeriod)).toBe(false);
  } finally {
    await cleanupOrg(pg, orgId);
  }
});

dbTest('a verdict nobody has refreshed for ten cycles stops being served', async () => {
  const { evaluateSpendLimits, isOverLimit, setUsageLimits, GATE_MAX_AGE_MS, __resetSpendGate } = await import('./spendLimits');
  __resetSpendGate();
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await setUsageLimits(orgId, 1_000, null);
    await seedUsage(orgId, 5_000, new Date());
    await evaluateSpendLimits([orgId]);

    const now = Date.now();
    expect(isOverLimit(orgId, now)).toBe(true);
    // One cycle late is still trusted — a single missed sweep is a blip.
    expect(isOverLimit(orgId, now + 90_000)).toBe(true);
    // Past the window it is not an answer any more, and fail-open is this
    // cache's documented contract everywhere else.
    expect(isOverLimit(orgId, now + GATE_MAX_AGE_MS + 1_000)).toBe(false);
  } finally {
    await cleanupOrg(pg, orgId);
  }
});

dbTest('staleness is counted, not silent', async () => {
  const { evaluateSpendLimits, isOverLimit, setUsageLimits, spendGateDiagnostics,
          GATE_MAX_AGE_MS, __resetSpendGate } = await import('./spendLimits');
  __resetSpendGate();
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await setUsageLimits(orgId, 1_000, null);
    await seedUsage(orgId, 5_000, new Date());
    await evaluateSpendLimits([orgId]);

    const now = Date.now();
    expect(spendGateDiagnostics(now).blocked).toBeGreaterThanOrEqual(1);
    expect(spendGateDiagnostics(now).stale).toBe(0);

    isOverLimit(orgId, now + GATE_MAX_AGE_MS + 1_000);
    expect(spendGateDiagnostics(now).staleOpenedByAge).toBe(1);

    const d = new Date(now);
    isOverLimit(orgId, MONTH(d.getUTCFullYear(), d.getUTCMonth() + 1) + 60_000);
    expect(spendGateDiagnostics(now).staleOpenedByPeriod).toBe(1);

    // Diagnostics are per-fleet counters, never per-org series.
    const keys = Object.keys(spendGateDiagnostics(now)).sort();
    expect(keys).toEqual(['blocked', 'entries', 'oldestMs', 'stale', 'staleOpenedByAge', 'staleOpenedByPeriod']);
  } finally {
    await cleanupOrg(pg, orgId);
  }
});

dbTest('an under-limit org is never blocked, stale or not', async () => {
  const { evaluateSpendLimits, isOverLimit, setUsageLimits, GATE_MAX_AGE_MS, __resetSpendGate } = await import('./spendLimits');
  __resetSpendGate();
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await setUsageLimits(orgId, 1_000_000_000, null);
    await seedUsage(orgId, 5_000, new Date());
    await evaluateSpendLimits([orgId]);
    const now = Date.now();
    expect(isOverLimit(orgId, now)).toBe(false);
    expect(isOverLimit(orgId, now + GATE_MAX_AGE_MS + 1_000)).toBe(false);
  } finally {
    await cleanupOrg(pg, orgId);
  }
});

dbTest('the per-member gate carries the same identity', async () => {
  const { setUserLimit, isUserOverLimit, evaluateUserSpendLimits,
          userSpendGateDiagnostics, __resetUserSpendGate } = await import('./userSpendLimits');
  const { GATE_MAX_AGE_MS, monthStartMs } = await import('./spendLimits');
  __resetUserSpendGate();
  const orgId = await makeOrg(pg);
  const userId = `usr_gate_${process.pid}_${Date.now().toString(36)}`;
  try {
    await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
             VALUES (${userId}, 'gate', ${userId + '@example.test'}, false, now(), now())`;
    await pg`INSERT INTO billing_events
      (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
      VALUES (${'bill_' + ulid()}, ${orgId}, ${'sbx_gate_' + ulid()}, ${userId},
              'sandbox.uptime', 'cpu', NULL, 5000, 1, now())`;
    await setUserLimit(orgId, userId, 1_000);
    await evaluateUserSpendLimits();

    const now = Date.now();
    expect(isUserOverLimit(orgId, userId, now)).toBe(true);
    expect(isUserOverLimit(orgId, userId, now + GATE_MAX_AGE_MS + 1_000)).toBe(false);
    const d = new Date(now);
    const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) + 60_000;
    expect(monthStartMs(next)).not.toBe(monthStartMs(now));
    expect(isUserOverLimit(orgId, userId, next)).toBe(false);
    expect(userSpendGateDiagnostics(now).staleOpenedByAge).toBe(1);
    expect(userSpendGateDiagnostics(now).staleOpenedByPeriod).toBe(1);
  } finally {
    await pg`DELETE FROM user_spend_limits WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
    await pg`DELETE FROM bauth_user WHERE id = ${userId}`;
  }
});
