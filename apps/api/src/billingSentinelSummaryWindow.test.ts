import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SENTINEL_SUMMARY_INVARIANT_HOURS, SENTINEL_INVARIANT_RECENT_HOURS } from './billingCutover';

// The summary pass read every segment ever written (prod: 6.4M rows, 6 GB) and
// hit the 30 s statement_timeout on every run. It is windowed now; pin it.
test('the sentinel never runs the unwindowed invariant scan', () => {
  const src = readFileSync(join(import.meta.dir, 'billingCutover.ts'), 'utf8');
  const scan = src.slice(src.indexOf('export async function boundarySentinelScan'), src.indexOf('const findings: SentinelFinding[] = [];'));
  expect(scan).not.toMatch(/segmentInvariants\(ex\)/);
  expect(scan).toContain('segmentInvariants(ex, undefined, { recentHours: opts.summary ? SENTINEL_SUMMARY_INVARIANT_HOURS : SENTINEL_INVARIANT_RECENT_HOURS })');
});

test('the summary window covers the tick window with room for a sentinel outage', () => {
  expect(SENTINEL_SUMMARY_INVARIANT_HOURS).toBeGreaterThan(SENTINEL_INVARIANT_RECENT_HOURS);
  expect(SENTINEL_SUMMARY_INVARIANT_HOURS).toBe(24);
});
