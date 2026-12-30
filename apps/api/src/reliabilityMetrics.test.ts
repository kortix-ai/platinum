import { afterEach, expect, test } from 'bun:test';
import { recordRevocation, reliabilityStart, revocationSeconds, syncReliabilityMetrics } from './reliabilityMetrics';

afterEach(() => { syncReliabilityMetrics(false); revocationSeconds.reset(); });
test('disabled revocation has no clock token and switching off invalidates an in-flight read', () => {
  expect(reliabilityStart()).toBeNull();
  syncReliabilityMetrics(true);
  const start = reliabilityStart();
  expect(start).not.toBeNull();
  syncReliabilityMetrics(false);
  syncReliabilityMetrics(true);
  recordRevocation(start, 'ok');
  expect(revocationSeconds.count({ outcome: 'ok' })).toBe(0);
  recordRevocation(reliabilityStart(), 'ok');
  expect(revocationSeconds.count({ outcome: 'ok' })).toBe(1);
});
