import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Source guards for the two uncovered-usage scans (billingCutover.ts, every 60 s
// on the leader; alert-cron, every 2 min). Their semantics are covered by the
// billing*.int.test.ts suites against a real Postgres; what those cannot see is
// the PLAN. A GREATEST over a CTE column hides the 30-minute window from the
// planner, which then sorts all of billing_usage_segments (prod 2026-10-28:
// 6.4M rows, 29-30 s, cancelled every run). The window must stay a plain bound.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');
// The window predicates: from the query's first line to its anti join.
const boundsOf = (src: string, from: string) => {
  const i = src.indexOf(from);
  const j = src.indexOf('AND NOT EXISTS', i);
  expect(i).toBeGreaterThan(-1);
  expect(j).toBeGreaterThan(i);
  return src.slice(i, j);
};

test('the sentinel bounds its window with plain predicates, not a GREATEST over the dual start', () => {
  const q = boundsOf(read('billingCutover.ts'), 'WITH dual_start AS');
  expect(q).not.toContain('GREATEST');
  expect(q).toContain('AND be.ts > now() - ');
  expect(q).toContain(`AND be.ts > COALESCE(d.t, '-infinity')`);
});

test('alert-cron bounds its window with plain predicates, not a GREATEST over the boundary', () => {
  const q = boundsOf(read('../scripts/alert-cron.ts'), `['cutoverUncoveredRows', sql\``);
  expect(q).not.toMatch(/AND be\.ts > GREATEST/);
  expect(q).toContain(`AND be.ts > now() - interval '30 minutes'`);
  expect(q).toContain(`AND be.ts > COALESCE(b.c, '-infinity')`);
});

test('the indexes those scans depend on are built concurrently', () => {
  const m = read('../migrations/2026-10-28-billing-usage-segments-time-indexes.sql');
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_usage_segments_started_at_idx\n    ON billing_usage_segments (started_at);');
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_usage_segments_created_at_idx\n    ON billing_usage_segments (created_at);');
});
