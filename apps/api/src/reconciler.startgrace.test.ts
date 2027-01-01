import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./reconciler.ts', import.meta.url), 'utf8');

test('fresh claims use a bounded database-timed lease, not process-local state', () => {
  expect(src).toContain('START_CLAIM_GRACE_MS = 90_000');
  expect(src).toContain('s.lifecycle_claimed_at >= NOW() - (${START_CLAIM_GRACE_MS}');
  expect(src).toContain('AS claim_fresh');
  expect(src).not.toContain('noStartCmdSince');
});
