// Per-SANDBOX spec ceiling guard (max size of ONE sandbox, 2026-07-23).
//
// A default/free org could previously spawn a fully-maxed 16 vCPU / 32 GiB / 100 GB
// sandbox — the create-schema max was a single global cap identical for every tier, so
// free == enterprise on per-sandbox size. This adds a per-org/tier spec ceiling
// (maxCpu/maxRamMb/maxDiskGb), resolved from the SAME app_config tier system as the
// count caps (default → tier → explicit override), enforced on create + resize
// (api/sandboxes.ts overSpecCap, asserted by comment not re-run here). The DEFAULT
// equals the create-schema max, so with no tier/override configured this is a no-op
// (byte-identical to before); an operator LOWERS a tier to actually cap it, no deploy.
//
// This drives the REAL resolver to lock in the numbers those gates read. Same
// stubbed-db harness as orgLimits.caps.test.ts. No Postgres.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { orgSpecLimits, loadConfig } = await import('./config');

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

const ORG = 'org_spec_test';

beforeAll(async () => { await seed([]); });

test('DEFAULT spec caps equal the create-schema max (no-op until a tier lowers them)', async () => {
  await seed([]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(16);
  expect(lim.maxRamMb).toBe(32768);
  expect(lim.maxDiskGb).toBe(100);
});

test('free tier caps a sandbox SMALL — a default/free org cannot spawn a monster', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'free' } } }]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(2);
  expect(lim.maxRamMb).toBe(2048);
  expect(lim.maxDiskGb).toBe(10);
  // and it is strictly below the global/enterprise ceiling
  expect(lim.maxCpu).toBeLessThan(16);
  expect(lim.maxRamMb).toBeLessThan(32768);
});

test('pro sits between free and enterprise', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(8);
  expect(lim.maxRamMb).toBe(16384);
  expect(lim.maxDiskGb).toBe(50);
});

test('enterprise keeps the full range (Kortix must not regress)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise' } } }]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(16);
  expect(lim.maxRamMb).toBe(32768);
  expect(lim.maxDiskGb).toBe(100);
});

test('an explicit per-org number OVERRIDES its tier (operator bump, no deploy)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'free', maxCpu: 6 } } }]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(6);        // explicit override
  expect(lim.maxRamMb).toBe(2048);   // still from the free tier
});

test('an absent org falls back to the (no-op) defaults', async () => {
  await seed([{ key: 'limits.org_overrides', value: { some_other_org: { tier: 'free' } } }]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(16);
  expect(lim.maxRamMb).toBe(32768);
  expect(lim.maxDiskGb).toBe(100);
});

test('a malformed override / zero / negative never removes the cap (fails safe to default)', async () => {
  await seed([{ key: 'limits.org_overrides', value: 'not-an-object' as any }]);
  const a = orgSpecLimits(ORG);
  expect(a.maxCpu).toBe(16);
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { maxCpu: 0, maxRamMb: -5 } } }]);
  const b = orgSpecLimits(ORG);
  expect(b.maxCpu).toBe(16);      // 0 ignored → default, never "unlimited"
  expect(b.maxRamMb).toBe(32768); // negative ignored → default
});

test('a custom tier only tightens what it sets; unset fields fall through to default', async () => {
  await seed([
    { key: 'limits.tiers', value: { team: { maxCpu: 4 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'team' } } },
  ]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(4);          // from the custom tier
  expect(lim.maxRamMb).toBe(32768);    // unset → global default
  expect(lim.maxDiskGb).toBe(100);
});
