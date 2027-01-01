// No org has an unlimited pool, and the spawn-lock skip follows the flag alone.
//
// Prod 2026-11-02: three orgs resolved to an aggregate pool of 0 = "unlimited"
// (tiers enterprise and ultra, and one explicit override). One of them spilled
// 1.3 TB of CI runners onto the shared fleet, and every 12 GB create of another
// org was refused for four hours. orgPoolLimits() now resolves every field to a
// positive number: override, stored tier, registry tier, global default — the
// first POSITIVE value wins. The write paths refuse a 0.
//
// The create tx's per-org spawn lock used to be skipped only for an unlimited
// org, because the pool count inside the tx needs the lock. The pool is now
// admitted atomically before the tx (sandbox_spawn_admit_pool), so the lock is
// skipped for every org when limits.spawn_skip_lock_unlimited_orgs is on.
//
// Drives the REAL resolver against seeded config. No Postgres.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { shouldSkipSpawnLock, orgPoolLimits, tierPoolCap, unlimitedPoolWriteError, orgMaxSandboxes, orgIsAutoManaged, loadConfig } = await import('./config');
const { limitsForTier } = await import('./tierUpgrade');

const FLAG = 'limits.spawn_skip_lock_unlimited_orgs';
const ORG = 'org_pool_finite_test';

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

const finite = (p: { maxTotalCpu: number; maxTotalRamMb: number; maxTotalDiskGb: number }) =>
  p.maxTotalCpu > 0 && p.maxTotalRamMb > 0 && p.maxTotalDiskGb > 0
  && Number.isFinite(p.maxTotalCpu) && Number.isFinite(p.maxTotalRamMb) && Number.isFinite(p.maxTotalDiskGb);

beforeAll(async () => { await seed([]); });

test('enterprise and ultra resolve to their FINITE registry pools, not unlimited', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise' } } }]);
  expect(orgPoolLimits(ORG)).toEqual({ maxTotalCpu: 512, maxTotalRamMb: 1048576, maxTotalDiskGb: 16000, maxTotalGpus: 16 });
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'ultra' } } }]);
  expect(orgPoolLimits(ORG)).toEqual({ maxTotalCpu: 1024, maxTotalRamMb: 2097152, maxTotalDiskGb: 32000, maxTotalGpus: 32 });
});

