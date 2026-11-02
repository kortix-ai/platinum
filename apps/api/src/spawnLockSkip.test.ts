// Spawn-lock skip predicate (create-pickup perf lever, 2026-10).
//
// The sandbox-create tx takes pg_advisory_xact_lock('sbx-spawn:<org>:<region>')
// (api/sandboxes.ts), which SERIALIZES same-org same-region creates and is the
// measured source of create-pickup p90 for one high-volume unlimited-pool org.
// shouldSkipSpawnLock() decides whether a given org skips that lock. It MUST be:
//   - OFF by default (flag absent) for EVERY org — fail-safe, current behaviour;
//   - ON only when the flag is set AND the org's pool is unlimited on EVERY
//     dimension (the same predicate poolViolation() keys its no-op on);
//   - never ON for a finite-pool org, even with the flag set (the lock still
//     backstops that org's aggregate pool count).
//
// This drives the REAL resolver against seeded config so the numbers the create
// path reads are locked in. Same stubbed-db harness as orgLimits.caps.test.ts.
// No Postgres.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { shouldSkipSpawnLock, orgPoolUnlimited, poolIsUnlimited, loadConfig } = await import('./config');

const FLAG = 'limits.spawn_skip_lock_unlimited_orgs';
const ORG = 'org_spawn_lock_test';

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

// Pool shapes resolved via limits.org_overrides. enterprise → 0/0/0 (unlimited);
// an explicit per-field 0 is also "unlimited" on that dimension; the free default
// (no override) is a FINITE 32/65536/320 pool.
const UNLIMITED_ENTERPRISE = { [ORG]: { tier: 'enterprise' } };
const UNLIMITED_EXPLICIT   = { [ORG]: { maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 0 } };
const FINITE_PRO           = { [ORG]: { tier: 'pro' } };
const FINITE_PARTIAL       = { [ORG]: { maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 320 } }; // disk still capped

beforeAll(async () => { await seed([]); });

test('poolIsUnlimited: true only when ALL three dimensions are <= 0', () => {
  expect(poolIsUnlimited({ maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 0 })).toBe(true);
  expect(poolIsUnlimited({ maxTotalCpu: 32, maxTotalRamMb: 65536, maxTotalDiskGb: 320 })).toBe(false);
  // A single finite dimension keeps the pool finite — the lock must stay.
  expect(poolIsUnlimited({ maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 320 })).toBe(false);
  expect(poolIsUnlimited({ maxTotalCpu: 0, maxTotalRamMb: 65536, maxTotalDiskGb: 0 })).toBe(false);
});

test('FLAG OFF (default): the lock is ALWAYS taken, even for an unlimited-pool org', async () => {
  await seed([{ key: 'limits.org_overrides', value: UNLIMITED_ENTERPRISE }]);
  expect(orgPoolUnlimited(ORG)).toBe(true);          // org IS unlimited
  expect(shouldSkipSpawnLock(ORG)).toBe(false);      // …but flag is off → still locks

  await seed([{ key: 'limits.org_overrides', value: FINITE_PRO }]);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);

  // Absent org (free default, finite pool), flag absent → locks.
  await seed([]);
  expect(orgPoolUnlimited(ORG)).toBe(false);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);
});

test('FLAG ON + UNLIMITED pool → skip (enterprise tier OR explicit 0/0/0)', async () => {
  await seed([{ key: FLAG, value: true }, { key: 'limits.org_overrides', value: UNLIMITED_ENTERPRISE }]);
  expect(orgPoolUnlimited(ORG)).toBe(true);
  expect(shouldSkipSpawnLock(ORG)).toBe(true);

  await seed([{ key: FLAG, value: true }, { key: 'limits.org_overrides', value: UNLIMITED_EXPLICIT }]);
  expect(shouldSkipSpawnLock(ORG)).toBe(true);
});

test('FLAG ON + FINITE pool → STILL locks (pro tier, free default, or a partially-capped pool)', async () => {
  await seed([{ key: FLAG, value: true }, { key: 'limits.org_overrides', value: FINITE_PRO }]);
  expect(orgPoolUnlimited(ORG)).toBe(false);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);

  // Free default (no override) — a FINITE 32/65536/320 pool.
  await seed([{ key: FLAG, value: true }]);
  expect(orgPoolUnlimited(ORG)).toBe(false);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);

  // Unlimited on cpu+ram but NOT disk → finite → lock stays.
  await seed([{ key: FLAG, value: true }, { key: 'limits.org_overrides', value: FINITE_PARTIAL }]);
  expect(orgPoolUnlimited(ORG)).toBe(false);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);
});

test('FLAG ON but org UNLISTED (free default) never skips — the fix is scoped to unlimited orgs only', async () => {
  await seed([{ key: FLAG, value: true }, { key: 'limits.org_overrides', value: { some_other_org: { tier: 'enterprise' } } }]);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);
});
