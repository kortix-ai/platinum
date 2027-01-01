import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// enforceAutoDelete's candidate scan runs every 10 s reconcile cycle on the
// control pool. Without an index on its predicate it read every archived live
// box off the heap (prod 2026-11-03: 66,102 rows, 30,121 blocks, 4.1 s, none
// eligible). The partial index holds exactly the rows the predicate admits, so
// the predicate and the index must stay word for word the same: the planner
// uses a partial index only when the query's WHERE implies its WHERE.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');

test('the auto-delete candidate scan names the predicate sandboxes_auto_delete_due_idx is built on', () => {
  const src = read('reconciler.ts');
  const body = src.slice(src.indexOf('export async function enforceAutoDelete'), src.indexOf('// Reap templates that were built and then never once used.'));
  expect(body).toMatch(/WHERE s\.state = 'archived'\s+AND s\.deleted_at IS NULL\s+AND s\.auto_delete_days > 0/);
  expect(body).toContain('PARTITION BY s.host_id');
  expect(body).toContain('ORDER BY COALESCE(s.stopped_at, s.created_at) ASC');
  // The probe that runs first (autoDeleteMaybeDueSql) names the same predicate, unqualified, then the index's key order.
  const probe = src.slice(src.indexOf('export function autoDeleteMaybeDueSql'), src.indexOf('export async function enforceAutoDelete'));
  expect(probe).toMatch(/WHERE state = 'archived' AND deleted_at IS NULL AND auto_delete_days > 0\s+AND COALESCE\(stopped_at, created_at\) < NOW\(\) - INTERVAL '1 day'\s+ORDER BY host_id, COALESCE\(stopped_at, created_at\)\s+LIMIT 1/);
  expect(body.indexOf('autoDeleteMaybeDueSql()')).toBeGreaterThan(-1);
  expect(body.indexOf('autoDeleteMaybeDueSql()')).toBeLessThan(body.indexOf('UPDATE ${sandboxes} s'));
  const m = read('../migrations/2026-11-03-sandboxes-auto-delete-due-index.sql');
  expect(m).toContain("to_regclass('sandboxes_auto_delete_due_idx')");
  expect(m).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_auto_delete_due_idx\n    ON sandboxes (host_id, (COALESCE(stopped_at, created_at)))\n WHERE state = 'archived' AND deleted_at IS NULL AND auto_delete_days > 0;");
});
