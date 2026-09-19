// Local Volume abuse limits.
//
// A Local Volume is a sparse ext4 file pinned to one host's data disk. Two
// different resources are being rationed here and they fail in different ways:
//
//   * ORGANIZATION policy (count, aggregate declared GiB, rates, snapshots)
//     is a billing/fairness boundary. It is serialized on a per-org advisory
//     lock, exactly like sharedVolumeQuota.
//
//   * HOST capacity is a safety boundary. Sparse allocation means a volume can
//     be admitted today and fill the disk next week, so admission reserves the
//     DECLARED size — not the written size — and refuses to take a host below
//     an operator-configured free-space floor. It is serialized on a per-host
//     advisory lock so two control-plane replicas cannot both spend the last
//     slot on the same box.
//
// Reservation lifecycle is deliberately asymmetric:
//   create  -> reserve BEFORE the pending row, release on host failure
//   delete  -> release only after the host CONFIRMS the backing file is gone
// Releasing at request time would let a delete storm hand out capacity the
// hosts have not actually freed yet.

import { ulid } from 'ulid';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import {
  hosts,
  localVolumeQuotaReservations,
  localVolumeRateEvents,
  volumeAttachments,
  volumeSnapshots,
  volumes,
} from './db/schema';
import { localVolumeLimits, localVolumesEnabled, type LocalVolumeLimits } from './config';
import { assertVolumeCapacityWithinMax } from './volumeCapacity';
import { juicefsRecoveryMaintenanceHostGate } from './juicefsRecoveryMaintenance';

/** Host telemetry older than this is not evidence of anything. Fail closed. */
export const HOST_DISK_TELEMETRY_MAX_AGE_S = 120;
/** A create reservation outlives the host command that consumes it, not more. */
export const LOCAL_VOLUME_RESERVATION_TTL_S = 900;

export class LocalVolumeLimitError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 403 | 409 | 413 | 429 | 503 = 409,
  ) {
    super(message);
    this.name = 'LocalVolumeLimitError';
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RateAction = 'volume_create' | 'snapshot_create';

async function lockOrg(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'local-volume-quota:' + orgId}, 0))`);
}

async function lockHost(tx: Tx, hostId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'local-volume-host:' + hostId}, 0))`);
}

async function cleanExpired(tx: Tx, orgId: string): Promise<void> {
  await tx.delete(localVolumeQuotaReservations).where(and(
    eq(localVolumeQuotaReservations.orgId, orgId),
    sql`${localVolumeQuotaReservations.expiresAt} <= NOW()`,
  ));
  await tx.delete(localVolumeRateEvents).where(and(
    eq(localVolumeRateEvents.orgId, orgId),
    sql`${localVolumeRateEvents.createdAt} < NOW() - INTERVAL '25 hours'`,
  ));
}

/**
 * Declared GiB an organization is currently holding.
 *
 * Counts every volume row that still reserves host capacity — including
 * `pending` (host command in flight) and `deleted` rows whose backing file the
 * host has not confirmed removed. A volume only stops counting once
 * deletion_completed_at is set, which is the same point its reservation is
 * released.
 */
async function orgUsage(tx: Tx, orgId: string): Promise<{ count: number; declaredGb: number }> {
  const rows = await tx.execute(sql`
    SELECT
      COALESCE((SELECT count(*)::int FROM volumes
                 WHERE org_id = ${orgId} AND type = 'local'
                   AND deletion_completed_at IS NULL), 0) AS live_count,
      COALESCE((SELECT SUM(size_gb)::int FROM volumes
                 WHERE org_id = ${orgId} AND type = 'local'
                   AND deletion_completed_at IS NULL), 0) AS live_gb,
      COALESCE((SELECT SUM(size_gb)::int FROM volume_snapshots s
                 WHERE s.org_id = ${orgId} AND s.type = 'local'
                   AND s.deleted_at IS NULL), 0) AS snapshot_gb,
      COALESCE((SELECT SUM(size_gb)::int FROM local_volume_quota_reservations
                 WHERE org_id = ${orgId} AND expires_at > NOW()
                   AND volume_id IS NULL), 0) AS pending_gb,
      COALESCE((SELECT count(*)::int FROM local_volume_quota_reservations
                 WHERE org_id = ${orgId} AND expires_at > NOW()
                   AND volume_id IS NULL AND kind = 'create'), 0) AS pending_count
  `) as Array<{ live_count: number; live_gb: number; snapshot_gb: number; pending_gb: number; pending_count: number }>;
  const r = rows[0];
  return {
    count: Number(r?.live_count ?? 0) + Number(r?.pending_count ?? 0),
    declaredGb: Number(r?.live_gb ?? 0) + Number(r?.snapshot_gb ?? 0) + Number(r?.pending_gb ?? 0),
  };
}

