import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_PEER_REPLICA_FANOUT,
  PEER_REPLICA_FANOUT_HARD_MAX,
  PEER_REPLICA_MAX_PROJECTED_DISK_USED_PCT,
  selectPeerReplicaTargets,
  type PeerReplicaCandidate,
} from './peerReplicaPolicy';

const GiB = 1024 ** 3;
const now = new Date('2026-08-13T00:00:00.000Z');

function peer(overrides: Partial<PeerReplicaCandidate> & { id: string }): PeerReplicaCandidate {
  return {
    region: 'fr-par',
    lastHeartbeat: new Date(now.getTime() - 30_000),
    metadata: { diskUsage: { fsTotalBytes: 1_000 * GiB, fsAvailBytes: 500 * GiB }, diskUsageAt: now.toISOString() },
    ...overrides,
  };
}

describe('peer replica admission policy', () => {
  test('defaults to disabled until full replicas have bounded lifecycle reclamation', () => {
    expect(DEFAULT_PEER_REPLICA_FANOUT).toBe(0);
    expect(PEER_REPLICA_FANOUT_HARD_MAX).toBe(0);
  });

  test('selects the healthiest same-region peer independent of database row order', () => {
    const candidates = [
      peer({ id: 'host-full', metadata: { diskUsage: { fsTotalBytes: 1_000 * GiB, fsAvailBytes: 300 * GiB }, diskUsageAt: now.toISOString() } }),
      peer({ id: 'host-empty', metadata: { diskUsage: { fsTotalBytes: 1_000 * GiB, fsAvailBytes: 800 * GiB }, diskUsageAt: now.toISOString() } }),
    ];
    const select = (rows: PeerReplicaCandidate[]) => selectPeerReplicaTargets({
      sandboxId: 'sbx_1', snapVersion: 7, sourceRegion: 'fr-par', expectedBytes: 24 * GiB,
      fanout: 1, candidates: rows, now,
    });

    expect(select(candidates).targets.map((p) => p.id)).toEqual(['host-empty']);
    expect(select([...candidates].reverse()).targets.map((p) => p.id)).toEqual(['host-empty']);
  });

  test('fails closed for cross-region, cordoned, stale, unmeasured, and pressured peers', () => {
    const result = selectPeerReplicaTargets({
      sandboxId: 'sbx_2', snapVersion: 1, sourceRegion: 'fr-par', expectedBytes: 24 * GiB,
      fanout: 8,
      candidates: [
        peer({ id: 'cross-region', region: 'nl-ams' }),
        // Production metadata historically serializes cordon state as a string.
        peer({ id: 'cordoned', metadata: { cordoned: 'true', diskUsage: { fsTotalBytes: 1_000 * GiB, fsAvailBytes: 900 * GiB }, diskUsageAt: now.toISOString() } }),
        peer({ id: 'stale', lastHeartbeat: new Date(now.getTime() - 121_000) }),
        peer({ id: 'unmeasured', metadata: {} }),
        peer({ id: 'stale-metrics', metadata: { diskUsage: { fsTotalBytes: 1_000 * GiB, fsAvailBytes: 900 * GiB }, diskUsageAt: new Date(now.getTime() - 121_000).toISOString() } }),
        peer({ id: 'pressured', metadata: { diskUsage: { fsTotalBytes: 1_000 * GiB, fsAvailBytes: 210 * GiB }, diskUsageAt: now.toISOString() } }),
      ],
      now,
    });

    expect(result.targets).toEqual([]);
    expect(result.rejected).toEqual({
      wrong_region: 1,
      cordoned: 1,
      stale_heartbeat: 1,
      missing_disk_metrics: 1,
      stale_disk_metrics: 1,
      disk_pressure: 1,
    });
  });

  test('accounts for the full rootfs + memory + sidecar bytes before admission', () => {
    const expectedBytes = 24 * GiB;
    const result = selectPeerReplicaTargets({
      sandboxId: 'sbx_3', snapVersion: 3, sourceRegion: 'fr-par', expectedBytes,
      fanout: 1,
      candidates: [peer({ id: 'host-a' })],
      now,
    });

    expect(result.expectedBytes).toBe(expectedBytes);
    expect(result.targets[0]?.projectedAvailBytes).toBe(476 * GiB);
    expect(result.targets[0]?.projectedUsedPct).toBeLessThanOrEqual(PEER_REPLICA_MAX_PROJECTED_DISK_USED_PCT);
  });

  test('fanout zero disables dispatch without weakening admission accounting', () => {
    const result = selectPeerReplicaTargets({
      sandboxId: 'sbx_4', snapVersion: 2, sourceRegion: 'fr-par', expectedBytes: 24 * GiB,
      fanout: 0, candidates: [peer({ id: 'host-a' })], now,
    });

    expect(result.eligibleCount).toBe(1);
    expect(result.targets).toEqual([]);
  });
});
