import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROBATION_PROBE_SQL } from './probation';

// Prod 2026-10-28: the in-flight probe scan read every live sandbox's metadata
// and did not finish inside the 30 s statement_timeout, every reconciler cycle.
// sandboxes_probation_probe_idx makes it a near-empty index probe, but only
// while both queries state the index predicate verbatim.
test('both probation queries state the partial index predicate verbatim', () => {
  const src = readFileSync(join(import.meta.dir, 'probation.ts'), 'utf8');
  expect(src.split(`AND ${PROBATION_PROBE_SQL}`).length - 1).toBe(2);
  expect(src).not.toContain(`COALESCE(s.metadata->>'probationProbe'`);
  const migration = readFileSync(join(import.meta.dir, '../migrations/2026-10-28-sandboxes-probation-probe-index.sql'), 'utf8');
  expect(migration).toContain(`AND ${PROBATION_PROBE_SQL.replace('s.metadata', 'metadata')};`);
  expect(migration).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_probation_probe_idx');
});