async function enforceRate(
  tx: Tx,
  input: { orgId: string; userId?: string | null; action: RateAction },
  limits: LocalVolumeLimits,
): Promise<void> {
  const windows = input.action === 'volume_create'
    ? [
        { interval: '1 minute', maximum: limits.localVolumeCreatePerMinute, code: 'local_volume_create_rate_minute' },
        { interval: '1 hour', maximum: limits.localVolumeCreatePerHour, code: 'local_volume_create_rate_hour' },
      ]
    : [
        { interval: '10 minutes', maximum: limits.localVolumeSnapshotPerTenMinutes, code: 'local_volume_snapshot_rate_ten_minutes' },
        { interval: '1 day', maximum: limits.localVolumeSnapshotPerDay, code: 'local_volume_snapshot_rate_day' },
      ];
  for (const window of windows) {
    if (window.maximum <= 0) {
      // Say what is true. This is a RATE limit whose window budget is zero —
      // the `free` tier ships 0/minute — and it answered "is disabled for this
      // organization", which names a different thing entirely: the feature
      // gate (localVolumeAllowCreate / the product grant). A caller reading
      // "disabled" stops retrying and asks for the feature to be turned on,
      // when the feature is on and the budget is what needs raising.
      throw new LocalVolumeLimitError(
        window.code,
        `${input.action.replace('_', ' ')} rate limit for this organization is 0 per ${window.interval} — ask the operator to raise it`,
        429,
      );
    }
    const orgRows = await tx.execute(sql`
      SELECT count(*)::int AS count FROM local_volume_rate_events
       WHERE org_id = ${input.orgId} AND action = ${input.action}
         AND created_at >= NOW() - ${window.interval}::interval
    `) as Array<{ count: number }>;
    if (Number(orgRows[0]?.count ?? 0) >= window.maximum) {
      throw new LocalVolumeLimitError(window.code, `${input.action.replace('_', ' ')} rate limit exceeded`, 429);
    }
    // A single authenticated actor inside a large org gets the same window, so
    // one runaway script cannot consume the whole organization's budget.
    if (input.userId) {
      const userRows = await tx.execute(sql`
        SELECT count(*)::int AS count FROM local_volume_rate_events
         WHERE user_id = ${input.userId} AND action = ${input.action}
           AND created_at >= NOW() - ${window.interval}::interval
      `) as Array<{ count: number }>;
      if (Number(userRows[0]?.count ?? 0) >= window.maximum) {
        throw new LocalVolumeLimitError(window.code, `${input.action.replace('_', ' ')} rate limit exceeded for this user`, 429);
      }
    }
  }
  await tx.insert(localVolumeRateEvents).values({
    id: `lvrate_${ulid()}`, orgId: input.orgId, userId: input.userId ?? null, action: input.action,
  });
}

export type HostCapacityCandidate = {
  hostId: string;
  freeGb: number;
  totalGb: number;
  /** Declared GiB of every Local Volume, snapshot and reservation on this host. */
  committedGb: number;
  /** Of that, the GiB the filesystem has materialized, clamped to committedGb. */
  allocatedGb: number;
  /** What the agent reported before clamping — orphan debris shows up as the gap. */
  reportedAllocatedGb: number;
  /** The unwritten remainder — the only part still to be reserved. */
  unbackedGb: number;
  headroomGb: number;
};

