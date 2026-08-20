// The depool decision, tested as pure arithmetic because it is the one change
// in this area that can take out a region: it decides which cache nodes hosts
// are routed to, and a fleet-wide depool is every host falling through to
// object storage at once.

import { describe, expect, test } from 'bun:test';
import {
  CACHE_NODE_DEPOOL_AFTER_BAD_BEATS,
  CACHE_NODE_REPOOL_AFTER_GOOD_BEATS,
  cacheNodeBeatIsBad,
  cacheNodeDepoolDecision,
} from './cacheTopology';

type Beat = Parameters<typeof cacheNodeDepoolDecision>[1];

/** Fold a run of beats the way the heartbeat handler does, beat after beat. */
function fold(beats: Beat[], from: Record<string, unknown> | null = null) {
  let state = from;
  for (const beat of beats) state = cacheNodeDepoolDecision(state, beat) as unknown as Record<string, unknown>;
  return state as unknown as ReturnType<typeof cacheNodeDepoolDecision>;
}

const healthy: Beat = { diskHealthy: true };
const faulted: Beat = { diskHealthy: false };

describe('cacheNodeBeatIsBad', () => {
  test('an absent field is never a fault', () => {
    // Every node in the fleet the moment this ships, and every agent that
    // predates a field. Reading absence as a fault depools everything.
    expect(cacheNodeBeatIsBad({})).toBeNull();
    expect(cacheNodeBeatIsBad({ diskHealthy: undefined, storageGuardError: undefined })).toBeNull();
    expect(cacheNodeBeatIsBad({ storageGuardError: null, serveRefusal: null })).toBeNull();
    expect(cacheNodeBeatIsBad({ storageGuardError: '', serveRefusal: '  ' })).toBeNull();
  });

  test('names each fault the node reported about itself', () => {
    expect(cacheNodeBeatIsBad({ diskHealthy: false })).toBe('disk_unhealthy');
    expect(cacheNodeBeatIsBad({ storageGuardError: 'marker missing' })).toBe('storage_guard_error');
    expect(cacheNodeBeatIsBad({ serveRefusal: 'budget exceeds filesystem' })).toBe('serve_refusal');
  });
});

describe('cacheNodeDepoolDecision', () => {
  test('a node with no prior state and a healthy beat stays pooled', () => {
    expect(cacheNodeDepoolDecision(null, healthy)).toMatchObject({
      topology_depooled: false, consecutive_good_beats: 1, consecutive_bad_beats: 0,
    });
    expect(cacheNodeDepoolDecision(undefined, {})).toMatchObject({ topology_depooled: false });
  });

  test('one and two bad beats do NOT depool', () => {
    // The hysteresis exists for exactly this: disk_healthy flips on a single
    // EIO, and a transient that is regional would otherwise darken a region.
    expect(fold([faulted]).topology_depooled).toBe(false);
    expect(fold([faulted, faulted]).topology_depooled).toBe(false);
    expect(fold([faulted, faulted]).consecutive_bad_beats).toBe(2);
  });

  test('the third consecutive bad beat depools, and names the reason', () => {
    const state = fold(Array(CACHE_NODE_DEPOOL_AFTER_BAD_BEATS).fill(faulted));
    expect(state.topology_depooled).toBe(true);
    expect(state.depool_reason).toBe('disk_unhealthy');
  });

  test('a good beat inside the window resets the count, so a flapping node never depools', () => {
    expect(fold([faulted, faulted, healthy, faulted, faulted]).topology_depooled).toBe(false);
  });

  test('one and two good beats do NOT repool', () => {
    const depooled = fold(Array(CACHE_NODE_DEPOOL_AFTER_BAD_BEATS).fill(faulted));
    expect(fold([healthy], depooled as unknown as Record<string, unknown>).topology_depooled).toBe(true);
    expect(fold([healthy, healthy], depooled as unknown as Record<string, unknown>).topology_depooled).toBe(true);
  });

  test('the third consecutive good beat repools and clears the reason', () => {
    const depooled = fold(Array(CACHE_NODE_DEPOOL_AFTER_BAD_BEATS).fill(faulted));
    const back = fold(Array(CACHE_NODE_REPOOL_AFTER_GOOD_BEATS).fill(healthy), depooled as unknown as Record<string, unknown>);
    expect(back.topology_depooled).toBe(false);
    expect(back.depool_reason).toBeNull();
  });

  test('a bad beat during recovery restarts the whole recovery', () => {
    const depooled = fold(Array(CACHE_NODE_DEPOOL_AFTER_BAD_BEATS).fill(faulted));
    const state = fold([healthy, healthy, faulted, healthy, healthy], depooled as unknown as Record<string, unknown>);
    expect(state.topology_depooled).toBe(true);
  });

  test('a storage guard error and a serve refusal depool on the same terms as a bad disk', () => {
    expect(fold(Array(3).fill({ storageGuardError: 'marker missing' } as Beat)).topology_depooled).toBe(true);
    expect(fold(Array(3).fill({ serveRefusal: 'budget exceeds filesystem' } as Beat)).topology_depooled).toBe(true);
  });

  test('corrupt or hostile counters in metadata cannot short-circuit the window', () => {
    // The counters live in jsonb a node's own heartbeat contributes to, so a
    // garbage value must not be able to depool on the next beat.
    for (const junk of [-5, 1e308, 1_000_000, 2.5, Number.NaN, 'many', null, {}]) {
      const state = cacheNodeDepoolDecision({ consecutive_bad_beats: junk }, faulted);
      expect(state.consecutive_bad_beats).toBe(1);
      expect(state.topology_depooled).toBe(false);
    }
  });

  test('an already-depooled node stays depooled across a bad beat', () => {
    const state = cacheNodeDepoolDecision(
      { topology_depooled: true, consecutive_bad_beats: 9, depool_reason: 'disk_unhealthy' },
      faulted,
    );
    expect(state.topology_depooled).toBe(true);
  });
});
