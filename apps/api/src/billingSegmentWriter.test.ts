import { expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { applySegmentPlans, guardedSegmentPlanQueries, SegmentPlanMismatch } from './billingSegmentWriter';
import type { SegmentPlan } from './billingSegments';

const dialect = new PgDialect();
const plan = (): SegmentPlan => ({
  accumulate: [{ id: 'seg_old', cpuSecs: 1, ramGibSecs: 2, storageGibSecs: 0,
    micros: 3, secs: 1, settledThroughMs: 60_000 }],
  close: [{ id: 'seg_old', endedAtMs: 60_000, reason: 'delete' }],
  open: [{ sandboxId: 'sbx_test', orgId: 'org_test', userId: null, kind: 'compute',
    startedAtMs: 60_000, settledThroughMs: 61_000, periodStartMs: 0,
    endedAtMs: null, closeReason: null, cpu: 1, ramMb: 512, diskGb: null,
    cpuPriceMicros: 1, ramPriceMicros: 1, storagePriceMicros: null,
    cpuSecs: 1, ramGibSecs: 0, storageGibSecs: 0, micros: 1,
    billedSecs: 1, segmentVersion: 2 }],
});

test('server guarded plans preserve accumulate, close, open statement order and independent counts', () => {
  const a = plan(), b = plan(); b.close = []; b.open = [];
  const queries = guardedSegmentPlanQueries([a, b]).map(q => dialect.sqlToQuery(q));
  expect(queries).toHaveLength(3);
  expect(queries[0].sql).toContain('SET cpu_secs');
  expect(queries[1].sql).toContain('SET ended_at = seg.settled_through');
  expect(queries[2].sql).toContain('INSERT INTO billing_usage_segments');
  expect(queries.map(q => q.params)).toEqual([[2], [1], [1]]);
  for (const q of queries) {
    expect(q.sql).toMatch(/WITH changed AS/);
    // The aggregate-dependent denominator is not folded to a constant 1/0
    // before PostgreSQL evaluates the affected-row count.
    expect(q.sql).toMatch(/1 \/ CASE WHEN count\(\*\) = \$1 THEN 1 ELSE 0 END/);
  }
});

test('empty plan produces no guarded statements', () => {
  expect(guardedSegmentPlanQueries([])).toEqual([]);
  expect(guardedSegmentPlanQueries([{ accumulate: [], close: [], open: [] }])).toEqual([]);
});

for (const [index, op] of ['accumulate', 'close', 'open'].entries()) {
  test(`caller-owned writer stops at ${op} count mismatch before later statements`, async () => {
    let calls = 0;
    const ex = { execute: async () => ++calls === index + 1 ? [] : [{ id: 'seg' }] };
    let error: unknown;
    try { await applySegmentPlans(ex, [plan()]); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SegmentPlanMismatch);
    expect((error as SegmentPlanMismatch).op).toBe(op);
    expect((error as SegmentPlanMismatch).expected).toBe(1);
    expect((error as SegmentPlanMismatch).actual).toBe(0);
    expect(calls).toBe(index + 1);
  });
}

test('caller-owned writer propagates SQL failure without executing later statements', async () => {
  const error = new Error('SQL failed'); let calls = 0;
  const ex = { execute: async () => { calls++; throw error; } };
  await expect(applySegmentPlans(ex, [plan()])).rejects.toBe(error);
  expect(calls).toBe(1);
});
