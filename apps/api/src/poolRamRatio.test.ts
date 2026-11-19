// overcommit.ram_alloc_ratio_by_pool — validation, and the guarantee that an
// empty map (the default) is today's behaviour exactly. The per-pool ceilings
// themselves are exercised against real Postgres in
// scheduler.poolRamRatio.int.test.ts.

import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configValidationError, effectiveConfig, K, validatePoolRamRatios } from './config';
import { poolRamRatios, ramAllocRatio, ramAllocRatioFor, ramAllocRatioSql, residentStartFits } from './scheduler';
import { allocationHeadroom } from './adminCapacity';

const render = (frag: any) => new PgDialect().sqlToQuery(frag);

test('the key is registered as json, default {}, under overcommit', () => {
  const def = effectiveConfig().find((d) => d.key === K.RAM_ALLOC_RATIO_BY_POOL)!;
  expect(def).toBeDefined();
  expect(def.type).toBe('json');
  expect(def.default).toEqual({});
  expect(def.category).toBe('overcommit');
});

test('valid maps are accepted', () => {
  expect(validatePoolRamRatios({})).toBeNull();
  expect(validatePoolRamRatios({ fast: 2.5 })).toBeNull();
  expect(validatePoolRamRatios({ fast: 0.5, 'ci-2': 4 })).toBeNull();
});

test('invalid maps are rejected, with a reason', () => {
  const bad: unknown[] = [
    null, [], 'fast', 2.5,
    { general: 1.2 },               // the shared fleet keeps the global knob
    { fast: 4.01 }, { fast: 0.49 }, // out of [0.5, 4.0]
    { fast: '2.5' }, { fast: null }, { fast: NaN }, { fast: Infinity }, { fast: { r: 2 } },
    { Fast: 2 }, { 'bad pool': 2 }, { '': 2 }, { ['x'.repeat(33)]: 2 },
  ];
  for (const v of bad) {
    expect(validatePoolRamRatios(v), JSON.stringify(v)).toBeString();
  }
});

test('the registry validator runs on the write path (configValidationError)', () => {
  const def = { type: 'json' as const, default: {}, validate: validatePoolRamRatios, category: 'overcommit', description: '' };
  expect(configValidationError(def as any, { fast: 2.5 })).toBeNull();
  expect(configValidationError(def as any, { fast: 9 })).toContain('[0.5, 4]');
  expect(configValidationError(def as any, { general: 1 })).toContain('general');
});

test('empty map = today: every pool reads the global ratio and the SQL is unchanged', () => {
  expect(poolRamRatios()).toEqual({});
  expect(ramAllocRatioFor('fast')).toBe(ramAllocRatio());
  expect(ramAllocRatioFor('general')).toBe(ramAllocRatio());
  expect(ramAllocRatioFor(null)).toBe(ramAllocRatio());
  const q = render(ramAllocRatioSql());
  expect(q.sql).toBe('$1::float8');
  expect(q.params).toEqual([ramAllocRatio()]);
});

test('residentStartFits takes the host pool (and with an empty map behaves as before)', () => {
  const h = { cpuTotal: 64, cpuAllocated: 0, ramTotalMb: 65536, ramAllocatedMb: 60000,
    diskTotalGb: 1000, diskAllocatedGb: 0, metadata: { mem_used_pct: 40 }, pool: 'fast' };
  // 0.8 × 65536 = 52428 < 60000 + 4096 and raw free 5536 ≥ 4096 → fits on raw.
  expect(residentStartFits(h, { cpu: 1, ramMb: 4096, diskGb: 1 })).toBe(true);
  expect(residentStartFits(h, { cpu: 1, ramMb: 8192, diskGb: 1 })).toBe(false);
});

test('allocationHeadroom accepts a per-host ratio', () => {
  const host = (pool: string) => ({ cpu_total: 64, cpu_allocated: 0, ram_total_mb: 10000, ram_allocated_mb: 0, placement_healthy: true, pool });
  const r = allocationHeadroom([host('general'), host('fast')], (h) => (h.pool === 'fast' ? 2.5 : 0.8), 1, 1000, 1);
  expect(r.hosts.map((h) => h.ram_limit_mb)).toEqual([8000, 25000]);
  // A plain number still works exactly as before.
  expect(allocationHeadroom([host('fast')], 0.8, 1, 1000, 1).hosts[0].ram_limit_mb).toBe(8000);
});

// THE ONE RULE. Placement, its atomic re-check, reserveCapacity and every
// capacity view must compute the RAM ceiling the same way, or the scheduler
// offers a host work its own admission check then refuses. Fenced at the
// source: no RAM ceiling may multiply by the bare global ratio any more.
test('no call site multiplies RAM by the bare global ratio', () => {
  const files = ['scheduler.ts', 'status.ts', 'publicCapacity.ts', 'workerFleetHost.ts',
    'templatePrewarm.ts', 'api/admin.ts'];
  for (const f of files) {
    const src = readFileSync(join(import.meta.dir, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src, f).not.toContain('${ramAllocRatio()}');
    expect(src, f).not.toMatch(/ramAllocRatio\(\),/);
    expect(src, f).not.toMatch(/\* ramAllocRatio\(\)/);
  }
});
