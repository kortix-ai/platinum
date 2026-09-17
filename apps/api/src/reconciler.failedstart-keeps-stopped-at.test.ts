import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// PROD 2026-09-17: a start refused for a guest-IP conflict converged to
// failed-start with stopped_at=NOW(). The row's S3 snapshot refs (uploaded at
// the real stop, hours earlier) then read as "uploaded before the current
// stop", /start withheld them, the host's local copy had been evicted as
// pushed-and-safe, and the start failed with "read stop-meta" — 36 stopped
// rows were in that state at once. A failed start is not a stop: it must not
// move the clock the snapshot freshness fence compares against. hosts.ts
// already keeps it (COALESCE); this pins the reconciler's two convergences.
test('a failed-start convergence never overwrites an existing stopped_at', () => {
  const src = readFileSync(new URL('./reconciler.ts', import.meta.url), 'utf8');
  const stamps = src.match(/state='failed-start'[^\n]*stopped_at=NOW\(\)/g) ?? [];
  expect(stamps).toEqual([]);
  expect((src.match(/state='failed-start'[^\n]*stopped_at=COALESCE\(stopped_at, NOW\(\)\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
});
