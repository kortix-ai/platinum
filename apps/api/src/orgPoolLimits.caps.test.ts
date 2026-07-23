// Per-ORG aggregate resource POOL guard (Daytona model, 2026-07-23). The pool caps the
// TOTAL vCPU/RAM an org may have RUNNING at once (orgPoolLimits: override > tier >
// default). 0 = UNLIMITED — and unlike the count/spec caps, 0 is a MEANINGFUL value here
// (enterprise is unlimited), so the resolver must treat a finite >= 0 tier/override value
// as authoritative and NOT fall through to the default on 0. Enforced in the spawn
// advisory lock + resize + start (sandboxes.ts poolViolation; asserted by comment).
// Same stubbed-db harness as orgLimits.caps.test.ts. No Postgres.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { orgPoolLimits, loadConfig } = await import('./config');

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}
const ORG = 'org_pool_test';
beforeAll(async () => { await seed([]); });

test('DEFAULT pool is UNLIMITED (0/0) — a no-op until a tier sets a ceiling', async () => {
  await seed([]);
  const p = orgPoolLimits(ORG);
  expect(p.maxTotalCpu).toBe(0);
  expect(p.maxTotalRamMb).toBe(0);
});

test('free tier caps the aggregate pool (32 vCPU / 64 GiB)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'free' } } }]);
  const p = orgPoolLimits(ORG);
  expect(p.maxTotalCpu).toBe(32);
  expect(p.maxTotalRamMb).toBe(65536);
});

test('pro tier is higher (128 vCPU / 256 GiB)', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }]);
  const p = orgPoolLimits(ORG);
  expect(p.maxTotalCpu).toBe(128);
  expect(p.maxTotalRamMb).toBe(262144);
});

test('enterprise pool is UNLIMITED (0) — Kortix is never gated', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'enterprise' } } }]);
  const p = orgPoolLimits(ORG);
  expect(p.maxTotalCpu).toBe(0);      // 0 = unlimited, NOT fallen through to a default
  expect(p.maxTotalRamMb).toBe(0);
});

test('a tier maxTotalCpu:0 resolves to 0 (unlimited), NOT the default — 0 is authoritative', async () => {
  // The critical difference from count/spec caps: 0 must be KEPT, not treated as "unset".
  await seed([
    { key: 'limits.org_max_total_cpu', value: 999 },      // a non-zero DEFAULT
    { key: 'limits.tiers', value: { vip: { maxTotalCpu: 0, maxTotalRamMb: 0 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'vip' } } },
  ]);
  const p = orgPoolLimits(ORG);
  expect(p.maxTotalCpu).toBe(0);       // stayed 0 (unlimited), did NOT become 999
  expect(p.maxTotalRamMb).toBe(0);
});

test('an explicit per-org number overrides its tier', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'free', maxTotalCpu: 200 } } }]);
  const p = orgPoolLimits(ORG);
  expect(p.maxTotalCpu).toBe(200);     // explicit
  expect(p.maxTotalRamMb).toBe(65536); // still free
});

test('absent org + malformed map fall back to the (unlimited) default', async () => {
  await seed([{ key: 'limits.org_overrides', value: { other: { tier: 'free' } } }]);
  expect(orgPoolLimits(ORG).maxTotalCpu).toBe(0);
  await seed([{ key: 'limits.org_overrides', value: 'nonsense' as any }]);
  expect(orgPoolLimits(ORG).maxTotalCpu).toBe(0);
  // a negative value is invalid → falls through to default (never a nonsense cap)
  await seed([{ key: 'limits.org_max_total_cpu', value: 50 }, { key: 'limits.org_overrides', value: { [ORG]: { maxTotalCpu: -5 } } }]);
  expect(orgPoolLimits(ORG).maxTotalCpu).toBe(50);
});
