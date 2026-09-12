import { afterEach, describe, expect, test } from 'bun:test';
import {
  CACHE_NODE_STALE_SUPPRESSION_MS,
  escalateStaleCacheNodes,
  resetCacheNodeStaleWatchForTest,
  type StaleCacheNodeRow,
} from './cacheNodeStaleWatch';

afterEach(() => resetCacheNodeStaleWatchForTest());

const node = (id: string): StaleCacheNodeRow => ({
  id, label: `cache-${id}`, region: 'fr-par', lastHeartbeat: new Date(0),
});

describe('escalateStaleCacheNodes', () => {
  test('escalates once and then suppresses for an hour', () => {
    const t0 = 1_000_000;
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0).map((n) => n.id)).toEqual(['a']);
    // Every minute for the next hour: still down, still silent, no new page.
    for (let m = 1; m <= 59; m++) {
      expect(escalateStaleCacheNodes([node('a')], ['a'], t0 + m * 60_000)).toEqual([]);
    }
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0 + CACHE_NODE_STALE_SUPPRESSION_MS).map((n) => n.id))
      .toEqual(['a']);
  });

  test('a node that comes back clears its suppression, so the NEXT outage alerts', () => {
    const t0 = 2_000_000;
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0)).toHaveLength(1);
    // Beating again: absent from `silent` while still a ready node.
    expect(escalateStaleCacheNodes([], ['a'], t0 + 60_000)).toEqual([]);
    // Down again ten minutes later — well inside the suppression window, but
    // it is a new outage and must page.
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0 + 600_000)).toHaveLength(1);
  });

  test('each node is escalated and suppressed on its own', () => {
    const t0 = 3_000_000;
    expect(escalateStaleCacheNodes([node('a')], ['a', 'b'], t0)).toHaveLength(1);
    const both = escalateStaleCacheNodes([node('a'), node('b')], ['a', 'b'], t0 + 60_000);
    expect(both.map((n) => n.id)).toEqual(['b']);
  });

  test('a node that leaves the ready set does not hold its suppression forever', () => {
    const t0 = 4_000_000;
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0)).toHaveLength(1);
    // Disabled, so it is no longer a ready node at all.
    expect(escalateStaleCacheNodes([], [], t0 + 60_000)).toEqual([]);
    // Re-enabled and silent: a fresh alert, not a suppressed one.
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0 + 120_000)).toHaveLength(1);
  });
});
