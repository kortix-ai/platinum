import { ulid } from 'ulid';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import {
  sharedVolumeQuotaReservations,
  sharedVolumeRateEvents,
  volumeAttachments,
  volumeSnapshots,
  volumes,
} from './db/schema';
import { sharedVolumeLimits, type SharedVolumeLimits } from './config';

export const GIB = 1024 ** 3;

export class SharedVolumeLimitError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 409 | 413 | 429 | 503 = 409,
  ) {
    super(message);
    this.name = 'SharedVolumeLimitError';
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RateAction = 'volume_create' | 'snapshot_create';
type ReservationKind = 'upload' | 'copy' | 'snapshot' | 'multipart' | 'resize';

async function lockOrg(tx: Tx, orgId: string): Promise<void> {
  // A transaction-scoped advisory lock is shared by every CP replica. The
  // namespace string prevents collisions with unrelated advisory-lock users.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'shared-volume-quota:' + orgId}, 0))`);
}

/** Establish the canonical Shared Volume lock order before a caller locks a
 * sandbox, volume, attachment, or capability row. Advisory locks are
 * transaction-scoped and reentrant, so the admission helper may safely call
 * this again after its caller has established the order. */
export async function lockSharedVolumeOrgInTransaction(tx: Tx, orgId: string): Promise<void> {
  await lockOrg(tx, orgId);
}

/**
 * Drivers that hold a byte reservation in `shared_volume_quota_reservations`.
 *
 * `object_fuse` is the original and the default everywhere, so every existing
 * call site behaves exactly as it always has. `lix` is the EXPERIMENTAL backend
 * and is accounted in its OWN aggregate, never pooled with object-FUSE.
 */
export type SharedVolumeQuotaDriver = 'object_fuse' | 'lix';

/**
 * Org-wide accounted bytes for ONE driver. This is POOLED accounting: an
 * organization's whole aggregate ceiling.
 *
 * The drivers are kept in separate pools deliberately. Summing them would mean
 * a Lix evaluation volume could exhaust the budget that admits object-FUSE
 * writes — a live, billed product throttled by an experiment — and a growing
 * object-FUSE estate could equally starve the experiment.
 *
 * The reservation term is scoped by JOINING to the reserved volume's driver.
 * `COALESCE(v.driver, 'object_fuse')` keeps an org-level reservation (no
 * `volume_id`) in the object-FUSE pool, which is where every such row lives
 * today, so this is byte-identical for object_fuse: before this change no Lix
 * reservation could exist, and after it no Lix reservation is counted here.
 * Without that join, enabling Lix writes would have silently tightened
 * object-FUSE admission.
 */
async function accountedBytes(tx: Tx, orgId: string, driver: SharedVolumeQuotaDriver = 'object_fuse'): Promise<number> {
  const rows = await tx.execute(sql`
    SELECT
      COALESCE((SELECT SUM(usage_bytes) FROM volumes
                 WHERE org_id = ${orgId} AND driver = ${driver}
                   AND deletion_completed_at IS NULL), 0)::bigint
      + COALESCE((SELECT SUM(physical_bytes) FROM volume_snapshots
                   WHERE org_id = ${orgId} AND driver = ${driver}
                     AND deleted_at IS NULL), 0)::bigint
      + COALESCE((SELECT SUM(r.bytes) FROM shared_volume_quota_reservations r
                   LEFT JOIN volumes v ON v.id = r.volume_id
                   WHERE r.org_id = ${orgId}
                     AND COALESCE(v.driver, 'object_fuse') = ${driver}
                     AND ((r.durable AND r.state IN ('active', 'ambiguous'))
                       OR (NOT r.durable AND r.state = 'active' AND r.expires_at > NOW()))), 0)::bigint
      AS total
  `) as Array<{ total: string | number }>;
  return Number(rows[0]?.total ?? 0);
}

async function cleanExpired(tx: Tx, orgId: string): Promise<void> {
  await tx.delete(sharedVolumeQuotaReservations).where(and(
    eq(sharedVolumeQuotaReservations.orgId, orgId),
    eq(sharedVolumeQuotaReservations.durable, false),
    sql`${sharedVolumeQuotaReservations.expiresAt} <= NOW()`,
  ));
  await tx.delete(sharedVolumeRateEvents).where(and(
    eq(sharedVolumeRateEvents.orgId, orgId),
    sql`${sharedVolumeRateEvents.createdAt} < NOW() - INTERVAL '25 hours'`,
  ));
}

function assertWriteEnabled(limits: SharedVolumeLimits, operation: string): void {
  if (limits.emergencyWriteLock) {
    throw new SharedVolumeLimitError('shared_volume_emergency_write_lock', `${operation} is disabled by the emergency Shared Volume write lock`, 503);
  }
}

async function enforceRate(tx: Tx, orgId: string, action: RateAction, limits: SharedVolumeLimits): Promise<void> {
  const windows = action === 'volume_create'
    ? [
        { interval: '1 minute', maximum: limits.sharedVolumeCreatePerMinute, code: 'shared_volume_create_rate_minute' },
        { interval: '1 hour', maximum: limits.sharedVolumeCreatePerHour, code: 'shared_volume_create_rate_hour' },
      ]
    : [
        { interval: '10 minutes', maximum: limits.sharedVolumeSnapshotPerTenMinutes, code: 'shared_volume_snapshot_rate_ten_minutes' },
        { interval: '1 day', maximum: limits.sharedVolumeSnapshotPerDay, code: 'shared_volume_snapshot_rate_day' },
      ];
  for (const window of windows) {
    if (window.maximum <= 0) throw new SharedVolumeLimitError(window.code, `${action.replace('_', ' ')} is disabled for this organization`, 429);
    const rows = await tx.execute(sql`
      SELECT count(*)::int AS count FROM shared_volume_rate_events
       WHERE org_id = ${orgId} AND action = ${action}
         AND created_at >= NOW() - ${window.interval}::interval
    `) as Array<{ count: number }>;
    if (Number(rows[0]?.count ?? 0) >= window.maximum) {
      throw new SharedVolumeLimitError(window.code, `${action.replace('_', ' ')} rate limit exceeded`, 429);
    }
  }
  await tx.insert(sharedVolumeRateEvents).values({ id: `svrate_${ulid()}`, orgId, action });
}

/** Atomically admits and creates a Shared Volume row. */
export async function createSharedVolumeWithLimits(input: {
  id: string; orgId: string; name: string; sizeGiB: number; storageConfigFingerprint: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrg(tx, input.orgId);
    await cleanExpired(tx, input.orgId);
    const limits = sharedVolumeLimits(input.orgId);
    assertWriteEnabled(limits, 'Shared Volume creation');
    if (!limits.allowCreate || limits.sharedVolumeMaxCount <= 0) throw new SharedVolumeLimitError('shared_volume_creation_disabled', 'Shared Volume creation is disabled for this organization');
    if (input.sizeGiB > limits.sharedVolumeMaxSizeGiB) throw new SharedVolumeLimitError('shared_volume_max_size', `volume size exceeds the ${limits.sharedVolumeMaxSizeGiB} GiB organization limit`, 413);
    const count = await tx.execute(sql`
      SELECT count(*)::int AS count FROM volumes
       WHERE org_id = ${input.orgId} AND driver = 'object_fuse'
         AND deletion_completed_at IS NULL
    `) as Array<{ count: number }>;
    if (Number(count[0]?.count ?? 0) >= limits.sharedVolumeMaxCount) throw new SharedVolumeLimitError('shared_volume_max_count', `organization has reached its ${limits.sharedVolumeMaxCount} Shared Volume limit`);
    await enforceRate(tx, input.orgId, 'volume_create', limits);
    await tx.insert(volumes).values({
      id: input.id, orgId: input.orgId, name: input.name, type: 'shared',
      sizeGb: input.sizeGiB, state: 'available', backingType: 'shared_s3', mountPath: null,
      driver: 'object_fuse', storageConfigFingerprint: input.storageConfigFingerprint,
    });
  });
}