/**
 * Physical admission for one host, under that host's advisory lock.
 *
 * The formula, all in GiB:
 *
 *   unbacked      = max(0, declaredOnHost - alreadyAllocatedOnHost)
 *   projectedFree = observedFree - unbacked - requested
 *   required      = max(minFreeGiB, totalGb * minFreePct / 100)
 *   admitted      ⟺ projectedFree >= required
 *
 * `observedFree` is what the agent's last heartbeat measured, and it ALREADY
 * reflects every byte a sparse volume has actually written. So subtracting the
 * full declared size on top of it would charge the written part twice, and a
 * host whose volumes filled up would keep shrinking its own usable capacity
 * until it refused everything. Only the declared-but-unwritten remainder is a
 * real future claim, so only that is reserved.
 *
 * `alreadyAllocatedOnHost` is st_blocks over the backing files, reported by the
 * agent. When a host is too old to report it we treat it as zero, which falls
 * back to the fully-pessimistic behaviour rather than over-admitting.
 *
 * Shared Volumes are intentionally NOT counted: their bytes live in the object
 * store, and their bounded per-attachment cache is a separate, capped budget.
 */
export async function assertHostCapacityInTransaction(
  tx: Tx,
  input: { hostId: string; requestedGb: number; limits: LocalVolumeLimits },
): Promise<HostCapacityCandidate> {
  await lockHost(tx, input.hostId);
  const rows = await tx.execute(sql`
    SELECT id, state,
           data_disk_free_gb, data_disk_total_gb, local_volume_allocated_gb,
           EXTRACT(EPOCH FROM (NOW() - data_disk_reported_at))::int AS telemetry_age_s,
           EXTRACT(EPOCH FROM (NOW() - last_heartbeat))::int AS heartbeat_age_s
     FROM ${hosts}
     WHERE id = ${input.hostId}
       AND ${juicefsRecoveryMaintenanceHostGate(hosts.id)}
     FOR UPDATE
  `) as Array<{
    id: string; state: string;
    data_disk_free_gb: number | null; data_disk_total_gb: number | null;
    local_volume_allocated_gb: number | null;
    telemetry_age_s: number | null; heartbeat_age_s: number | null;
  }>;
  const host = rows[0];
  if (!host || host.state !== 'ready') {
    throw new LocalVolumeLimitError('local_volume_host_capacity', 'no eligible host has capacity for this Local Volume', 503);
  }
  if (host.heartbeat_age_s === null || host.heartbeat_age_s > 30) {
    throw new LocalVolumeLimitError('local_volume_host_capacity', 'no eligible host has capacity for this Local Volume', 503);
  }
  // Fail CLOSED on missing or stale disk telemetry. An agent too old to report
  // it, or a host that stopped reporting, is not a host we can size against.
  if (host.data_disk_free_gb === null || host.data_disk_total_gb === null
    || host.telemetry_age_s === null || host.telemetry_age_s > HOST_DISK_TELEMETRY_MAX_AGE_S
    || host.data_disk_total_gb <= 0) {
    throw new LocalVolumeLimitError('local_volume_host_capacity', 'no eligible host has capacity for this Local Volume', 503);
  }

  const committed = await tx.execute(sql`
    SELECT
      COALESCE((SELECT SUM(size_gb)::int FROM volumes
                 WHERE host_id = ${input.hostId} AND type = 'local'
                   AND deletion_completed_at IS NULL), 0) AS volume_gb,
      COALESCE((SELECT SUM(size_gb)::int FROM volume_snapshots
                 WHERE host_id = ${input.hostId} AND type = 'local'
                   AND deleted_at IS NULL), 0) AS snapshot_gb,
      -- Only UNBOUND reservations. Once a reservation is bound to the row it
      -- produced, that row is what carries the capacity; counting both would
      -- charge every create twice for the life of the reservation.
      COALESCE((SELECT SUM(size_gb)::int FROM local_volume_quota_reservations
                 WHERE host_id = ${input.hostId} AND expires_at > NOW()
                   AND volume_id IS NULL), 0) AS reserved_gb
  `) as Array<{ volume_gb: number; snapshot_gb: number; reserved_gb: number }>;
  const c = committed[0];
  const committedGb = Number(c?.volume_gb ?? 0) + Number(c?.snapshot_gb ?? 0) + Number(c?.reserved_gb ?? 0);

  const totalGb = Number(host.data_disk_total_gb);
  const freeGb = Number(host.data_disk_free_gb);
  // Written bytes are already missing from freeGb; reserve only what has been
  // promised and not yet written. Clamped at zero so an over-reporting agent
  // can never manufacture capacity.
  // Clamp to what this host has actually been PROMISED. The agent reports the
  // whole volumes directory, which also contains orphans — a backing file whose
  // row was hard-deleted, or debris from a failed create. Left unclamped, that
  // debris inflates `allocated`, drives `unbacked` to zero, and cancels the
  // reservation for volumes that genuinely have not been written yet — exactly
  // the over-admission that ends in host ENOSPC. Orphans are the disk reaper's
  // job; they must never buy admission here.
  const reportedAllocatedGb = Math.max(0, Number(host.local_volume_allocated_gb ?? 0));
  const allocatedGb = Math.min(reportedAllocatedGb, committedGb);
  const unbackedGb = Math.max(0, committedGb - allocatedGb);
  const headroomGb = Math.max(input.limits.hostMinFreeGiB, Math.ceil(totalGb * input.limits.hostMinFreePct / 100));
  const projectedFree = freeGb - unbackedGb - input.requestedGb;
  if (projectedFree < headroomGb) {
    throw new LocalVolumeLimitError('local_volume_host_capacity', 'no eligible host has capacity for this Local Volume', 503);
  }
  return { hostId: input.hostId, freeGb, totalGb, committedGb, allocatedGb, reportedAllocatedGb, unbackedGb, headroomGb };
}

