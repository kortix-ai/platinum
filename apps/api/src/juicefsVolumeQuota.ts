// Transactional Development JuiceFS admission policy.
//
// This is deliberately separate from object-FUSE Shared Volume reservations:
// JuiceFS quota enforcement happens in its metadata filesystem on the host,
// while this module owns only organization/tier admission and durable rate
// windows. Zero always disables the corresponding operation.

import { ulid } from 'ulid';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { juicefsVolumeRateEvents, volumeAttachments, volumeSnapshots, volumes, volumeWriteLeases } from './db/schema';
import { juicefsVolumeLimits, type JuicefsVolumeLimits } from './config';
import { assertVolumeCapacityWithinMax } from './volumeCapacity';
import { heldJuicefsVolumeSlots } from './juicefsParkedRecovery';
import {
  existingJuicefsRwAttachmentsByVolume,
  incomingJuicefsRwAttachmentsByVolume,
  juicefsEffectiveRwAttachmentCap,
  juicefsRwAttachmentCapExceededVolume,
  juicefsRwMountAdmissible,
  juicefsSandboxMountsAdmissible,
  type JuicefsAttachLimitInput,
} from './juicefsAttachmentLimits';

export type { JuicefsAttachLimitInput } from './juicefsAttachmentLimits';

export const JUICEFS_GIB = 1024 ** 3;