export async function resizeSharedVolumeWithLimits(input: { orgId: string; volumeId: string; sizeGiB: number }): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrg(tx, input.orgId);
    const limits = sharedVolumeLimits(input.orgId);
    assertWriteEnabled(limits, 'Shared Volume resize');
    if (input.sizeGiB > limits.sharedVolumeMaxSizeGiB) throw new SharedVolumeLimitError('shared_volume_max_size', `volume size exceeds the ${limits.sharedVolumeMaxSizeGiB} GiB organization limit`, 413);
    const rows = await tx.execute(sql`
      SELECT usage_bytes, deleted_at FROM volumes
       WHERE id = ${input.volumeId} AND org_id = ${input.orgId} AND driver = 'object_fuse'
       FOR UPDATE
    `) as Array<{ usage_bytes: string | number; deleted_at: Date | null }>;
    const row = rows[0];
    if (!row || row.deleted_at) throw new SharedVolumeLimitError('shared_volume_not_found', 'Shared Volume not found');
    const pendingRows = await tx.execute(sql`
      SELECT COALESCE(SUM(volume_bytes), 0)::bigint AS total
        FROM shared_volume_quota_reservations
       WHERE volume_id = ${input.volumeId}
         AND ((durable AND state IN ('active', 'ambiguous'))
           OR (NOT durable AND state = 'active' AND expires_at > NOW()))
    `) as Array<{ total: string | number }>;
    if (Number(row.usage_bytes) + Number(pendingRows[0]?.total ?? 0) > input.sizeGiB * GIB) {
      throw new SharedVolumeLimitError('shared_volume_resize_below_usage', 'volume cannot be resized below current usage plus admitted in-flight growth');
    }
    await tx.update(volumes).set({ sizeGb: input.sizeGiB }).where(eq(volumes.id, input.volumeId));
  });
}