test('a STORED 0 never means unlimited: tier 0 falls to the registry tier, override 0 to the tier', async () => {
  // The prod shape before migration 0168: enterprise stored with 0/0/0.
  await seed([
    { key: 'limits.tiers', value: { enterprise: { inflight: 50, maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 0 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise' } } },
  ]);
  expect(orgPoolLimits(ORG)).toEqual({ maxTotalCpu: 512, maxTotalRamMb: 1048576, maxTotalDiskGb: 16000, maxTotalGpus: 16 });

  // An explicit per-org 0 (the CI runners' shape) inherits its tier, field by field.
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro', maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 500 } } }]);
  expect(orgPoolLimits(ORG)).toEqual({ maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 500, maxTotalGpus: 4 });

  // A custom tier that names no pool, and one with a 0: the global default.
  await seed([
    { key: 'limits.tiers', value: { 'ci-runners': { inflight: 200 }, zeroed: { maxTotalCpu: 0 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'ci-runners' }, other: { tier: 'zeroed' } } },
  ]);
  expect(finite(orgPoolLimits(ORG))).toBe(true);
  expect(finite(orgPoolLimits('other'))).toBe(true);
});

test('a custom tier with positive numbers is used as written', async () => {
  await seed([
    { key: 'limits.tiers', value: { 'ci-runners': { maxTotalCpu: 384, maxTotalRamMb: 1048576, maxTotalDiskGb: 8000 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'ci-runners' } } },
  ]);
  expect(orgPoolLimits(ORG)).toEqual({ maxTotalCpu: 384, maxTotalRamMb: 1048576, maxTotalDiskGb: 8000, maxTotalGpus: 2 });
  expect(tierPoolCap('ci-runners', 'maxTotalRamMb')).toBe(1048576);
});

test('every resolver that reports a pool reports a finite one', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise', maxTotalCpu: 0 } } }]);
  expect(finite(orgPoolLimits(ORG))).toBe(true);
  expect(orgMaxSandboxes(ORG)).toBeGreaterThan(0);
  for (const t of ['free', 't1', 't4', 'pro', 'enterprise', 'ultra', 'no-such-tier']) {
    const l = limitsForTier(t);
    expect(l.poolCpu > 0 && l.poolRamMb > 0 && l.poolDiskGb > 0).toBe(true);
  }
});

test('writes refuse an unlimited pool: 0, negative, or non-numeric', () => {
  expect(unlimitedPoolWriteError('set', { maxTotalCpu: 0 })).toMatch(/positive integer/);
  expect(unlimitedPoolWriteError('set', { maxTotalRamMb: -1 })).toMatch(/positive integer/);
  expect(unlimitedPoolWriteError('set', { maxTotalDiskGb: 'unlimited' })).toMatch(/positive integer/);
  expect(unlimitedPoolWriteError('tiers["x"]', { maxTotalCpu: 64, maxTotalRamMb: 131072 })).toBeNull();
  // A field that is not set is not a write of "unlimited": it inherits.
  expect(unlimitedPoolWriteError('set', { tier: 'pro' })).toBeNull();
});

test('the spawn-lock skip follows the flag alone, for every org', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }]);
  expect(shouldSkipSpawnLock(ORG)).toBe(false);
  await seed([{ key: FLAG, value: true }, { key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }]);
  expect(shouldSkipSpawnLock(ORG)).toBe(true);
  expect(shouldSkipSpawnLock('org_unlisted')).toBe(true);
});

test('GPUs: 2 without a plan, the tier\'s number, then the org\'s own; a stored 0 is neither none nor unlimited', async () => {
  const gpus = async (entry?: Record<string, unknown>, tiers?: Record<string, unknown>) => {
    await seed([...(entry ? [{ key: 'limits.org_overrides', value: { [ORG]: entry } }] : []), ...(tiers ? [{ key: 'limits.tiers', value: tiers }] : [])]);
    return orgPoolLimits(ORG).maxTotalGpus;
  };
  expect(await gpus()).toBe(2);
  const byTier: Record<string, number> = { free: 2, t1: 2, t2: 4, pro: 4, t3: 8, t4: 8, t5: 16, enterprise: 16, ultra: 32 };
  for (const [tier, n] of Object.entries(byTier)) expect([tier, await gpus({ tier })]).toEqual([tier, n]);
  // Tiers stored before the field existed, as prod's are.
  expect(await gpus({ tier: 't3' }, { t3: { maxTotalCpu: 128 } })).toBe(8);
  expect(await gpus({ tier: 'mine' }, { mine: { maxTotalCpu: 128 } })).toBe(2);
  expect(await gpus({ tier: 't3', maxTotalGpus: 1 })).toBe(1);
  for (const v of [0, -1, null, 'unlimited']) expect([v, await gpus({ tier: 't3', maxTotalGpus: v })]).toEqual([v, 8]);
  expect(await gpus({ tier: 'x' }, { x: { maxTotalGpus: 0 } })).toBe(2);
  expect(unlimitedPoolWriteError('set', { maxTotalGpus: 0 })).toMatch(/turn its GPU access off/);
});

test('a GPU number alone leaves the org on its automatic tier; a vCPU number does not', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { maxTotalGpus: 6 } } }]);
  expect([orgIsAutoManaged(ORG), orgPoolLimits(ORG).maxTotalGpus]).toEqual([true, 6]);
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { maxTotalCpu: 6 } } }]);
  expect(orgIsAutoManaged(ORG)).toBe(false);
});