export class JuicefsVolumeLimitError extends Error {
  constructor(readonly code: string, message: string, readonly status: 409 | 413 | 429 | 503 = 409) {
    super(message);
    this.name = 'JuicefsVolumeLimitError';
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RateAction = 'volume_create' | 'snapshot_create';

export async function lockJuicefsVolumeOrgInTransaction(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'juicefs-volume-admission:' + orgId}, 0))`);
}

async function cleanRateEvents(tx: Tx, orgId: string): Promise<void> {
  await tx.delete(juicefsVolumeRateEvents).where(and(
    eq(juicefsVolumeRateEvents.orgId, orgId),
    sql`${juicefsVolumeRateEvents.createdAt} < NOW() - INTERVAL '25 hours'`,
  ));
}

function assertWritable(limits: JuicefsVolumeLimits, operation: string): void {
  if (limits.emergencyWriteLock) {
    throw new JuicefsVolumeLimitError('juicefs_emergency_write_lock', `${operation} is disabled by the JuiceFS emergency write lock`, 503);
  }
}

async function enforceRate(tx: Tx, orgId: string, action: RateAction, limits: JuicefsVolumeLimits): Promise<void> {
  const windows = action === 'volume_create'
    ? [
        { interval: '1 minute', maximum: limits.juicefsVolumeCreatePerMinute, code: 'juicefs_volume_create_rate_minute' },
        { interval: '1 hour', maximum: limits.juicefsVolumeCreatePerHour, code: 'juicefs_volume_create_rate_hour' },
      ]
    : [
        { interval: '10 minutes', maximum: limits.juicefsVolumeSnapshotPerTenMinutes, code: 'juicefs_snapshot_rate_ten_minutes' },
        { interval: '1 day', maximum: limits.juicefsVolumeSnapshotPerDay, code: 'juicefs_snapshot_rate_day' },
      ];
  for (const window of windows) {
    if (window.maximum <= 0) throw new JuicefsVolumeLimitError(window.code, `${action.replace('_', ' ')} is disabled for this organization`, 429);
    const rows = await tx.execute(sql`
      SELECT count(*)::int AS count FROM juicefs_volume_rate_events
       WHERE org_id = ${orgId} AND action = ${action}
         AND created_at >= NOW() - ${window.interval}::interval
    `) as Array<{ count: number }>;
    if (Number(rows[0]?.count ?? 0) >= window.maximum) {
      throw new JuicefsVolumeLimitError(window.code, `${action.replace('_', ' ')} rate limit exceeded`, 429);
    }
  }
  await tx.insert(juicefsVolumeRateEvents).values({ id: `jfrate_${ulid()}`, orgId, action });
}

export async function admitJuicefsVolumeCreate(input: {
  orgId: string;
  sizeGiB: number;
  inodeQuota: number;
  /** Checked under the org admission lock before consuming rate quota. */
  replay?: (tx: Tx) => Promise<boolean>;
  insertPending: (tx: Tx) => Promise<void>;
}): Promise<{ replayed: boolean }> {
  if (!Number.isSafeInteger(input.sizeGiB) || input.sizeGiB <= 0 || !Number.isSafeInteger(input.inodeQuota) || input.inodeQuota <= 0) {
    throw new JuicefsVolumeLimitError('juicefs_volume_invalid_quota', 'invalid JuiceFS capacity or inode quota', 413);
  }
  return db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, input.orgId);
    // A replay must return the operation already accepted, so the capacity
    // ceiling is asserted only for a genuinely NEW create. Refusing a replay
    // because policy tightened afterwards would turn a lost response into a
    // permanent failure for a volume that already exists.
    if (await input.replay?.(tx)) return { replayed: true };
    // Engine-independent capacity ceiling, under the org admission lock this
    // transaction already holds. See volumeCapacity.ts.
    assertVolumeCapacityWithinMax(input.orgId, input.sizeGiB);
    await cleanRateEvents(tx, input.orgId);
    const limits = juicefsVolumeLimits(input.orgId);
    assertWritable(limits, 'JuiceFS volume creation');
    if (limits.juicefsVolumeMaxCount <= 0 || limits.juicefsVolumeMaxSizeGiB <= 0 || limits.juicefsVolumeMaxTotalGiB <= 0 || limits.juicefsVolumeMaxInodes <= 0) {
      throw new JuicefsVolumeLimitError('juicefs_volume_creation_disabled', 'JuiceFS volume creation is disabled for this organization', 503);
    }
    if (input.sizeGiB > limits.juicefsVolumeMaxSizeGiB) {
      throw new JuicefsVolumeLimitError('juicefs_volume_max_size', `volume size exceeds the ${limits.juicefsVolumeMaxSizeGiB} GiB organization limit`, 413);
    }
    if (input.inodeQuota > limits.juicefsVolumeMaxInodes) {
      throw new JuicefsVolumeLimitError('juicefs_volume_max_inodes', `inode quota exceeds the ${limits.juicefsVolumeMaxInodes} organization limit`, 413);
    }
    const totals = await tx.execute(sql`
      SELECT count(*)::int AS count, COALESCE(SUM(size_gb), 0)::bigint AS declared_gib
       FROM volumes
       WHERE org_id = ${input.orgId} AND driver = 'juicefs' AND deleted_at IS NULL
    `) as Array<{ count: number; declared_gib: number | string }>;
    if (Number(totals[0]?.count ?? 0) >= limits.juicefsVolumeMaxCount) {
      // DOES A DELETE PARKED FOR MANUAL RECOVERY STILL COUNT AGAINST THE CAP?
      //
      // The case against counting it: the tenant asked for the volume to be
      // gone, the control plane accepted, and nothing they can do will finish
      // it. Charging a slot for a delete THEY cannot complete punishes them for
      // our unresolved operation, and on the rig it was fatal — three parked
      // deletes took three of five slots and the organization simply could not
      // create another volume. Releasing the slot would have made the incident
      // invisible instead of blocking.
      //
      // The case for counting it, which is the one implemented: a park means
      // the outcome is UNKNOWN. The export may still exist, still hold bytes
      // and inodes against the real per-filesystem quota, and still be
      // mounted. Freeing the slot would let the organization create a
      // replacement while the original namespace is alive, so the cap would
      // stop bounding what is actually on the filesystem — an accounting
      // fiction that converts a bounded, visible problem into unbounded,
      // invisible overcommit on shared storage. The cap's job is to bound real
      // capacity, not to reflect intent.
      //
      // So the slot is held, and the price of that is honesty: the tenant must
      // be told, both on the volume (deletion_error carries
      // VOLUME_DELETE_AWAITING_RECOVERY) and here. A bare "you have reached
      // your 5 volume limit" on an organization holding three parked deletes is
      // true and useless — it points at deleting a volume, which is the one
      // action that cannot help.
      const held = await heldJuicefsVolumeSlots(tx, input.orgId);
      if (held > 0) {
        throw new JuicefsVolumeLimitError('juicefs_volume_max_count_manual_recovery',
          `organization has reached its ${limits.juicefsVolumeMaxCount} Shared Volume limit; ${held} of those `
          + `${held === 1 ? 'volume is' : 'volumes are'} held by a delete awaiting operator attention and cannot be freed by retrying`);
      }
      throw new JuicefsVolumeLimitError('juicefs_volume_max_count', `organization has reached its ${limits.juicefsVolumeMaxCount} Shared Volume limit`);
    }
    if (Number(totals[0]?.declared_gib ?? 0) + input.sizeGiB > limits.juicefsVolumeMaxTotalGiB) {
      throw new JuicefsVolumeLimitError('juicefs_volume_aggregate_capacity', `organization aggregate declared JuiceFS capacity would exceed ${limits.juicefsVolumeMaxTotalGiB} GiB`, 413);
    }
    await enforceRate(tx, input.orgId, 'volume_create', limits);
    await input.insertPending(tx);
    return { replayed: false };
  });
}

/**
 * Charge a batch of new desired JuiceFS exports against the live RW cap.
 *
 * The caller must hold the organization advisory lock before it locks the
 * referenced volume/resource rows. This lets a clone/fork admit its whole
 * manifest atomically: checking each entry independently before any INSERT
 * would under-count duplicate RW entries for one volume. Pending, attached,
 * and detaching rows all remain live writers until a detach receipt completes.
 */
/**
 * Unexpired direct-write leases per JuiceFS volume. A direct file write through
 * the host gateway holds one for its whole duration and is admitted as one more
 * read-write writer, so every writer admission counts them alongside live RW
 * attachments, and delete/checkpoint admission refuses while one is held.
 */
export async function activeJuicefsWriteLeases(tx: Tx, volumeIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!volumeIds.length) return out;
  const rows = await tx.select({ volumeId: volumeWriteLeases.volumeId, n: sql<number>`count(*)::int` })
    .from(volumeWriteLeases)
    .innerJoin(volumes, eq(volumes.id, volumeWriteLeases.volumeId))
    .where(and(
      inArray(volumeWriteLeases.volumeId, [...volumeIds]),
      eq(volumes.driver, 'juicefs'),
      sql`${volumeWriteLeases.expiresAt} > NOW()`,
    ))
    .groupBy(volumeWriteLeases.volumeId);
  for (const row of rows) out.set(row.volumeId, Number(row.n));
  return out;
}

export async function assertJuicefsRwAttachmentCapsAfterOrgLock(tx: Tx, input: {
  orgId: string;
  attachments: readonly JuicefsAttachLimitInput[];
}): Promise<void> {
  const incomingByVolume = incomingJuicefsRwAttachmentsByVolume(input.attachments);
  if (!incomingByVolume.size) return;
  const limits = juicefsVolumeLimits(input.orgId);
  assertWritable(limits, 'JuiceFS read-write attachment');
  if (!juicefsRwMountAdmissible(limits)) {
    throw new JuicefsVolumeLimitError('juicefs_rw_mount_disabled', 'read-write JuiceFS mounts are disabled for this organization', 503);
  }
  // Read the live writers as rows rather than as a count: an entry that
  // re-states an export the caller already holds is the same writer, and only
  // its identity (volume, sandbox, mount path) can say so.
  const writers = await tx.select({
    volumeId: volumeAttachments.volumeId,
    sandboxId: volumeAttachments.sandboxId,
    mountPath: volumeAttachments.mountPath,
  }).from(volumeAttachments)
    .innerJoin(volumes, eq(volumes.id, volumeAttachments.volumeId))
    .where(and(
      inArray(volumeAttachments.volumeId, [...incomingByVolume.keys()]),
      eq(volumes.driver, 'juicefs'),
      eq(volumeAttachments.mode, 'rw'),
      isNull(volumeAttachments.detachedAt),
      inArray(volumeAttachments.state, ['pending', 'attached', 'detaching']),
    ));
  // A direct write in flight through the host file gateway is a writer too.
  const existingByVolume = new Map(existingJuicefsRwAttachmentsByVolume(writers, input.attachments));
  for (const [volumeId, leases] of await activeJuicefsWriteLeases(tx, [...incomingByVolume.keys()])) {
    existingByVolume.set(volumeId, (existingByVolume.get(volumeId) ?? 0) + leases);
  }
  // Refuse a SECOND writer before the capacity number is consulted, and say so
  // in its own code. A second writer is a DIFFERENT export: a retry of the
  // attachment the caller already holds was subtracted above, so it reaches
  // the mount-path fence and is answered as the already-attached path it is,
  // instead of being reported as a concurrency problem the tenant does not
  // have. Two sandboxes writing one file on a JuiceFS volume lose
  // 24-38% of their appends and tear lines at the byte level, with every write
  // returning success: the append offset is derived from each client's cached
  // i_size (never atomically, in the JuiceFS client across hosts or in the
  // guest kernel across virtio-fs), and the guest cannot serialise the writers
  // itself because flock/fcntl do not cross the virtio-fs boundary. That is a
  // property of the storage stack, not a quota, so it must not be reachable by
  // raising juicefsVolumeMaxRwAttachments.
  if (!limits.allowConcurrentWriters) {
    const concurrentVolumeId = juicefsRwAttachmentCapExceededVolume(existingByVolume, incomingByVolume, 1);
    if (concurrentVolumeId) {
      throw new JuicefsVolumeLimitError(
        'juicefs_concurrent_writers_unsupported',
        'this volume already has a read-write attachment. A second concurrent writer is not admitted by default: '
          + 'two sandboxes writing the SAME FILE lose and tear each other\'s writes with no error, because appends are '
          + 'not atomic between sandboxes and flock/fcntl are not available inside a guest. Concurrent writers are safe '
          + 'only while they never write the same file. An operator can grant juicefsVolumeAllowConcurrentWriters for '
          + 'this organization once that is true of the workload',
      );
    }
  }
  const exceededVolumeId = juicefsRwAttachmentCapExceededVolume(
    existingByVolume, incomingByVolume, juicefsEffectiveRwAttachmentCap(limits),
  );
  if (exceededVolumeId) {
    throw new JuicefsVolumeLimitError('juicefs_rw_attachment_limit', `volume has reached its ${limits.juicefsVolumeMaxRwAttachments} read-write attachment limit`);
  }
}

export async function assertJuicefsAttachLimitsInTransaction(tx: Tx, input: {
  orgId: string; volumeId: string; sandboxId: string; mode: 'ro' | 'rw';
  /** Pass it whenever the route knows it: it is what makes a retry a retry. */
  mountPath?: string;
}): Promise<void> {
  await lockJuicefsVolumeOrgInTransaction(tx, input.orgId);
  await assertJuicefsRwAttachmentCapsAfterOrgLock(tx, { orgId: input.orgId, attachments: [input] });
  const limits = juicefsVolumeLimits(input.orgId);
  const mounted = await tx.execute(sql`
    SELECT count(*)::int AS count FROM volume_attachments a
      JOIN volumes v ON v.id = a.volume_id
     WHERE a.sandbox_id = ${input.sandboxId} AND v.driver = 'juicefs'
       AND a.detached_at IS NULL AND a.state IN ('pending', 'attached', 'detaching')
  `) as Array<{ count: number }>;
  if (!juicefsSandboxMountsAdmissible(limits) || Number(mounted[0]?.count ?? 0) >= limits.juicefsVolumeMaxMountedPerSandbox) {
    throw new JuicefsVolumeLimitError('juicefs_mounted_limit', `sandbox has reached its ${limits.juicefsVolumeMaxMountedPerSandbox} JuiceFS mounted-volume limit`);
  }
}

export async function admitJuicefsSnapshot(input: {
  orgId: string; volumeId: string; snapshotId: string; sourceGeneration: number; retentionUntil: Date | null;
  /** Pessimistic per-clone reservation while the host measures logical clone use. */
  reservedBytes: number; reservedInodes: number;
  replay?: (tx: Tx) => Promise<boolean>;
  /** Runs under the same org lock before snapshot visibility/rate consumption. */
  prepare?: (tx: Tx) => Promise<void>;
  afterInsert?: (tx: Tx) => Promise<void>;
}): Promise<{ replayed: boolean }> {
  return db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, input.orgId);
    if (await input.replay?.(tx)) return { replayed: true };
    await cleanRateEvents(tx, input.orgId);
    const limits = juicefsVolumeLimits(input.orgId);
    assertWritable(limits, 'JuiceFS checkpoint creation');
    if (!limits.allowSnapshots || limits.juicefsVolumeMaxSnapshotsPerVolume <= 0
      || limits.juicefsSnapshotMaxTotalGiB <= 0 || limits.juicefsSnapshotMaxTotalInodes <= 0
      || limits.juicefsSnapshotRetentionDays <= 0) {
      throw new JuicefsVolumeLimitError('juicefs_snapshots_disabled', 'JuiceFS checkpoints are disabled for this organization', 503);
    }
    // A direct write cannot be frozen like a guest, so a checkpoint waits for it.
    if ((await activeJuicefsWriteLeases(tx, [input.volumeId])).size) {
      throw new JuicefsVolumeLimitError('juicefs_direct_write_busy', 'a direct file write to this volume is in progress; retry the checkpoint after it completes');
    }
    const existing = await tx.execute(sql`
      SELECT count(*)::int AS count FROM volume_snapshots
       WHERE volume_id = ${input.volumeId} AND driver = 'juicefs' AND deleted_at IS NULL
    `) as Array<{ count: number }>;
    if (Number(existing[0]?.count ?? 0) >= limits.juicefsVolumeMaxSnapshotsPerVolume) {
      throw new JuicefsVolumeLimitError('juicefs_snapshot_count', `volume has reached its ${limits.juicefsVolumeMaxSnapshotsPerVolume} checkpoint limit`);
    }
    if (!Number.isSafeInteger(input.reservedBytes) || input.reservedBytes < 0 || !Number.isSafeInteger(input.reservedInodes) || input.reservedInodes < 0) {
      throw new JuicefsVolumeLimitError('juicefs_snapshot_invalid_reservation', 'invalid JuiceFS snapshot logical reservation', 413);
    }
    const aggregate = await tx.execute(sql`
      SELECT COALESCE(SUM(reserved_bytes), 0)::bigint AS bytes,
             COALESCE(SUM(reserved_inodes), 0)::bigint AS inodes
       FROM volume_snapshots
       WHERE org_id = ${input.orgId} AND driver = 'juicefs'
         -- A failed metadata clone can still retain a hidden staging/version
         -- allocation. Keep its reservation in aggregate admission until a
         -- verified snapshot-delete receipt zeros it; otherwise repeated
         -- failed clones silently bypass both byte and inode limits.
         AND deleted_at IS NULL
    `) as Array<{ bytes: number | string; inodes: number | string }>;
    if (Number(aggregate[0]?.bytes ?? 0) + input.reservedBytes > limits.juicefsSnapshotMaxTotalGiB * JUICEFS_GIB) {
      throw new JuicefsVolumeLimitError('juicefs_snapshot_aggregate_capacity', `organization snapshot logical reservation would exceed ${limits.juicefsSnapshotMaxTotalGiB} GiB`, 413);
    }
    if (Number(aggregate[0]?.inodes ?? 0) + input.reservedInodes > limits.juicefsSnapshotMaxTotalInodes) {
      throw new JuicefsVolumeLimitError('juicefs_snapshot_aggregate_inodes', 'organization snapshot inode reservation would exceed its configured limit', 413);
    }
    await input.prepare?.(tx);
    await enforceRate(tx, input.orgId, 'snapshot_create', limits);
    await tx.insert(volumeSnapshots).values({
      id: input.snapshotId, volumeId: input.volumeId, orgId: input.orgId,
      // `type` is the stable public Local|Shared category. JuiceFS is an
      // immutable driver, never a third type legacy clients could reinterpret.
      type: 'shared', driver: 'juicefs', state: 'creating', sourceGeneration: input.sourceGeneration,
      retentionUntil: input.retentionUntil, reservedBytes: input.reservedBytes, reservedInodes: input.reservedInodes,
      stagingCleanupAfter: new Date(Date.now() + 30 * 60_000),
    });
    await input.afterInsert?.(tx);
    return { replayed: false };
  });
}

export function juicefsVolumeLimitResponse(error: unknown): { status: number; body: { error: string; code: string } } | null {
  if (!(error instanceof JuicefsVolumeLimitError)) return null;
  return { status: error.status, body: { error: error.message, code: error.code } };
}
