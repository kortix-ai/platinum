import { afterEach, describe, expect, test } from 'bun:test';
import {
  STORAGE_NODE_STALE_SUPPRESSION_MS,
  escalateStaleStorageNodes,
  resetStorageNodeStaleWatchForTest,
  type StaleStorageNodeRow,
} from './storageNodeStaleWatch';

afterEach(() => resetStorageNodeStaleWatchForTest());

const node = (id: string, state = 'ready'): StaleStorageNodeRow => ({
  id, label: `store-${id}`, region: 'fr-par', state, lastHeartbeat: new Date(0),
});

describe('escalateStaleStorageNodes', () => {
  test('escalates once and then suppresses for an hour', () => {
    const t0 = 1_000_000;
    expect(escalateStaleStorageNodes([node('a')], ['a'], t0).map((n) => n.id)).toEqual(['a']);
    // Every minute for the next hour: still down, still silent, no new page.
    for (let m = 1; m <= 59; m++) {
      expect(escalateStaleStorageNodes([node('a')], ['a'], t0 + m * 60_000)).toEqual([]);
    }
    expect(escalateStaleStorageNodes([node('a')], ['a'], t0 + STORAGE_NODE_STALE_SUPPRESSION_MS).map((n) => n.id))
      .toEqual(['a']);
  });

  test('a node that comes back clears its suppression, so the NEXT outage alerts', () => {
    const t0 = 2_000_000;
    expect(escalateStaleStorageNodes([node('a')], ['a'], t0)).toHaveLength(1);
    // Beating again: absent from `silent` while still a watched node.
    expect(escalateStaleStorageNodes([], ['a'], t0 + 60_000)).toEqual([]);
    // Down again ten minutes later — well inside the suppression window, but it
    // is a new outage and must page.
    expect(escalateStaleStorageNodes([node('a')], ['a'], t0 + 600_000)).toHaveLength(1);
  });

  test('each node is escalated and suppressed on its own', () => {
    const t0 = 3_000_000;
    expect(escalateStaleStorageNodes([node('a')], ['a', 'b'], t0)).toHaveLength(1);
    const both = escalateStaleStorageNodes([node('a'), node('b')], ['a', 'b'], t0 + 60_000);
    expect(both.map((n) => n.id)).toEqual(['b']);
  });

  test('a node that leaves the watched states does not hold a suppression forever', () => {
    const t0 = 4_000_000;
    expect(escalateStaleStorageNodes([node('a')], ['a'], t0)).toHaveLength(1);
    // Disabled / removed / deleted: it is no longer in the watched set at all.
    expect(escalateStaleStorageNodes([], [], t0 + 60_000)).toEqual([]);
    // Re-enrolled later and silent again — a fresh alert, not a suppressed one.
    expect(escalateStaleStorageNodes([node('a', 'joining')], ['a'], t0 + 120_000)).toHaveLength(1);
  });

  test('a node that registered and never beat is silent, not new', () => {
    // The single most common way a fresh box is quietly useless: enrollment
    // completed, the agent never started. It is in `joining`, it has a null
    // heartbeat, and it must page like any other silence.
    const never: StaleStorageNodeRow = {
      id: 'c', label: 'store-c', region: 'fr-par', state: 'joining', lastHeartbeat: null,
    };
    expect(escalateStaleStorageNodes([never], ['c'], 5_000_000).map((n) => n.id)).toEqual(['c']);
  });
});
