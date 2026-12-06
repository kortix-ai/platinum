// Runners: whether run-job.sh probes for the host's runner cache
// (runners/caches.ts runnerCacheSwitch), from the host's guest input report.

import { describe, expect, test } from 'bun:test';
import { GUEST_INPUT_FRESH_MS, runnerCacheSwitch } from './caches';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const md = (guestInput: unknown, ageMs = 30_000) => ({ guestInput, guestInputAt: new Date(NOW - ageMs).toISOString() });

describe('runnerCacheSwitch', () => {
  test('enforcing and healthy without :7470 open: 0 (the chain drops the SYN)', () => {
    expect(runnerCacheSwitch(md({ mode: 'enforce', tag: 't' }), NOW)).toBe('0');
    expect(runnerCacheSwitch(md({ mode: 'enforce', extraTcp: ['5000', '8000-9000'] }), NOW)).toBe('0');
  });

  test(':7470 open to guests, alone or in a range: 1', () => {
    expect(runnerCacheSwitch(md({ mode: 'enforce', extraTcp: ['5000', '7470'] }), NOW)).toBe('1');
    expect(runnerCacheSwitch(md({ mode: 'enforce', extraTcp: ['7000-7999'] }), NOW)).toBe('1');
    expect(runnerCacheSwitch(md({ mode: 'audit', extraTcp: ['7470'] }), NOW)).toBe('1');
  });

  test('not known: nothing, so the VM probes as before', () => {
    for (const m of [
      null, undefined, {}, { guestInput: null },
      md({ mode: 'audit' }),
      md({ mode: 'enforce', error: 'nft: busy' }),
      md({ mode: 'enforce', extraTcp: 'garbage' }),
      md({ mode: 'enforce' }, GUEST_INPUT_FRESH_MS + 1),
      { guestInput: { mode: 'enforce' } },
      { guestInput: { mode: 'enforce' }, guestInputAt: 'not a date' },
    ]) expect(runnerCacheSwitch(m, NOW)).toBeNull();
  });
});
