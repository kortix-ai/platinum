// The covering index that turns claimedGuestIps() into an index-only scan is
// only usable while its partial `state IN (...)` list implies the query's. The
// query filters state IN GUEST_IP_CLAIMING_STATES; if a claiming state is added
// there but not to the index predicate, the planner silently drops back to the
// ~11,880-heap-block Bitmap Heap Scan this index exists to kill (prod
// 2026-10-14: cost 8991 -> index-only cost 464.86). Pin the two lists together
// here, with no DB — CI applies only the drizzle lane, so index existence can't
// be asserted, but the drift that would quietly defeat it can.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { GUEST_IP_CLAIMING_STATES } from './guestIpPlacement';

const MIGRATION = readFileSync(
  new URL('../migrations/2026-10-14-sandboxes-claimed-ip-index.sql', import.meta.url),
  'utf8',
);
const SOURCE = readFileSync(new URL('./claimedGuestIps.ts', import.meta.url), 'utf8');

const sqlText = MIGRATION
  .replace(/--[^\n]*/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
const sql = sqlText.toLowerCase();

// Pull the single-quoted literals out of the migration's state IN (...) list.
function statesInMigration(): Set<string> {
  const m = /state in \(([^)]*)\)/i.exec(sqlText);
  if (!m) return new Set();
  return new Set(Array.from(m[1].matchAll(/'([^']+)'/g), (x) => x[1]));
}

describe('sandboxes_host_claimed_ip_idx migration', () => {
  test('builds the index CONCURRENTLY IF NOT EXISTS on the hot sandboxes table', () => {
    expect(sql).toContain('create index concurrently if not exists sandboxes_host_claimed_ip_idx on sandboxes');
  });

  test('keyed (host_id, internal_ip) with the query partial predicate', () => {
    expect(sql).toMatch(/on sandboxes \(host_id, internal_ip\)/);
    expect(sql).toContain('where deleted_at is null and internal_ip is not null');
  });

  test('partial state list equals GUEST_IP_CLAIMING_STATES exactly', () => {
    // Both directions: a missing state makes the index unusable; an extra state
    // is dead weight and a sign the two drifted.
    expect([...statesInMigration()].sort()).toEqual([...GUEST_IP_CLAIMING_STATES].sort());
  });
});

describe('claimedGuestIps query stays index-only-eligible', () => {
  const query = SOURCE.slice(SOURCE.indexOf('SELECT DISTINCT internal_ip'));

  test('filters host_id, non-deleted, non-null internal_ip over the claiming states', () => {
    expect(query).toMatch(/host_id\s*=/i);
    expect(query).toMatch(/internal_ip\s+IS NOT NULL/i);
    expect(query).toMatch(/deleted_at\s+IS NULL/i);
    // The query builds the IN list from GUEST_IP_CLAIMING_STATES, the same set
    // the migration's partial predicate pins above.
    expect(query).toContain('GUEST_IP_CLAIMING_STATES');
  });
});
