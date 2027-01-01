// The hand migration that backs hostsHoldingGuestIp() must stay in lock-step
// with the query it serves. A performance index is only load-bearing while the
// planner can actually use it: drop the migration, or drift the query's filter
// off the index's leading column or partial predicate, and the lookup silently
// falls back to the Parallel Seq Scan of the whole sandboxes heap this index
// exists to kill (prod 2026-10-14: seq-scan cost 27439 / 9.5 s in IO wait ->
// index-scan cost 5.68). No DB here on purpose — CI applies only the drizzle
// lane, so this guards the relationship structurally, the way pageGateMirror
// and resume.ipconflict already pin cross-file invariants.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const MIGRATION = readFileSync(
  new URL('../migrations/2026-10-14-sandboxes-internal-ip-index.sql', import.meta.url),
  'utf8',
);
const SOURCE = readFileSync(new URL('./guestIpPlacement.ts', import.meta.url), 'utf8');

// Only the executable SQL, with comments blanked and whitespace flattened.
const sql = MIGRATION
  .replace(/--[^\n]*/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

describe('sandboxes_internal_ip_idx migration', () => {
  test('builds the index CONCURRENTLY IF NOT EXISTS on the hot sandboxes table', () => {
    // CONCURRENTLY + hand lane is what keeps the build off a writer-blocking
    // lock; IF NOT EXISTS is what the shadow-db idempotency re-apply needs.
    expect(sql).toContain('create index concurrently if not exists sandboxes_internal_ip_idx on sandboxes');
  });

  test('internal_ip leads the key and the predicate matches the query', () => {
    // Leading key must be internal_ip (the selective equality the query filters
    // on); partial must be exactly the rows the query reads, so the planner can
    // prove the index applies.
    expect(sql).toMatch(/on sandboxes \(internal_ip\b/);
    expect(sql).toContain('where deleted_at is null and internal_ip is not null');
  });
});

describe('hostsHoldingGuestIp query stays index-eligible', () => {
  // Pin the exact filter shape the index is planned against. If a future edit
  // drops `deleted_at IS NULL` or changes `internal_ip =` to a range, the
  // partial index can no longer be used and this test fails loudly instead of
  // the regression only showing up as pool-starving disk I/O in prod.
  const query = SOURCE.slice(SOURCE.indexOf('SELECT DISTINCT host_id'));

  test('filters internal_ip by equality', () => {
    expect(query).toMatch(/internal_ip\s*=/i);
  });

  test('restricts to non-deleted rows (matches the partial predicate)', () => {
    expect(query).toMatch(/deleted_at\}?\s+IS NULL/i);
  });
});
