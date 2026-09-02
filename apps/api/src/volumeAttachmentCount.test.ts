import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

// The active-attachment count is a correlated subquery over volume_attachments.
// Written as `${volumes.id}` drizzle renders a BARE "id", which inside the
// subquery binds to volume_attachments' own id column — the predicate becomes
// a.volume_id = a.id, matches nothing, and every volume reports
// attachment_count 0 while genuinely attached. It is valid SQL, so nothing
// errors: the dashboard, CLI and SDKs all showed shared volumes as unattached.
//
// Measured before the fix: raw SQL 5, API 0, for a volume with five live
// attachments across two hosts.
const source = readFileSync(new URL('./api/volumes.ts', import.meta.url), 'utf8');

test('the attachment-count subquery qualifies its outer column', () => {
  const subqueries = source.match(/SELECT count\(\*\)::int FROM \$\{volumeAttachments\} a[\s\S]{0,160}?\)/g) ?? [];
  expect(subqueries.length).toBeGreaterThan(0);
  for (const q of subqueries) {
    // Must correlate against the OUTER table, never a bare column reference.
    expect(q).toContain('a.volume_id = ${volumes}.id');
    expect(q).not.toContain('a.volume_id = ${volumes.id}');
  }
});