/** Reserve physical bytes before any backend mutation. Reservations count
 * staged data and close aggregate quota races across CP replicas.
 *
 * `driver` selects WHICH volume the reservation is taken against and WHICH
 * aggregate pool it is charged to. It defaults to `object_fuse`, so every
 * pre-existing call site is unchanged. */
export async function reserveSharedVolumeBytes(input: {
  orgId: string; volumeId?: string; kind: ReservationKind; bytes: number;
  volumeBytes?: number; objectCount?: number; ttlSeconds?: number;
  driver?: SharedVolumeQuotaDriver;
}): Promise<string> {
  const driver = input.driver ?? 'object_fuse';
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 0) throw new SharedVolumeLimitError('shared_volume_invalid_reservation', 'invalid Shared Volume byte reservation', 413);
  if (!Number.isSafeInteger(input.volumeBytes ?? 0) || (input.volumeBytes ?? 0) < 0) throw new SharedVolumeLimitError('shared_volume_invalid_reservation', 'invalid Shared Volume final-byte reservation', 413);
  return db.transaction(async (tx) => {
    await lockOrg(tx, input.orgId);
    await cleanExpired(tx, input.orgId);
    const limits = sharedVolumeLimits(input.orgId);
    assertWriteEnabled(limits, `Shared Volume ${input.kind}`);
    if (limits.sharedVolumeMaxCount <= 0 || limits.sharedVolumeMaxTotalGiB <= 0 || limits.sharedVolumeMaxSizeGiB <= 0) {
      throw new SharedVolumeLimitError('shared_volume_writes_disabled', 'Shared Volume writes are disabled for this organization');
    }
    const used = await accountedBytes(tx, input.orgId, driver);
    const maximum = limits.sharedVolumeMaxTotalGiB * GIB;
    if (used + input.bytes > maximum) {
      throw new SharedVolumeLimitError('shared_volume_aggregate_quota', `organization aggregate Shared Volume storage would exceed ${limits.sharedVolumeMaxTotalGiB} GiB`, 413);
    }
    if (input.volumeId) {
      // PER-VOLUME, not pooled: this reads the volume's OWN usage_bytes and
      // size_gb and compares them to its own declared size. Admitting `lix`
      // here therefore changes nothing about how an object_fuse volume is
      // admitted — each row is still measured only against itself. Pinning it
      // to object_fuse made every Lix write 409 `shared_volume_not_found`
      // against a volume that exists and is available.
      const volumeRows = await tx.execute(sql`
        SELECT usage_bytes, size_gb, deleted_at FROM volumes
         WHERE id = ${input.volumeId} AND org_id = ${input.orgId} AND driver = ${driver}
         FOR UPDATE
      `) as Array<{ usage_bytes: string | number; size_gb: number; deleted_at: Date | null }>;
      const volume = volumeRows[0];
      if (!volume || volume.deleted_at) throw new SharedVolumeLimitError('shared_volume_not_found', 'Shared Volume not found');
      const pendingRows = await tx.execute(sql`
        SELECT COALESCE(SUM(volume_bytes), 0)::bigint AS total
          FROM shared_volume_quota_reservations
         WHERE volume_id = ${input.volumeId}
           AND ((durable AND state IN ('active', 'ambiguous'))
             OR (NOT durable AND state = 'active' AND expires_at > NOW()))
      `) as Array<{ total: string | number }>;
      const pending = Number(pendingRows[0]?.total ?? 0);
      const volumeMaximum = Math.min(volume.size_gb, limits.sharedVolumeMaxSizeGiB) * GIB;
      if (Number(volume.usage_bytes) + pending + (input.volumeBytes ?? 0) > volumeMaximum) {
        throw new SharedVolumeLimitError('shared_volume_volume_quota', `volume would exceed its ${Math.min(volume.size_gb, limits.sharedVolumeMaxSizeGiB)} GiB limit`, 413);
      }
    }
    const id = `svres_${ulid()}`;
    const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 3600) * 1000);
    await tx.insert(sharedVolumeQuotaReservations).values({
      id, orgId: input.orgId, volumeId: input.volumeId, kind: input.kind,
      bytes: input.bytes, volumeBytes: input.volumeBytes ?? 0, objectCount: input.objectCount ?? 0, expiresAt,
    });
    return id;
  });
}

