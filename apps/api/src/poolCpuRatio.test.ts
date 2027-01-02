// overcommit.cpu_alloc_ratio_by_pool — validation, and the guarantee that an
// empty map (the default) is today's behaviour exactly. The CPU twin of
// poolRamRatio.test.ts. The per-pool ceilings themselves are exercised against
// real Postgres in scheduler.poolCpuRatio.int.test.ts.

import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configValidationError, effectiveConfig, K, REGISTRY, validatePoolCpuRatios } from './config';
import { cpuAllocRatio, cpuAllocRatioFor, cpuAllocRatioSql, poolCpuRatios, residentStartFits } from './scheduler';
import { allocationHeadroom } from './adminCapacity';

const render = (frag: any) => new PgDialect().sqlToQuery(frag);

test('the key is registered as json, default {}, under overcommit', () => {
  const def = effectiveConfig().find((d) => d.key === K.CPU_ALLOC_RATIO_BY_POOL)!;
  expect(def).toBeDefined();
  expect(def.type).toBe('json');
  expect(def.default).toEqual({});
  expect(def.category).toBe('overcommit');
});

test('the global key keeps its own [1, 16] range', () => {
  const def = effectiveConfig().find((d) => d.key === K.CPU_ALLOC_RATIO)!;
  expect([def.min, def.max]).toEqual([1, 16]);
});

test('valid maps are accepted, including ratios BELOW 1', () => {
  expect(validatePoolCpuRatios({})).toBeNull();
  // cpu_total is online cores × PT_CPU_OVERCOMMIT (5): 0.2 = 1 vCPU per core.
  expect(validatePoolCpuRatios({ fast: 0.2 })).toBeNull();
  expect(validatePoolCpuRatios({ fast: 0.4 })).toBeNull();
  expect(validatePoolCpuRatios({ fast: 0.1, 'ci-2': 16 })).toBeNull();
});

test('invalid maps are rejected, with a reason', () => {
  const bad: unknown[] = [
    null, [], 'fast', 0.4,
    { general: 0.4 },                // the shared fleet keeps the global knob
    { fast: 16.01 }, { fast: 0.09 }, { fast: 0 }, { fast: -1 }, // out of [0.1, 16]
    { fast: '0.4' }, { fast: null }, { fast: NaN }, { fast: Infinity }, { fast: { r: 2 } },
    { Fast: 2 }, { 'bad pool': 2 }, { '': 2 }, { ['x'.repeat(33)]: 2 },
  ];
  for (const v of bad) {
    expect(validatePoolCpuRatios(v), JSON.stringify(v)).toBeString();
  }
});

test('the registry validator runs on the write path (configValidationError)', () => {
  // The registry's own definition, so a registry entry without the validator fails here.
  const def = REGISTRY[K.CPU_ALLOC_RATIO_BY_POOL];
  expect(def.validate).toBe(validatePoolCpuRatios);
  expect(configValidationError(def, { fast: 0.4 })).toBeNull();
  expect(configValidationError(def, { fast: 17 })).toContain('[0.1, 16]');
  expect(configValidationError(def, { general: 0.4 })).toContain('general');
});

test('empty map = today: every pool reads the global ratio and the SQL is unchanged', () => {
  expect(poolCpuRatios()).toEqual({});
  expect(cpuAllocRatioFor('fast')).toBe(cpuAllocRatio());
  expect(cpuAllocRatioFor('general')).toBe(cpuAllocRatio());
  expect(cpuAllocRatioFor(null)).toBe(cpuAllocRatio());
  // Exactly the old `${cpuAllocRatio()}::float8` — the cast is load-bearing
  // (cpuAllocRatio.float8.test.ts): cpu_total is an INTEGER column.
  const q = render(cpuAllocRatioSql());
  expect(q.sql).toBe('$1::float8');
  expect(q.params).toEqual([cpuAllocRatio()]);
});

test('residentStartFits takes the host pool (and with an empty map behaves as before)', () => {
  const h = { cpuTotal: 80, cpuAllocated: 79, ramTotalMb: 65536, ramAllocatedMb: 0,
    diskTotalGb: 1000, diskAllocatedGb: 0, metadata: { mem_used_pct: 40 }, pool: 'fast' };
  // Global 1.0 × 80 = 80: one more vCPU fits, two do not.
  expect(residentStartFits(h, { cpu: 1, ramMb: 1024, diskGb: 1 })).toBe(true);
  expect(residentStartFits(h, { cpu: 2, ramMb: 1024, diskGb: 1 })).toBe(false);
});

test('allocationHeadroom accepts a per-host CPU ratio', () => {
  const host = (pool: string) => ({ cpu_total: 80, cpu_allocated: 0, ram_total_mb: 1_000_000, ram_allocated_mb: 0, placement_healthy: true, pool });
  // RAM is plentiful, so the 1-vCPU slots are CPU-bound: cpu_total × ratio.
  const r = allocationHeadroom([host('general'), host('fast')], 1, (h) => (h.pool === 'fast' ? 0.4 : 1), 1000, 1);
  expect(r.hosts.map((h) => h.headroom_std)).toEqual([80, 32]);
  expect(r.headroom).toBe(112);
  // A plain number still works exactly as before.
  expect(allocationHeadroom([host('fast')], 1, 1, 1000, 1).hosts[0].headroom_std).toBe(80);
});

// THE ONE RULE. Placement, its atomic re-check, scheduleOnHost, reserveCapacity
// and every capacity view must compute the CPU ceiling the same way, or the
// scheduler offers a host work its own admission check then refuses. Fenced at
// the source: no CPU ceiling may multiply by the bare global ratio any more.
test('no call site multiplies CPU by the bare global ratio', () => {
  const files = ['scheduler.ts', 'status.ts', 'publicCapacity.ts', 'workerFleetHost.ts',
    'templatePrewarm.ts', 'api/admin.ts', 'server.ts', 'orgPool.ts', 'capacitySampler.ts',
    'seedBaker.ts', 'adminCapacity.ts', 'capacityPlan.ts',
    'browsers/capacity.ts', 'browsers/poolCapacity.ts', 'browsers/service.ts'];
  for (const f of files) {
    const src = readFileSync(join(import.meta.dir, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src, f).not.toContain('${cpuAllocRatio()}');
    expect(src, f).not.toMatch(/cpuAllocRatio\(\),/);
    expect(src, f).not.toMatch(/\* cpuAllocRatio\(\)/);
    // A hoisted global, multiplied later (orgPool.ts and server.ts did this).
    if (f !== 'scheduler.ts') expect(src, f).not.toMatch(/=\s*cpuAllocRatio\(\);/);
  }
  // scheduler.ts keeps the global only as the fallback inside the per-pool helpers.
  const sched = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  expect((sched.match(/cpuAllocRatio\(\)/g) ?? []).length).toBe(2);
});
