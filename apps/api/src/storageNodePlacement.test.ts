import { describe, expect, test } from 'bun:test';
import {
  storageNodeAdmissionRefusal,
  storageNodeFloorBytes,
  storageNodeLimits,
  storageNodeLoad,
  storageNodeUsableBytes,
  rankStorageNodes,
  type PlaceableNode,
  type StorageNodeLimits,
} from './storageNodePlacement';

const TB = 1_000_000_000_000;
const GIB = 1024 ** 3;
const NOW = Date.UTC(2026, 8, 19, 12, 0, 0);

// No floor and a generous telemetry ceiling, so a test that is about one rule
// is not quietly also about the other two.
const NO_FLOOR: StorageNodeLimits = { minFreeGiB: 0, minFreePct: 0, telemetryMaxAgeS: 120 };

function node(over: Partial<PlaceableNode> = {}): PlaceableNode {
  return {
    id: 'snode_a',
    region: 'fr-par',
    zone: null,
    state: 'ready',
    capacityBytes: 10 * TB,
    reservedBytes: 0,
    usedBytes: 0,
    weight: 100,
    serviceKind: 'blockstore',
    failureDomain: null,
    lastHeartbeat: new Date(NOW - 5_000),
    metadata: {},
    ...over,
  };
}

describe('usable capacity', () => {
  test('is capacity minus the reservation minus what is already held', () => {
    expect(storageNodeUsableBytes({ capacityBytes: 100, reservedBytes: 10, usedBytes: 30 })).toBe(60);
  });

  test('never goes negative, so over-commitment cannot read as credit', () => {
    // An agent over-reporting, or a capacity lowered under a node, must produce
    // "no room", never a negative number some other arithmetic treats as space.
    expect(storageNodeUsableBytes({ capacityBytes: 100, reservedBytes: 80, usedBytes: 50 })).toBe(0);
  });

  test('load is the used fraction, clamped', () => {
    expect(storageNodeLoad({ capacityBytes: 100, usedBytes: 25 })).toBe(0.25);
    expect(storageNodeLoad({ capacityBytes: 0, usedBytes: 0 })).toBe(1);
    expect(storageNodeLoad({ capacityBytes: 100, usedBytes: 500 })).toBe(1);
  });
});

describe('the free-space floor', () => {
  test('is the stricter of the absolute and the proportional floor', () => {
    const limits: StorageNodeLimits = { minFreeGiB: 50, minFreePct: 10, telemetryMaxAgeS: 120 };
    // 10% of 10 TB is far more than 50 GiB, so the percentage wins.
    expect(storageNodeFloorBytes({ capacityBytes: 10 * TB }, limits)).toBe(Math.ceil(10 * TB * 0.1));
    // On a small node the absolute floor is the stricter one.
    expect(storageNodeFloorBytes({ capacityBytes: 100 * GIB }, limits)).toBe(50 * GIB);
  });

  test('the shipped defaults are a real floor, not zero', () => {
    const limits = storageNodeLimits();
    expect(limits.minFreeGiB).toBeGreaterThan(0);
    expect(limits.minFreePct).toBeGreaterThan(0);
    expect(limits.telemetryMaxAgeS).toBeGreaterThan(0);
  });
});

describe('admission fails closed', () => {
  test('a node that never heartbeated is refused, not treated as empty', () => {
    const r = storageNodeAdmissionRefusal(node({ lastHeartbeat: null }), 1 * TB, NO_FLOOR, { now: NOW });
    expect(r?.code).toBe('storage_node_telemetry_stale');
    expect(r?.detail).toContain('never heartbeated');
  });

  test('telemetry past the configured ceiling is refused', () => {
    const limits: StorageNodeLimits = { ...NO_FLOOR, telemetryMaxAgeS: 10 };
    // Inside the ceiling, admitted.
    expect(storageNodeAdmissionRefusal(node({ lastHeartbeat: new Date(NOW - 9_000) }), 1 * TB, limits, { now: NOW })).toBeNull();
    // Past it, refused — the usage number describes the box as it was.
    const r = storageNodeAdmissionRefusal(node({ lastHeartbeat: new Date(NOW - 11_000) }), 1 * TB, limits, { now: NOW });
    expect(r?.code).toBe('storage_node_telemetry_stale');
  });

  test('a beat outside the placement freshness window is refused even when the ceiling is generous', () => {
    // The two windows are independent: a very large telemetryMaxAgeS must not
    // be able to admit a node that is no longer present.
    const limits: StorageNodeLimits = { ...NO_FLOOR, telemetryMaxAgeS: 86_400 };
    const r = storageNodeAdmissionRefusal(node({ lastHeartbeat: new Date(NOW - 60_000) }), 1 * TB, limits, { now: NOW });
    expect(r?.code).toBe('storage_node_telemetry_stale');
  });

  test('anything but ready is refused, and the state is named', () => {
    for (const state of ['joining', 'degraded', 'draining', 'offline', 'disabled', 'removed', 'registering']) {
      const r = storageNodeAdmissionRefusal(node({ state }), 1 * TB, NO_FLOOR, { now: NOW });
      expect(r?.code).toBe('storage_node_not_ready');
      expect(r?.detail).toContain(state);
    }
  });

  test('a depooled node is refused with the reason it reported', () => {
    const r = storageNodeAdmissionRefusal(
      node({ metadata: { topology_depooled: true, depool_reason: 'disk_unhealthy' } }),
      1 * TB, NO_FLOOR, { now: NOW },
    );
    expect(r?.code).toBe('storage_node_depooled');
    expect(r?.detail).toBe('disk_unhealthy');
  });

  test('a node running a different service kind is refused when one is asked for', () => {
    const r = storageNodeAdmissionRefusal(node(), 1 * TB, NO_FLOOR, { now: NOW, serviceKind: 'objectstore' });
    expect(r?.code).toBe('storage_node_service_kind');
    // ...and not refused when the caller does not care which service it is.
    expect(storageNodeAdmissionRefusal(node(), 1 * TB, NO_FLOOR, { now: NOW })).toBeNull();
  });

  test('the reservation and the fleet floor are both subtracted, not either-or', () => {
    const limits: StorageNodeLimits = { minFreeGiB: 0, minFreePct: 10, telemetryMaxAgeS: 120 };
    const n = node({ capacityBytes: 1000, reservedBytes: 100, usedBytes: 200 });
    // usable = 1000 - 100 - 200 = 700; floor = 10% of 1000 = 100; so 600 fits.
    expect(storageNodeAdmissionRefusal(n, 600, limits, { now: NOW })).toBeNull();
    const r = storageNodeAdmissionRefusal(n, 601, limits, { now: NOW });
    expect(r?.code).toBe('storage_node_capacity');
    expect(r?.detail).toContain('600 available');
  });
});

