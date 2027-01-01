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

import { test, expect, mock, beforeAll, afterAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { orgSpecLimits, orgPoolLimits, sandboxSpecMin, loadConfig } = await import('./config');

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

const ORG = 'org_spec_test';

beforeAll(async () => { await seed([]); });
// CRITICAL: reset the SHARED config cache back to defaults after this file. bun runs the
// whole unit suite in ONE process, so leftover tier/pool caps here leak into other files'
// sandboxes.ts create paths (orgSpecLimits/orgPoolLimits/orgLimits all read this cache) —
// e.g. sandbox-lifecycle-drift's create then 429s on a stray pool cap. seed([]) restores
// the unlimited/default state so no other file inherits our seeds.
afterAll(async () => { await seed([]); });

test('DEFAULT (unassigned org) = the FREE tier, NOT unlimited', async () => {
  await seed([]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(2);       // a new/personal org is capped at free, not the schema max
  expect(lim.maxRamMb).toBe(2048);
  expect(lim.maxDiskGb).toBe(10);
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

test('an absent org falls back to the free defaults', async () => {
  await seed([{ key: 'limits.org_overrides', value: { some_other_org: { tier: 'free' } } }]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(2);
  expect(lim.maxRamMb).toBe(2048);
  expect(lim.maxDiskGb).toBe(10);
});

test('a malformed override / zero / negative never removes the cap (fails safe to default)', async () => {
  await seed([{ key: 'limits.org_overrides', value: 'not-an-object' as any }]);
  const a = orgSpecLimits(ORG);
  expect(a.maxCpu).toBe(2);
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { maxCpu: 0, maxRamMb: -5 } } }]);
  const b = orgSpecLimits(ORG);
  expect(b.maxCpu).toBe(2);      // 0 ignored → free default, never "unlimited"
  expect(b.maxRamMb).toBe(2048); // negative ignored → free default
});

test('a custom tier only tightens what it sets; unset fields fall through to default', async () => {
  await seed([
    { key: 'limits.tiers', value: { team: { maxCpu: 4 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'team' } } },
  ]);
  const lim = orgSpecLimits(ORG);
  expect(lim.maxCpu).toBe(4);          // from the custom tier
  expect(lim.maxRamMb).toBe(2048);     // unset → free default
  expect(lim.maxDiskGb).toBe(10);
});

// ── Aggregate resource POOL (orgPoolLimits) — same tier resolver, but 0 = UNLIMITED and
// 0 is AUTHORITATIVE (enterprise pool is unlimited so Kortix never trips). Kept in THIS
// file (not a separate one) on purpose: a 3rd file that independently mock.module's
// './db/client' collides in bun's shared test process (the mock is global/last-wins, so
// loadConfig reads the wrong file's rows) — sharing one mock + one seed avoids it. ─────
const POOL_ORG = 'org_pool_test';

test('pool: DEFAULT (unassigned org) = the FREE pool, NOT unlimited', async () => {
  await seed([]);
  const p = orgPoolLimits(POOL_ORG);
  expect(p.maxTotalCpu).toBe(32);       // a new/personal org is capped, only enterprise is unlimited
  expect(p.maxTotalRamMb).toBe(65536);
  expect(p.maxTotalDiskGb).toBe(320);
});

test('pool: free caps the aggregate (32 vCPU / 64 GiB)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [POOL_ORG]: { tier: 'free' } } }]);
  const p = orgPoolLimits(POOL_ORG);
  expect(p.maxTotalCpu).toBe(32);
  expect(p.maxTotalRamMb).toBe(65536);
  expect(p.maxTotalDiskGb).toBe(320);
});

test('pool: pro is higher (128 vCPU / 256 GiB)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [POOL_ORG]: { tier: 'pro' } } }]);
  const p = orgPoolLimits(POOL_ORG);
  expect(p.maxTotalCpu).toBe(128);
  expect(p.maxTotalRamMb).toBe(262144);
});

test('pool: enterprise is FINITE — no tier is unlimited (prod 2026-11-02)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [POOL_ORG]: { tier: 'enterprise' } } }]);
  const p = orgPoolLimits(POOL_ORG);
  expect(p.maxTotalCpu).toBe(512);
  expect(p.maxTotalRamMb).toBe(1048576);
  expect(p.maxTotalDiskGb).toBe(16000);
});

test('pool: a tier maxTotalCpu:0 is NOT unlimited — it falls through to the default', async () => {
  await seed([
    { key: 'limits.org_max_total_cpu', value: 999 },
    { key: 'limits.tiers', value: { vip: { maxTotalCpu: 0, maxTotalRamMb: 0 } } },
    { key: 'limits.org_overrides', value: { [POOL_ORG]: { tier: 'vip' } } },
  ]);
  const p = orgPoolLimits(POOL_ORG);
  expect(p.maxTotalCpu).toBe(999);
  expect(p.maxTotalRamMb).toBe(65536);
});

test('pool: an explicit per-org number overrides its tier', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [POOL_ORG]: { tier: 'free', maxTotalCpu: 200 } } }]);
  const p = orgPoolLimits(POOL_ORG);
  expect(p.maxTotalCpu).toBe(200);
  expect(p.maxTotalRamMb).toBe(65536);
});

test('pool: absent org / malformed / negative fall back to the default', async () => {
  await seed([{ key: 'limits.org_overrides', value: { other: { tier: 'free' } } }]);
  expect(orgPoolLimits(POOL_ORG).maxTotalCpu).toBe(32);   // free default, not unlimited
  await seed([{ key: 'limits.org_max_total_cpu', value: 50 }, { key: 'limits.org_overrides', value: { [POOL_ORG]: { maxTotalCpu: -5 } } }]);
  expect(orgPoolLimits(POOL_ORG).maxTotalCpu).toBe(50);
});

// ── Per-sandbox FLOOR (sandboxSpecMin) — GLOBAL boot-safety minimum, admin-tunable. ────
test('min: DEFAULT floor is a bootable minimum (1 vCPU / 256 MB / 1 GB)', async () => {
  await seed([]);
  const m = sandboxSpecMin();
  expect(m.cpu).toBe(1);
  expect(m.ramMb).toBe(256);
  expect(m.diskGb).toBe(1);
});

test('min: operator can raise the floor live (no deploy)', async () => {
  await seed([{ key: 'limits.min_ram_mb', value: 1024 }, { key: 'limits.min_cpu', value: 2 }]);
  const m = sandboxSpecMin();
  expect(m.cpu).toBe(2);
  expect(m.ramMb).toBe(1024);
  expect(m.diskGb).toBe(1);   // unset → default
});

import { readFileSync as _rf } from 'node:fs';
import { join as _join } from 'node:path';
test('min: the floor is enforced on BOTH create and resize (source fence)', () => {
  const src = _rf(_join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const calls = (src.match(/belowSpecMin\(/g) || []).length;
  // one helper def + at least one call in create + one in resize
  expect(calls).toBeGreaterThanOrEqual(3);
  expect(src.includes("code: 'spec_below_minimum'") || src.includes("'spec_below_minimum'")).toBe(true);
});