/**
 * Pick a host that can actually take this volume.
 *
 * The pre-existing behaviour was `LIMIT 1` over ready hosts with no ordering
 * and no capacity test, which piles every unpinned volume onto whichever row
 * Postgres returned first. Order by observed free space so allocation spreads,
 * then let assertHostCapacityInTransaction make the binding decision under the
 * host lock — the ordering here is a hint, never the authorization.
 */
export async function selectLocalVolumeHostInTransaction(
  tx: Tx,
  input: { requestedGb: number; limits: LocalVolumeLimits; preferHostId?: string },
): Promise<HostCapacityCandidate> {
  if (input.preferHostId) {
    return assertHostCapacityInTransaction(tx, { hostId: input.preferHostId, requestedGb: input.requestedGb, limits: input.limits });
  }
  const candidates = await tx.execute(sql`
    SELECT id
     FROM ${hosts}
     WHERE state = 'ready'
       AND ${juicefsRecoveryMaintenanceHostGate(hosts.id)}
       AND EXTRACT(EPOCH FROM (NOW() - last_heartbeat)) < 30
       AND data_disk_free_gb IS NOT NULL
       AND data_disk_total_gb > 0
       AND EXTRACT(EPOCH FROM (NOW() - data_disk_reported_at)) <= ${HOST_DISK_TELEMETRY_MAX_AGE_S}
     ORDER BY data_disk_free_gb DESC, id ASC
     LIMIT 16
  `) as Array<{ id: string }>;
  for (const candidate of candidates) {
    try {
      return await assertHostCapacityInTransaction(tx, { hostId: candidate.id, requestedGb: input.requestedGb, limits: input.limits });
    } catch (error) {
      if (error instanceof LocalVolumeLimitError) continue;
      throw error;
    }
  }
  throw new LocalVolumeLimitError('local_volume_host_capacity', 'no eligible host has capacity for this Local Volume', 503);
}

export type LocalVolumeAdmission = {
  reservationId: string;
  hostId: string;
  limits: LocalVolumeLimits;
  capacity: HostCapacityCandidate;
};

/**
 * The single admission gate for Local Volume creation.
 *
 * `insertPending` runs INSIDE the same transaction as the reservation, so a
 * concurrent replica cannot observe capacity that this request has already
 * claimed. If it throws, nothing is reserved.
 */
