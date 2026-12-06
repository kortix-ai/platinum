// Runners: whether run-job.sh probes for the host's runner cache
// (runners/caches.ts runnerCacheSwitch) and whether it gets the Docker Hub
// mirror (dockerMirrorSwitch), from the host's guest input report.

import { describe, expect, test } from 'bun:test';
import { GUEST_INPUT_FRESH_MS, dockerMirrorSwitch, runnerCacheSwitch } from './caches';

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

describe('dockerMirrorSwitch', () => {
  const MIRROR = 'http://10.42.0.1:5000';

  test('a fresh, enforcing, healthy host that offers the mirror port to guests: sent', () => {
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['5000', '7470'] }), MIRROR, NOW)).toBe(true);
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['4000-6000'] }), MIRROR, NOW)).toBe(true);
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['5000'] }), `${MIRROR}/`, NOW)).toBe(true);
  });

  test('a host that does not offer the port (it runs no mirror): not sent', () => {
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['7470'] }), MIRROR, NOW)).toBe(false);
    expect(dockerMirrorSwitch(md({ mode: 'enforce' }), MIRROR, NOW)).toBe(false);
  });

  test('the port is the mirror URL\'s, else the scheme\'s', () => {
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['5000'] }), 'http://10.42.0.1:5001', NOW)).toBe(false);
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['443'] }), 'https://mirror.example', NOW)).toBe(true);
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['80'] }), 'http://mirror.example', NOW)).toBe(true);
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['443'] }), 'http://mirror.example', NOW)).toBe(false);
  });

  test('not known, stale, audit mode, a failed chain or a bad URL: not sent', () => {
    for (const m of [
      null, undefined, {}, { guestInput: null },
      md({ mode: 'audit', extraTcp: ['5000'] }),
      md({ mode: 'enforce', extraTcp: ['5000'], error: 'nft: busy' }),
      md({ mode: 'enforce', extraTcp: '5000' }),
      md({ mode: 'enforce', extraTcp: ['5000'] }, GUEST_INPUT_FRESH_MS + 1),
      { guestInput: { mode: 'enforce', extraTcp: ['5000'] } },
      { guestInput: { mode: 'enforce', extraTcp: ['5000'] }, guestInputAt: 'not a date' },
    ]) expect(dockerMirrorSwitch(m, MIRROR, NOW)).toBe(false);
    expect(dockerMirrorSwitch(md({ mode: 'enforce', extraTcp: ['5000'] }), 'not a url', NOW)).toBe(false);
  });
});
