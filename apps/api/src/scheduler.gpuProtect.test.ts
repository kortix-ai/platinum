// GPU hosts (hosts.gpu_total > 0) in the placement statements, rendered, not run:
// a create that asks for no GPU ranks them last (scheduler.ts noGpuRank), and a
// GPU host's RAM ceiling never goes above its raw RAM (NO RAM OVERCOMMIT ON A GPU
// HOST). scheduler.gpuProtect.int.test.ts runs the same against Postgres.
import { afterEach, describe, expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { __setConfigValueForTest, K } from './config';
import { ramAllocRatioFor, ramAllocRatioSql, reserveHostStatements, residentStartFits } from './scheduler';

const dialect = new PgDialect();
const render = (s: any) => dialect.sqlToQuery(s);
const uncomment = (s: string) => s.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');
const orderBy = (req: any) => {
  const q = uncomment(render(reserveHostStatements(req)[0]!.reservation.pick).sql);
  return q.slice(q.indexOf('ORDER BY') + 'ORDER BY'.length, q.indexOf('LIMIT 1')).trim();
};

afterEach(() => {
  __setConfigValueForTest(K.RAM_ALLOC_RATIO, undefined);
  __setConfigValueForTest(K.RAM_ALLOC_RATIO_BY_POOL, undefined);
});

describe('a create without a GPU ranks GPU hosts last', () => {
  test('the first ORDER BY key, above warm-snapshot, rootfs and volume locality', () => {
    const order = orderBy({ cpu: 1, ramMb: 512, diskGb: 5, preferSnapshotName: 'snap-a', preferTemplateDir: 'kortix-computer', preferHostIds: ['h1'] });
    expect(order.startsWith('(gpu_total = 0) DESC,')).toBe(true);
    expect(orderBy({ cpu: 1, ramMb: 512, diskGb: 5 }).startsWith('(gpu_total = 0) DESC,')).toBe(true);
  });

  test('a GPU create keeps its statement: every candidate already has a free GPU', () => {
    expect(orderBy({ cpu: 1, ramMb: 512, diskGb: 5, gpus: 1, gpuType: null })).not.toContain('gpu_total = 0');
  });
});

describe('a GPU host never overcommits RAM', () => {
  test('ratios at or below 1 render today\'s SQL', () => {
    __setConfigValueForTest(K.RAM_ALLOC_RATIO, 1);
    expect(render(ramAllocRatioSql()).sql).toBe('$1::float8');
  });

  test('a global ratio above 1 is held at 1 on a GPU host', () => {
    __setConfigValueForTest(K.RAM_ALLOC_RATIO, 1.3);
    const q = render(ramAllocRatioSql());
    expect(q.sql).toBe('(CASE WHEN gpu_total > 0 THEN LEAST($1::float8, 1::float8) ELSE $2::float8 END)');
    expect(q.params).toEqual([1.3, 1.3]);
    expect(ramAllocRatioFor('general', 2)).toBe(1);
    expect(ramAllocRatioFor('general', 0)).toBe(1.3);
    expect(ramAllocRatioFor('general')).toBe(1.3);
  });

  test('a pool ratio above 1 is held at 1 on a GPU host of that pool; a reserve below 1 stays', () => {
    __setConfigValueForTest(K.RAM_ALLOC_RATIO, 0.8);
    __setConfigValueForTest(K.RAM_ALLOC_RATIO_BY_POOL, { fast: 2.5 });
    const q = render(ramAllocRatioSql());
    expect(q.sql).toStartWith('(CASE WHEN gpu_total > 0 THEN LEAST((CASE pool WHEN $1 THEN $2::float8 ELSE $3::float8 END), 1::float8)');
    expect(ramAllocRatioFor('fast', 1)).toBe(1);
    expect(ramAllocRatioFor('fast', 0)).toBe(2.5);
    expect(ramAllocRatioFor('general', 1)).toBe(0.8);
  });

  test('residentStartFits: a GPU host past its raw RAM does not take the box back', () => {
    __setConfigValueForTest(K.RAM_ALLOC_RATIO, 1.3);
    const h = { cpuTotal: 64, cpuAllocated: 0, ramTotalMb: 10_000, ramAllocatedMb: 10_000,
      diskTotalGb: 1000, diskAllocatedGb: 0, metadata: { mem_used_pct: 40 }, pool: 'general' };
    const box = { cpu: 1, ramMb: 2048, diskGb: 1 };
    expect(residentStartFits({ ...h, gpuTotal: 0 }, box)).toBe(true);    // 10000 + 2048 <= 13000
    expect(residentStartFits({ ...h, gpuTotal: 1 }, box)).toBe(false);   // raw line only
  });

  test('the per-org overcommit factor is 1 on a GPU host', () => {
    const q = render(reserveHostStatements({ cpu: 1, ramMb: 512, diskGb: 5, ramOvercommit: 1.5 } as any)[0]!.reservation.apply);
    // Both branches float8 inside the CASE: a bare `THEN 1` typed the CASE
    // integer, and a fractional factor (1.37) failed with 22P02.
    expect(q.sql).toMatch(/ \* \(CASE WHEN gpu_total > 0 THEN 1::float8 ELSE \$\d+::float8 END\) - ram_allocated_mb\)/);
  });
});

describe('a warm-pool fill (excludeGpuHosts) is filtered off GPU hosts', () => {
  const statements = (req: any) => reserveHostStatements(req).map((t) => render(t.reservation.pick).sql + ' ; ' + render(t.reservation.apply).sql);
  test('the flag adds one clause to the candidate WHERE and nothing else', () => {
    const base = { cpu: 1, ramMb: 512, diskGb: 5, preferTemplateDir: 'kortix-computer' };
    const plain = statements(base);
    const fill = statements({ ...base, excludeGpuHosts: true });
    expect(fill.map((q) => q.replaceAll(' AND gpu_total = 0', ''))).toEqual(plain);
    // Nor does it ask for a free GPU: a host with more booked than it has left still takes CPU work (gpuRoom).
    expect(fill.join('')).not.toContain('gpu_total - gpu_allocated');
    expect(statements({ ...base, gpus: 1, gpuType: null }).every((q) => q.split('(gpu_total - gpu_allocated) >= $').length === 3)).toBe(true);
    expect(fill.join('').split(' AND gpu_total = 0').length - 1).toBeGreaterThan(0);
    expect(plain.join('')).not.toContain(' AND gpu_total = 0');
  });
});
