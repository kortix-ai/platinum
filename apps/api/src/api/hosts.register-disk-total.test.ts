import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A re-register must never shrink hosts.disk_total_gb below the data disk the
// heartbeat has measured. Prod 2026-09-15: the agent registered its FREE space
// as the total on every start; node-1 sat at 1,165 registered / 1,162
// allocated on a 6,940 GB disk and refused every 20 GB create.
test('register keeps the disk total at or above the measured data disk', () => {
  const src = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
  const sets = src.split('onConflictDoUpdate(').slice(1).filter((s) => s.slice(0, 1500).includes('diskTotalGb'));
  expect(sets.length).toBeGreaterThan(0);
  for (const s of sets) {
    expect(s.slice(0, 1500)).toContain('GREATEST(EXCLUDED.disk_total_gb, COALESCE(');
  }
  expect(src).not.toMatch(/diskTotalGb:\s+body\.diskTotalGb,\n\s+lastHeartbeat/);
});
