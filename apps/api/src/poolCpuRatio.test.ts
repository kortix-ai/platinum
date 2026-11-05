// overcommit.cpu_alloc_ratio_by_pool — validation, and the guarantee that an
// empty map (the default) is today's behaviour exactly.

import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configValidationError, effectiveConfig, K, validatePoolCpuRatios } from './config';
import { cpuAllocRatio, cpuAllocRatioFor, cpuAllocRatioSql, poolCpuRatios } from './scheduler';
import { allocationHeadroom } from './adminCapacity';

const render = (frag: any) => new PgDialect().sqlToQuery(frag);

test('the key is registered as json, default {}, under overcommit', () => {
  const def = effectiveConfig().find((d) => d.key === K.CPU_ALLOC_RATIO_BY_POOL)!;
  expect(def).toBeDefined();
  expect(def.type).toBe('json');
  expect(def.default).toEqual({});
  expect(def.category).toBe('overcommit');
});

test('valid maps are accepted, invalid ones rejected with a reason', () => {
  expect(validatePoolCpuRatios({})).toBeNull();
  expect(validatePoolCpuRatios({ fast: 2 })).toBeNull();
  expect(validatePoolCpuRatios({ fast: 1, 'ci-2': 16 })).toBeNull();
  const bad: unknown[] = [
    null, [], 'fast', 2,
    { general: 2 },                  // the shared fleet keeps the global knob
    { fast: 0.99 }, { fast: 16.01 }, // out of [1, 16]
    { fast: '2' }, { fast: NaN }, { Fast: 2 }, { 'bad pool': 2 },
  ];
  for (const v of bad) expect(validatePoolCpuRatios(v), JSON.stringify(v)).toBeString();
  const def = { type: 'json' as const, default: {}, validate: validatePoolCpuRatios, category: 'overcommit', description: '' };
  expect(configValidationError(def as any, { fast: 20 })).toContain('[1, 16]');
});

test('empty map = today: every pool reads the global ratio and the SQL is unchanged', () => {
  expect(poolCpuRatios()).toEqual({});
  expect(cpuAllocRatioFor('fast')).toBe(cpuAllocRatio());
  expect(cpuAllocRatioFor(null)).toBe(cpuAllocRatio());
  const q = render(cpuAllocRatioSql());
  expect(q.sql).toBe('$1::float8');
  expect(q.params).toEqual([cpuAllocRatio()]);
});

test('allocationHeadroom accepts a per-host CPU ratio', () => {
  const host = (pool: string) => ({ cpu_total: 16, cpu_allocated: 0, ram_total_mb: 1_000_000, ram_allocated_mb: 0, placement_healthy: true, pool });
  const r = allocationHeadroom([host('general'), host('fast')], 1, (h) => (h.pool === 'fast' ? 2 : 5), 1000, 4);
  expect(r.hosts.map((h) => h.headroom_std)).toEqual([20, 8]);
});

// Every CPU ceiling must use the per-pool form, or placement and its own
// admission checks disagree about a dedicated host.
test('no call site multiplies CPU by the bare global ratio', () => {
  const files = ['scheduler.ts', 'publicCapacity.ts', 'templatePrewarm.ts', 'server.ts', 'orgPool.ts',
    'capacitySampler.ts', 'api/admin.ts'];
  for (const f of files) {
    const src = readFileSync(join(import.meta.dir, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(src, f).not.toContain('${cpuAllocRatio()}');
    expect(src, f).not.toMatch(/cpuAllocRatio\(\),/);
    expect(src, f).not.toMatch(/\* cpuAllocRatio\(\)/);
  }
});
