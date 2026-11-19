// Caller metadata on create (and fork, which goes through the same create) may
// not carry the keys the control plane writes and then trusts: a forged one
// would buy free compute (pool), trigger force-stops (maintenance, vmDisk,
// diskGrow), or fake a sandbox's restore / memory_saved answers (last_start,
// last_stop). Everything else passes through untouched.
//
// Run: `bun test src/api/sandboxes.reserved-metadata.test.ts`
import { test, expect } from 'bun:test';
import { stripReservedMetadata } from './sandboxes';

test('reserved keys are dropped, the caller\'s own keys are kept', () => {
  const out = stripReservedMetadata({
    pool: 'true', maintenance: { drain: true }, vmDisk: {}, diskGrow: {},
    last_start: { restore: 'memory' }, last_stop: { memory_saved: true },
    team: 'growth', lastStop: 'mine', nested: { last_stop: 1 },
  });
  expect(out).toEqual({ team: 'growth', lastStop: 'mine', nested: { last_stop: 1 } });
});