export async function releaseSharedVolumeReservation(id: string): Promise<void> {
  await db.delete(sharedVolumeQuotaReservations).where(eq(sharedVolumeQuotaReservations.id, id));
}

/** Keep an in-flight reservation alive while a slow provider operation is
 * still making progress. Without this heartbeat, a client can intentionally
 * stretch an upload past the admission TTL and race a second writer into the
 * same aggregate capacity. */
export async function refreshSharedVolumeReservation(id: string, ttlSeconds = 3600): Promise<boolean> {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 24 * 3600) {
    throw new SharedVolumeLimitError('shared_volume_invalid_reservation_ttl', 'invalid Shared Volume reservation TTL');
  }
  const updated = await db.update(sharedVolumeQuotaReservations).set({
    expiresAt: new Date(Date.now() + ttlSeconds * 1000),
  }).where(eq(sharedVolumeQuotaReservations.id, id)).returning({ id: sharedVolumeQuotaReservations.id });
  return updated.length === 1;
}

/** Atomically admits a Shared snapshot row and its physical-byte reservation. */
export async function admitSharedSnapshot(input: {
  snapshotId: string; volumeId: string; orgId: string; bytes: number; objectCount: number;
}): Promise<string> {
  return db.transaction(async (tx) => {
    await lockOrg(tx, input.orgId);
    await cleanExpired(tx, input.orgId);
    const limits = sharedVolumeLimits(input.orgId);
    assertWriteEnabled(limits, 'Shared Volume snapshot creation');
    if (!limits.allowSnapshots || limits.sharedVolumeMaxSnapshotsPerVolume <= 0) throw new SharedVolumeLimitError('shared_volume_snapshots_disabled', 'Shared Volume snapshots are disabled for this organization');
    const snapshots = await tx.execute(sql`
      SELECT count(*)::int AS count FROM volume_snapshots
       WHERE volume_id = ${input.volumeId} AND driver = 'object_fuse' AND deleted_at IS NULL
    `) as Array<{ count: number }>;
    if (Number(snapshots[0]?.count ?? 0) >= limits.sharedVolumeMaxSnapshotsPerVolume) throw new SharedVolumeLimitError('shared_volume_snapshot_count', `volume has reached its ${limits.sharedVolumeMaxSnapshotsPerVolume} snapshot limit`);
    const used = await accountedBytes(tx, input.orgId);
    if (used + input.bytes > limits.sharedVolumeMaxTotalGiB * GIB) throw new SharedVolumeLimitError('shared_volume_aggregate_quota', `snapshot would exceed the ${limits.sharedVolumeMaxTotalGiB} GiB aggregate limit`, 413);
    await enforceRate(tx, input.orgId, 'snapshot_create', limits);
    const reservationId = `svres_${ulid()}`;
    await tx.insert(sharedVolumeQuotaReservations).values({
      id: reservationId, orgId: input.orgId, volumeId: input.volumeId,
      kind: 'snapshot', bytes: input.bytes, objectCount: input.objectCount,
      expiresAt: new Date(Date.now() + 6 * 3600 * 1000),
    });
    await tx.insert(volumeSnapshots).values({
      id: input.snapshotId, volumeId: input.volumeId, orgId: input.orgId,
      type: 'shared', driver: 'object_fuse', state: 'creating',
    });
    return reservationId;
  });
}

/** Conservative reservation for the manifest before its exact serialized
 * length exists. Paths are capped at 1024 Unicode characters (up to 4 bytes
 * each), ETags at 256 bytes, plus JSON escaping and fixed fields. */
export function sharedSnapshotManifestReservationBytes(objectCount: number): number {
  if (!Number.isSafeInteger(objectCount) || objectCount < 0) {
    throw new SharedVolumeLimitError('shared_volume_invalid_snapshot_object_count', 'invalid snapshot object count', 413);
  }
  return 4096 + objectCount * 8192;
}