export async function admitLocalVolumeCreate(input: {
  orgId: string;
  userId?: string | null;
  isAdmin: boolean;
  sizeGb: number;
  preferHostId?: string;
  insertPending: (tx: Tx, hostId: string) => Promise<void>;
}): Promise<LocalVolumeAdmission> {
  if (!Number.isSafeInteger(input.sizeGb) || input.sizeGb < 1) {
    throw new LocalVolumeLimitError('local_volume_max_size', 'Local Volume size must be a positive whole number of GiB', 413);
  }
  if (!localVolumesEnabled(input.orgId, input.isAdmin)) {
    throw new LocalVolumeLimitError('local_volume_creation_disabled', 'Local Volumes are not enabled for this organization', 403);
  }
  return db.transaction(async (tx) => {
    await lockOrg(tx, input.orgId);
    // The engine-independent capacity ceiling, re-checked under the org lock
    // this transaction already holds. The route checks it first so the caller
    // gets the structured refusal; this call is the fence that a non-HTTP
    // caller, or a policy change landing mid-request, still has to pass.
    assertVolumeCapacityWithinMax(input.orgId, input.sizeGb);
    await cleanExpired(tx, input.orgId);
    const limits = localVolumeLimits(input.orgId);
    if (!limits.allowCreate || limits.localVolumeMaxCount <= 0 || limits.localVolumeMaxTotalGiB <= 0 || limits.localVolumeMaxSizeGiB <= 0) {
      throw new LocalVolumeLimitError('local_volume_creation_disabled', 'Local Volume creation is disabled for this organization', 403);
    }
    if (input.sizeGb > limits.localVolumeMaxSizeGiB) {
      throw new LocalVolumeLimitError('local_volume_max_size', `volume size exceeds the ${limits.localVolumeMaxSizeGiB} GiB organization limit`, 413);
    }
    const usage = await orgUsage(tx, input.orgId);
    if (usage.count >= limits.localVolumeMaxCount) {
      throw new LocalVolumeLimitError('local_volume_max_count', `organization has reached its ${limits.localVolumeMaxCount} Local Volume limit`);
    }
    if (usage.declaredGb + input.sizeGb > limits.localVolumeMaxTotalGiB) {
      throw new LocalVolumeLimitError('local_volume_max_total', `organization aggregate Local Volume capacity would exceed ${limits.localVolumeMaxTotalGiB} GiB`, 413);
    }
    await enforceRate(tx, { orgId: input.orgId, userId: input.userId, action: 'volume_create' }, limits);

    const capacity = await selectLocalVolumeHostInTransaction(tx, {
      requestedGb: input.sizeGb, limits, preferHostId: input.preferHostId,
    });
    const reservationId = `lvres_${ulid()}`;
    await tx.insert(localVolumeQuotaReservations).values({
      id: reservationId, orgId: input.orgId, volumeId: null, hostId: capacity.hostId,
      kind: 'create', sizeGb: input.sizeGb,
      expiresAt: new Date(Date.now() + LOCAL_VOLUME_RESERVATION_TTL_S * 1000),
    });
    await input.insertPending(tx, capacity.hostId);
    return { reservationId, hostId: capacity.hostId, limits, capacity };
  });
}

/** Bind a create reservation to the row it produced, so a crash between the
 *  transaction and the host command still accounts for the volume. */
export async function bindLocalVolumeReservation(reservationId: string, volumeId: string): Promise<void> {
  await db.update(localVolumeQuotaReservations)
    .set({ volumeId })
    .where(eq(localVolumeQuotaReservations.id, reservationId));
}

/** Host allocation failed: the declared capacity was never taken. */
export async function releaseLocalVolumeReservation(reservationId: string): Promise<void> {
  await db.delete(localVolumeQuotaReservations).where(eq(localVolumeQuotaReservations.id, reservationId));
}

/**
 * Snapshot admission, on the CALLER's transaction.
 *
 * A Local snapshot is a second full-size allocation on the volume's own host,
 * so it takes both gates a create takes. Running on the caller's transaction
 * means the snapshot row is inserted under the same locks that admitted it and
 * then carries the capacity itself — there is no window needing a reservation.
 */