describe('ranking', () => {
  const limits = NO_FLOOR;

  test('inadmissible nodes are dropped, not merely sorted last', () => {
    const ranked = rankStorageNodes([
      node({ id: 'snode_stale', lastHeartbeat: null }),
      node({ id: 'snode_drain', state: 'draining' }),
      node({ id: 'snode_ok' }),
    ], { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW });
    expect(ranked.map((r) => r.node.id)).toEqual(['snode_ok']);
  });

  test('a fleet with no admissible node ranks to nothing rather than guessing', () => {
    const ranked = rankStorageNodes(
      [node({ id: 'snode_full', capacityBytes: 1000, usedBytes: 1000 })],
      { requestedBytes: 1, region: 'fr-par', limits, now: NOW },
    );
    expect(ranked).toEqual([]);
  });

  test('most usable bytes first, weight scaling the share it appears to offer', () => {
    const ranked = rankStorageNodes([
      node({ id: 'snode_small', capacityBytes: 2 * TB }),
      node({ id: 'snode_big', capacityBytes: 8 * TB }),
      node({ id: 'snode_mid', capacityBytes: 4 * TB }),
    ], { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW });
    expect(ranked.map((r) => r.node.id)).toEqual(['snode_big', 'snode_mid', 'snode_small']);

    // Halving a node's weight halves the free space it appears to offer, which
    // is what weight means everywhere else in this codebase.
    const weighted = rankStorageNodes([
      node({ id: 'snode_big', capacityBytes: 8 * TB, weight: 1 }),
      node({ id: 'snode_mid', capacityBytes: 4 * TB, weight: 100 }),
    ], { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW });
    expect(weighted[0]!.node.id).toBe('snode_mid');
  });

  test('a node outside the domains already in use wins over a bigger one inside them', () => {
    const ranked = rankStorageNodes([
      node({ id: 'snode_same_rack', capacityBytes: 9 * TB, failureDomain: 'rack-1' }),
      node({ id: 'snode_other_rack', capacityBytes: 2 * TB, failureDomain: 'rack-2' }),
    ], { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW, avoidFailureDomains: ['rack-1'] });
    expect(ranked.map((r) => r.node.id)).toEqual(['snode_other_rack', 'snode_same_rack']);
    expect(ranked[0]!.distinctFailureDomain).toBe(true);
    expect(ranked[1]!.distinctFailureDomain).toBe(false);
  });

  test('an unlabelled node counts as distinct — a labelling gap is not an outage', () => {
    const ranked = rankStorageNodes(
      [node({ id: 'snode_unlabelled', failureDomain: null })],
      { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW, avoidFailureDomains: ['rack-1'] },
    );
    expect(ranked[0]!.distinctFailureDomain).toBe(true);
  });

  test('avoidance demotes rather than excludes, so a single-rack fleet still places', () => {
    const ranked = rankStorageNodes(
      [node({ id: 'snode_only', failureDomain: 'rack-1' })],
      { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW, avoidFailureDomains: ['rack-1'] },
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.distinctFailureDomain).toBe(false);
  });

  test('ties break on load, then deterministically on id', () => {
    const ranked = rankStorageNodes([
      node({ id: 'snode_b', capacityBytes: 4 * TB, usedBytes: 0, reservedBytes: 1 * TB }),
      node({ id: 'snode_a', capacityBytes: 4 * TB, usedBytes: 1 * TB, reservedBytes: 0 }),
    ], { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW });
    // Both have 3 TB usable. snode_b holds nothing, so it is the emptier box.
    expect(ranked.map((r) => r.node.id)).toEqual(['snode_b', 'snode_a']);

    const tied = rankStorageNodes([
      node({ id: 'snode_z' }),
      node({ id: 'snode_a' }),
    ], { requestedBytes: 1 * TB, region: 'fr-par', limits, now: NOW });
    expect(tied.map((r) => r.node.id)).toEqual(['snode_a', 'snode_z']);
  });
});
