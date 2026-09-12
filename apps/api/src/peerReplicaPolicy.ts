import { createHash } from 'node:crypto';

// A peer replica is optional: S3 remains authoritative. Fail closed when a
// candidate cannot prove it has enough physical headroom. This is deliberately
// below the host agent's 85% emergency-reclaim watermark, so admitting a full
// rootfs + memory replica cannot immediately push the peer into emergency mode.
export const PEER_REPLICA_MAX_PROJECTED_DISK_USED_PCT = 80;
export const PEER_REPLICA_MAX_HEARTBEAT_AGE_MS = 2 * 60_000;
export const PEER_REPLICA_MAX_DISK_SAMPLE_AGE_MS = 2 * 60_000;
// Full replicas currently have no lifecycle-safe byte ledger or automatic
// eviction. Keep both the default and the operator-visible maximum at zero
// until fenced byte reservations and reclamation exist. The selector remains
// testable groundwork, but no runtime configuration can dispatch it yet.
export const DEFAULT_PEER_REPLICA_FANOUT = 0;
export const PEER_REPLICA_FANOUT_HARD_MAX = 0;

export type PeerReplicaCandidate = {
  id: string;
  region: string;
  lastHeartbeat: Date | string | null;
  metadata: unknown;
};

export type EligiblePeerReplicaTarget = PeerReplicaCandidate & {
  fsTotalBytes: number;
  fsAvailBytes: number;
  projectedAvailBytes: number;
  projectedUsedPct: number;
};

export type PeerReplicaRejectReason =
  | 'wrong_region'
  | 'cordoned'
  | 'stale_heartbeat'
  | 'missing_disk_metrics'
  | 'stale_disk_metrics'
  | 'disk_pressure';

export type PeerReplicaSelection = {
  expectedBytes: number;
  targets: EligiblePeerReplicaTarget[];
  eligibleCount: number;
  rejected: Record<PeerReplicaRejectReason, number>;
};

function rejectedCounts(): Record<PeerReplicaRejectReason, number> {
  return {
    wrong_region: 0,
    cordoned: 0,
    stale_heartbeat: 0,
    missing_disk_metrics: 0,
    stale_disk_metrics: 0,
    disk_pressure: 0,
  };
}

function finiteNonNegative(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function diskMetrics(metadata: unknown, nowMs: number): { total: number; avail: number } | 'stale' | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const usage = (metadata as any).diskUsage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const sampledAt = Date.parse(String((metadata as any).diskUsageAt ?? ''));
  const sampleAge = nowMs - sampledAt;
  if (!Number.isFinite(sampledAt) || sampleAge < 0 || sampleAge > PEER_REPLICA_MAX_DISK_SAMPLE_AGE_MS) return 'stale';
  const total = finiteNonNegative(usage.fsTotalBytes);
  const avail = finiteNonNegative(usage.fsAvailBytes);
  if (total === null || avail === null || total <= 0 || avail > total) return null;
  return { total, avail };
}

function isCordoned(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const raw = (metadata as any).cordoned;
  return raw === true || raw === 'true';
}

function heartbeatFresh(lastHeartbeat: Date | string | null, nowMs: number): boolean {
  if (!lastHeartbeat) return false;
  const at = lastHeartbeat instanceof Date ? lastHeartbeat.getTime() : Date.parse(lastHeartbeat);
  const age = nowMs - at;
  return Number.isFinite(at) && age >= 0 && age <= PEER_REPLICA_MAX_HEARTBEAT_AGE_MS;
}

function stableTieBreak(seed: string, hostId: string): string {
  return createHash('sha256').update(`${seed}\0${hostId}`).digest('hex');
}

/**
 * Select optional full stop-snapshot replica targets.
 *
 * The caller supplies ready, family-compatible peers. This policy adds the
 * storage-specific gates which the old `peers.slice(0, 2)` path lacked:
 * same-region only, a fresh heartbeat, physical disk metrics, and projected
 * usage below the emergency headroom boundary. Selection is stable across DB
 * row order and spreads equal candidates with a snapshot-specific hash.
 */
export function selectPeerReplicaTargets(input: {
  sandboxId: string;
  snapVersion: number;
  sourceRegion: string;
  expectedBytes: number;
  fanout: number;
  candidates: PeerReplicaCandidate[];
  now?: Date;
}): PeerReplicaSelection {
  const rejected = rejectedCounts();
  const expectedBytes = finiteNonNegative(input.expectedBytes) ?? 0;
  const fanout = Math.max(0, Math.floor(Number.isFinite(input.fanout) ? input.fanout : 0));
  const nowMs = (input.now ?? new Date()).getTime();
  const eligible: Array<EligiblePeerReplicaTarget & { tieBreak: string }> = [];

  for (const candidate of input.candidates) {
    if (candidate.region !== input.sourceRegion) {
      rejected.wrong_region++;
      continue;
    }
    if (isCordoned(candidate.metadata)) {
      rejected.cordoned++;
      continue;
    }
    if (!heartbeatFresh(candidate.lastHeartbeat, nowMs)) {
      rejected.stale_heartbeat++;
      continue;
    }
    const metrics = diskMetrics(candidate.metadata, nowMs);
    if (metrics === 'stale') {
      rejected.stale_disk_metrics++;
      continue;
    }
    if (!metrics || expectedBytes <= 0) {
      rejected.missing_disk_metrics++;
      continue;
    }
    const projectedAvailBytes = metrics.avail - expectedBytes;
    const projectedUsedPct = 100 * (1 - projectedAvailBytes / metrics.total);
    if (projectedAvailBytes < 0 || projectedUsedPct > PEER_REPLICA_MAX_PROJECTED_DISK_USED_PCT) {
      rejected.disk_pressure++;
      continue;
    }
    eligible.push({
      ...candidate,
      fsTotalBytes: metrics.total,
      fsAvailBytes: metrics.avail,
      projectedAvailBytes,
      projectedUsedPct,
      tieBreak: stableTieBreak(`${input.sandboxId}:${input.snapVersion}`, candidate.id),
    });
  }

  eligible.sort((a, b) =>
    a.projectedUsedPct - b.projectedUsedPct
    || a.tieBreak.localeCompare(b.tieBreak)
    || a.id.localeCompare(b.id));

  return {
    expectedBytes,
    eligibleCount: eligible.length,
    targets: eligible.slice(0, fanout).map(({ tieBreak: _tieBreak, ...target }) => target),
    rejected,
  };
}