export async function assertLocalSnapshotAdmissionInTransaction(
  tx: Tx,
  input: { orgId: string; userId?: string | null; volumeId: string; hostId: string; sizeGb: number },
): Promise<LocalVolumeLimits> {
  await lockOrg(tx, input.orgId);
  await cleanExpired(tx, input.orgId);
  // The grant, not just the tier. allowSnapshots only reflects the global
  // switch and the tier; without this an organization whose Local Volume grant
  // was revoked could still allocate a second full-size copy on the host.
  // Snapshot RESTORE and DELETE deliberately stay open — revoking access must
  // never trap an organization's existing data.
  if (!localVolumesEnabled(input.orgId, false)) {
    throw new LocalVolumeLimitError('local_volume_creation_disabled', 'Local Volumes are not enabled for this organization', 403);
  }
  const limits = localVolumeLimits(input.orgId);
  if (!limits.allowSnapshots || limits.localVolumeMaxSnapshotsPerVolume <= 0) {
    throw new LocalVolumeLimitError('local_volume_snapshots_disabled', 'Local Volume snapshots are disabled for this organization', 403);
  }
  const existing = await tx.execute(sql`
    SELECT count(*)::int AS count FROM volume_snapshots
     WHERE volume_id = ${input.volumeId} AND type = 'local' AND deleted_at IS NULL
  `) as Array<{ count: number }>;
  if (Number(existing[0]?.count ?? 0) >= limits.localVolumeMaxSnapshotsPerVolume) {
    throw new LocalVolumeLimitError('local_volume_snapshot_count', `volume has reached its ${limits.localVolumeMaxSnapshotsPerVolume} snapshot limit`);
  }
  const usage = await orgUsage(tx, input.orgId);
  if (usage.declaredGb + input.sizeGb > limits.localVolumeMaxTotalGiB) {
    throw new LocalVolumeLimitError('local_volume_max_total', `snapshot would exceed the ${limits.localVolumeMaxTotalGiB} GiB aggregate Local Volume limit`, 413);
  }
  await enforceRate(tx, { orgId: input.orgId, userId: input.userId, action: 'snapshot_create' }, limits);
  await assertHostCapacityInTransaction(tx, { hostId: input.hostId, requestedGb: input.sizeGb, limits });
  return limits;
}

/**
 * Mounted-Local-Volume ceiling per sandbox, on the caller's transaction so the
 * count and the attachment insert are one decision.
 */
export async function assertLocalMountedLimitInTransaction(
  tx: Tx,
  input: { orgId: string; sandboxId: string },
): Promise<void> {
  await lockOrg(tx, input.orgId);
  const limits = localVolumeLimits(input.orgId);
  if (limits.localVolumeMaxMountedPerSandbox <= 0) {
    throw new LocalVolumeLimitError('local_volume_mounted_limit', 'mounting Local Volumes is disabled for this organization');
  }
  const rows = await tx.execute(sql`
    SELECT count(*)::int AS count
      FROM ${volumeAttachments} a
      JOIN ${volumes} v ON v.id = a.volume_id
     WHERE a.sandbox_id = ${input.sandboxId}
       AND v.type = 'local'
       AND a.detached_at IS NULL
       AND a.state IN ('pending', 'attached', 'detaching')
  `) as Array<{ count: number }>;
  if (Number(rows[0]?.count ?? 0) >= limits.localVolumeMaxMountedPerSandbox) {
    throw new LocalVolumeLimitError('local_volume_mounted_limit', `sandbox has reached its ${limits.localVolumeMaxMountedPerSandbox} mounted Local Volume limit`);
  }
}

/** Effective limits plus live usage, for the Admin preview and the dashboard. */
export async function localVolumeUsage(orgId: string): Promise<{
  limits: LocalVolumeLimits;
  count: number;
  declaredGb: number;
  remainingGb: number;
  remainingCount: number;
  overLimit: boolean;
}> {
  const limits = localVolumeLimits(orgId);
  const usage = await db.transaction(async (tx) => orgUsage(tx, orgId));
  const remainingGb = Math.max(0, limits.localVolumeMaxTotalGiB - usage.declaredGb);
  const remainingCount = Math.max(0, limits.localVolumeMaxCount - usage.count);
  return {
    limits,
    count: usage.count,
    declaredGb: usage.declaredGb,
    remainingGb,
    remainingCount,
    // Lowering a limit below current usage must block NEW allocations without
    // deleting anything. Surfacing it lets Admin warn instead of silently
    // producing an org that can never create again.
    overLimit: usage.count > limits.localVolumeMaxCount || usage.declaredGb > limits.localVolumeMaxTotalGiB,
  };
}

export function localVolumeLimitResponse(error: unknown): { status: number; body: { error: string; code: string } } | null {
  if (!(error instanceof LocalVolumeLimitError)) return null;
  return { status: error.status, body: { error: error.message, code: error.code } };
}
