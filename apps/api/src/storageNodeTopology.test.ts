import { describe, expect, test } from 'bun:test';
import {
  STORAGE_NODE_DEPOOL_AFTER_BAD_BEATS,
  STORAGE_NODE_FRESH_MS,
  STORAGE_NODE_REPOOL_AFTER_GOOD_BEATS,
  storageNodeBeatIsBad,
  storageNodeDepoolDecision,
  storageNodeEligibleForTopology,
  storageNodeStateAfterBeat,
} from './storageNodeTopology';

const NOW = Date.UTC(2026, 8, 19, 12, 0, 0);
const beatAgo = (ms: number) => new Date(NOW - ms);

describe('storage node beat health', () => {
  test('an absent field is never a fault', () => {
    // The failure this prevents: shipping a new health field and having every
    // node in the fleet, all running the agent that predates it, depool at once.
    expect(storageNodeBeatIsBad({})).toBeNull();
    expect(storageNodeBeatIsBad({ diskHealthy: undefined, serviceHealthy: undefined })).toBeNull();
    expect(storageNodeBeatIsBad({ storageGuardError: '', serveRefusal: '   ' })).toBeNull();
  });

  test('each reported fault is named, and disk wins over the rest', () => {
    expect(storageNodeBeatIsBad({ diskHealthy: false })).toBe('disk_unhealthy');
    expect(storageNodeBeatIsBad({ serviceHealthy: false })).toBe('service_unhealthy');
    expect(storageNodeBeatIsBad({ storageGuardError: 'mount is not ours' })).toBe('storage_guard_error');
    expect(storageNodeBeatIsBad({ serveRefusal: 'budget exceeds filesystem' })).toBe('serve_refusal');
    expect(storageNodeBeatIsBad({ diskHealthy: false, serveRefusal: 'x' })).toBe('disk_unhealthy');
  });
});

describe('storage node depool hysteresis', () => {
  const bad = { diskHealthy: false };
  const good = { diskHealthy: true };

  test('one bad beat does not depool — it takes the full window', () => {
    let state = storageNodeDepoolDecision(null, bad);
    expect(state.consecutive_bad_beats).toBe(1);
    expect(state.topology_depooled).toBe(false);
    for (let i = 2; i < STORAGE_NODE_DEPOOL_AFTER_BAD_BEATS; i++) {
      state = storageNodeDepoolDecision(state as any, bad);
      expect(state.topology_depooled).toBe(false);
    }
    state = storageNodeDepoolDecision(state as any, bad);
    expect(state.consecutive_bad_beats).toBe(STORAGE_NODE_DEPOOL_AFTER_BAD_BEATS);
    expect(state.topology_depooled).toBe(true);
    expect(state.depool_reason).toBe('disk_unhealthy');
  });

  test('a single good beat inside the window resets it', () => {
    let state = storageNodeDepoolDecision(null, bad);
    state = storageNodeDepoolDecision(state as any, bad);
    state = storageNodeDepoolDecision(state as any, good);
    expect(state.consecutive_bad_beats).toBe(0);
    expect(state.topology_depooled).toBe(false);
    state = storageNodeDepoolDecision(state as any, bad);
    expect(state.topology_depooled).toBe(false);          // the count restarted
  });

  test('repooling needs its own full window, so a flapping node does not flap the pool', () => {
    let state: any = { topology_depooled: true, depool_reason: 'disk_unhealthy', consecutive_bad_beats: 3, consecutive_good_beats: 0 };
    for (let i = 1; i < STORAGE_NODE_REPOOL_AFTER_GOOD_BEATS; i++) {
      state = storageNodeDepoolDecision(state, good);
      expect(state.topology_depooled).toBe(true);
      expect(state.depool_reason).toBe('disk_unhealthy');
    }
    state = storageNodeDepoolDecision(state, good);
    expect(state.topology_depooled).toBe(false);
    expect(state.depool_reason).toBeNull();
  });

  test('a poisoned counter cannot short-circuit the window', () => {
    // The counters live in jsonb the node's own heartbeat contributes to, so a
    // node that reports consecutive_bad_beats: 1e9 must not depool itself on
    // one bad beat.
    const state = storageNodeDepoolDecision({ consecutive_bad_beats: 1e9 }, { diskHealthy: false });
    expect(state.consecutive_bad_beats).toBe(1);
    expect(state.topology_depooled).toBe(false);
    for (const poison of [-1, 1.5, '3', null, NaN]) {
      const s = storageNodeDepoolDecision({ consecutive_good_beats: poison as any, topology_depooled: true }, { diskHealthy: true });
      expect(s.consecutive_good_beats).toBe(1);
      expect(s.topology_depooled).toBe(true);
    }
  });
});

describe('storage node topology eligibility', () => {
  test('only ready, fresh and not-depooled nodes are candidates', () => {
    const base = { state: 'ready', lastHeartbeat: beatAgo(1_000), metadata: {} };
    expect(storageNodeEligibleForTopology(base, NOW)).toBe(true);
    expect(storageNodeEligibleForTopology({ ...base, state: 'degraded' }, NOW)).toBe(false);
    expect(storageNodeEligibleForTopology({ ...base, state: 'draining' }, NOW)).toBe(false);
    expect(storageNodeEligibleForTopology({ ...base, state: 'joining' }, NOW)).toBe(false);
    expect(storageNodeEligibleForTopology({ ...base, metadata: { topology_depooled: true } }, NOW)).toBe(false);
  });

  test('a node that has never beaten is not a candidate, however recently it registered', () => {
    expect(storageNodeEligibleForTopology({ state: 'ready', lastHeartbeat: null, metadata: {} }, NOW)).toBe(false);
  });

  test('freshness is a hard edge at the window', () => {
    expect(storageNodeEligibleForTopology({ state: 'ready', lastHeartbeat: beatAgo(STORAGE_NODE_FRESH_MS - 1), metadata: {} }, NOW)).toBe(true);
    expect(storageNodeEligibleForTopology({ state: 'ready', lastHeartbeat: beatAgo(STORAGE_NODE_FRESH_MS), metadata: {} }, NOW)).toBe(false);
  });
});

describe('what a heartbeat may change the state to', () => {
  test('joining resolves either way on the first beat', () => {
    expect(storageNodeStateAfterBeat('joining', false)).toBe('ready');
    expect(storageNodeStateAfterBeat('joining', true)).toBe('degraded');
  });

  test('ready and degraded follow the depool flag', () => {
    expect(storageNodeStateAfterBeat('ready', true)).toBe('degraded');
    expect(storageNodeStateAfterBeat('ready', false)).toBeNull();
    expect(storageNodeStateAfterBeat('degraded', false)).toBe('ready');
    expect(storageNodeStateAfterBeat('degraded', true)).toBeNull();
  });

  test('a beat never overwrites an operator decision', () => {
    // A node mid-drain beats exactly as often as any other; a beat that wrote
    // `ready` would silently cancel the drain.
    for (const s of ['draining', 'offline', 'disabled', 'removed', 'registering']) {
      expect(storageNodeStateAfterBeat(s, false)).toBeNull();
      expect(storageNodeStateAfterBeat(s, true)).toBeNull();
    }
  });
});
