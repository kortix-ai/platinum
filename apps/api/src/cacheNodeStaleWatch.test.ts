import { afterEach, describe, expect, test } from 'bun:test';
import {
  CACHE_NODE_STALE_SUPPRESSION_MS,
  cacheNodeGcPressure,
  escalateGcPressuredCacheNodes,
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

describe('cacheNodeGcPressure', () => {
  // PROD 2026-10-15: 7.6 GB live against a 7.88 GB limit, ~14 of 16 cores in GC.
  test('flags the 2026-10-15 node, by CPU and by heap headroom', () => {
    expect(cacheNodeGcPressure({ gc_cpu_fraction: 0.85 })).toContain('85%');
    expect(cacheNodeGcPressure({ heap_live_bytes: 7.6e9, go_memory_limit_bytes: 7_875_880_550 }))
      .toContain('GOMEMLIMIT');
  });

  test('leaves a healthy node, and a node too old to report, alone', () => {
    expect(cacheNodeGcPressure({ gc_cpu_fraction: 0.04, heap_live_bytes: 8e9, go_memory_limit_bytes: 25_769_803_776 }))
      .toBeNull();
    expect(cacheNodeGcPressure({ gc_cpu_fraction: null })).toBeNull();
    expect(cacheNodeGcPressure({})).toBeNull();
    expect(cacheNodeGcPressure(null)).toBeNull();
  });

  test('pressure pages once per hour per node, on its own suppression', () => {
    const t0 = 5_000_000;
    expect(escalateGcPressuredCacheNodes([node('a')], ['a'], t0)).toHaveLength(1);
    expect(escalateGcPressuredCacheNodes([node('a')], ['a'], t0 + 60_000)).toEqual([]);
    // A stale page for the same node is independent of the GC one.
    expect(escalateStaleCacheNodes([node('a')], ['a'], t0 + 60_000)).toHaveLength(1);
  });
});
