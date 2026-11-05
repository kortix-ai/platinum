// Per-org host-capacity caps guard (template count + DERIVED sandbox count, 2026-07).
//
// A single dev org once accumulated ~400 templates + thousands of sandboxes and
// filled a prod host to 100% disk (ENOSPC). Templates keep a per-org COUNT cap
// (stored artifacts, resolved from the app_config tier system: default → tier →
// explicit override). The sandbox COUNT is NOT a standalone knob (removed
// 2026-07-24) — it is DERIVED from the aggregate resource POOL ÷ the per-sandbox MIN
// floor (orgMaxSandboxes). A separate arbitrary count was redundant with the pool and
// could contradict it.
//
// Enforcement lives in the create paths (asserted by comment, not re-run here):
//   - templates.ts pickBuildHost(): used >= orgLimits(org).templates → 429.
//   - sandboxes.ts create tx:       the POOL gate (pool ÷ min bounds the count) + the
//     inflight burst guard — NO standalone count check anymore.
//
// This drives the REAL resolvers to lock in the numbers those gates read. Same
// stubbed-db harness as retention.clamp.test.ts. No Postgres.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { orgLimits, orgMaxSandboxes, loadConfig } = await import('./config');

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

const ORG = 'org_caps_test';

beforeAll(async () => { await seed([]); });

test('DEFAULT: templates capped low; sandbox count DERIVED from free pool ÷ min = 32', async () => {
  await seed([]);
  const { templates } = orgLimits(ORG);
  expect(templates).toBe(10);
  expect(templates).toBeLessThan(400);
  // free pool 32 vCPU / 65536 MB / 320 GB, min 1 vCPU / 256 MB / 1 GB
  // → min(32/1, 65536/256, 320/1) = min(32, 256, 320) = 32 (vCPU binds)
  expect(orgMaxSandboxes(ORG)).toBe(32);
});

test('enterprise: templates 500, sandbox count FINITE (no pool is unlimited)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise' } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(500);
  expect(lim.inflight).toBe(50);
  // Pool 512 vCPU / 1 TB / 16000 GB ÷ the 1 vCPU / 256 MB / 1 GB floor: CPU binds.
  expect(orgMaxSandboxes(ORG)).toBe(512);
});

test('pro: templates 50, sandbox count = pro pool ÷ min = 128', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(50);
  // pro pool 128 vCPU / 262144 MB / 2000 GB → min(128, 1024, 2000) = 128
  expect(orgMaxSandboxes(ORG)).toBe(128);
});

test('an explicit per-org template number OVERRIDES its tier (operator raise, no deploy)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro', templates: 300 } } }]);
  const lim = orgLimits(ORG);
  expect(lim.templates).toBe(300);            // explicit override
  expect(orgMaxSandboxes(ORG)).toBe(128);     // count still derived from the pro pool
});

test('the BINDING pool dimension wins, and a raised min LOWERS the derived count', async () => {
  // A tiny RAM pool binds below the CPU pool.
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { maxTotalCpu: 64, maxTotalRamMb: 4096, maxTotalDiskGb: 1000 } } }]);
  expect(orgMaxSandboxes(ORG)).toBe(16);      // min(64, 4096/256=16, 1000) = 16 (RAM binds)
  // Raise the per-sandbox min RAM → fewer sandboxes fit the same pool.
  await seed([
    { key: 'limits.min_ram_mb', value: 512 },
    { key: 'limits.org_overrides', value: { [ORG]: { maxTotalCpu: 64, maxTotalRamMb: 4096, maxTotalDiskGb: 1000 } } },
  ]);
  expect(orgMaxSandboxes(ORG)).toBe(8);        // 4096/512 = 8
});

test('an absent org falls back to the safe defaults', async () => {
  await seed([{ key: 'limits.org_overrides', value: { some_other_org: { tier: 'enterprise' } } }]);
  expect(orgLimits(ORG).templates).toBe(10);
  expect(orgMaxSandboxes(ORG)).toBe(32);
});

test('a malformed override map never removes a cap (fails safe to defaults)', async () => {
  await seed([{ key: 'limits.org_overrides', value: 'not-an-object' as any }]);
  expect(orgLimits(ORG).templates).toBe(10);
  expect(orgMaxSandboxes(ORG)).toBe(32);
});