export async function assertSharedAttachLimits(input: {
  orgId: string; volumeId: string; sandboxId: string; mode: 'ro' | 'rw';
}): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrg(tx, input.orgId);
    const limits = sharedVolumeLimits(input.orgId);
    if (input.mode === 'rw') {
      if (!limits.allowRwMount || limits.sharedVolumeMaxRwAttachments <= 0) {
        throw new SharedVolumeLimitError('shared_volume_rw_mount_disabled', 'read-write Shared Volume mounts are disabled for this organization', 503);
      }
      const writers = await tx.execute(sql`
        SELECT count(*)::int AS count FROM volume_attachments
         WHERE volume_id = ${input.volumeId} AND mode = 'rw'
           AND detached_at IS NULL AND state IN ('pending', 'attached', 'detaching')
      `) as Array<{ count: number }>;
      // MVP invariant: configurable values can disable RW but can never admit
      // more than one live/pending writer for a Shared Volume.
      if (Number(writers[0]?.count ?? 0) >= 1) throw new SharedVolumeLimitError('shared_volume_rw_attachment_limit', 'volume already has an active or pending read-write attachment');
    }
    const mounted = await tx.execute(sql`
      SELECT count(*)::int AS count FROM volume_attachments
       WHERE sandbox_id = ${input.sandboxId}
         AND detached_at IS NULL AND state IN ('pending', 'attached', 'detaching')
    `) as Array<{ count: number }>;
    if (Number(mounted[0]?.count ?? 0) >= limits.sharedVolumeMaxMountedPerSandbox) throw new SharedVolumeLimitError('shared_volume_mounted_limit', `sandbox has reached its ${limits.sharedVolumeMaxMountedPerSandbox} mounted-volume limit`);
  });
}

/** Same admission, but on the caller's transaction so the advisory lock is
 * held through attachment insertion and command enqueue. */
export async function assertSharedAttachLimitsInTransaction(tx: Tx, input: {
  orgId: string; volumeId: string; sandboxId: string; mode: 'ro' | 'rw';
}): Promise<void> {
  await lockOrg(tx, input.orgId);
  const limits = sharedVolumeLimits(input.orgId);
  if (input.mode === 'rw') {
    if (!limits.allowRwMount || limits.sharedVolumeMaxRwAttachments <= 0) {
      throw new SharedVolumeLimitError('shared_volume_rw_mount_disabled', 'read-write Shared Volume mounts are disabled for this organization', 503);
    }
    const writers = await tx.execute(sql`
      SELECT count(*)::int AS count FROM volume_attachments
       WHERE volume_id = ${input.volumeId} AND mode = 'rw'
         AND detached_at IS NULL AND state IN ('pending', 'attached', 'detaching')
    `) as Array<{ count: number }>;
    if (Number(writers[0]?.count ?? 0) >= 1) throw new SharedVolumeLimitError('shared_volume_rw_attachment_limit', 'volume already has an active or pending read-write attachment');
  }
  const mounted = await tx.execute(sql`
    SELECT count(*)::int AS count FROM volume_attachments
     WHERE sandbox_id = ${input.sandboxId}
       AND detached_at IS NULL AND state IN ('pending', 'attached', 'detaching')
  `) as Array<{ count: number }>;
  if (Number(mounted[0]?.count ?? 0) >= limits.sharedVolumeMaxMountedPerSandbox) throw new SharedVolumeLimitError('shared_volume_mounted_limit', `sandbox has reached its ${limits.sharedVolumeMaxMountedPerSandbox} mounted-volume limit`);
}

export async function assertMountedVolumeCountInTransaction(tx: Tx, orgId: string, sandboxId: string): Promise<void> {
  await lockOrg(tx, orgId);
  const maximum = sharedVolumeLimits(orgId).sharedVolumeMaxMountedPerSandbox;
  const mounted = await tx.execute(sql`
    SELECT count(*)::int AS count FROM volume_attachments
     WHERE sandbox_id = ${sandboxId}
       AND detached_at IS NULL AND state IN ('pending', 'attached', 'detaching')
  `) as Array<{ count: number }>;
  if (Number(mounted[0]?.count ?? 0) >= maximum) throw new SharedVolumeLimitError('shared_volume_mounted_limit', `sandbox has reached its ${maximum} mounted-volume limit`);
}

export function sharedVolumeLimitResponse(error: unknown): { status: number; body: { error: string; code: string } } | null {
  if (!(error instanceof SharedVolumeLimitError)) return null;
  return { status: error.status, body: { error: error.message, code: error.code } };
}
