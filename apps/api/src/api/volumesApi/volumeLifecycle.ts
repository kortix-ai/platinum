// Admission for every volume mutation.
//
// Each function takes the organization lock every JuiceFS admission takes
// (lockJuicefsVolumeOrgInTransaction), checks the entitlement
// (volumesEntitlement.ts) and the volume's lifecycle fences, and records the
// desired state in one transaction. Create, resize and delete are then run
// through the host file gateway (volumeGateway.ts); mounts and snapshots are
// durable host commands under juicefs_volume_operations, exactly the protocol
// the reconciler already completes, so a mount or snapshot started here is
// indistinguishable from any other once admitted.
//
// Idempotency is by request identity, not by header: a create is keyed by its
// name, a mount by (volume, sandbox, mount path), a snapshot by its name.

import { ulid } from 'ulid';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import {
  hosts, juicefsGitWorkspaces, juicefsVolumeOperations, juicefsVolumeRateEvents, volumeAttachments, volumeSnapshots, volumes,
} from '../../db/schema';
import type { AuthCtx } from '../../auth';
import { orgScope } from '../_helpers';
import { enqueueHostCommand } from '../../hostCommandPolicy';
import { wakeHost } from '../../commandWake';
import { getOrCreateJuicefsOperation, juicefsHostStageOperationId } from '../../juicefsVolumeOperations';
import { activeJuicefsWriteLeases, JUICEFS_GIB, lockJuicefsVolumeOrgInTransaction } from '../../juicefsVolumeQuota';
import { admitJuicefsClientCheckpoint } from '../../juicefsCheckpointProtocol';
import {
  hostSupportsJuicefs, hostSupportsJuicefsSnapshots, juicefsHostSqlGate, juicefsSnapshotHostSqlGate,
} from '../../juicefsHostCapability';
import { sandboxVolumeMountPathCollision } from '../../volumeMountPaths';
import { volumeInodeQuota, volumesEntitlement, type VolumesEntitlement } from '../../volumesEntitlement';
import {
  activeLifecycleOperation, admitCascadeSnapshotDeletes, assertNoFilesystemRecovery, liveWriters, newGatewayOp, volumeNamespace, waitFor,
  type GatewayOp, type Volume,
} from '../../volumeGateway';
import { LegacyVolumeRef, volErr, VolumeError } from './volumeErrors';

export { LegacyVolumeRef };
import { VOLUME_ID, VOLUME_NAME } from './volumeModels';
import { juicefsEnvironmentEnabled } from '../../juicefsEnvironment';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Attachment = typeof volumeAttachments.$inferSelect;
type Snapshot = typeof volumeSnapshots.$inferSelect;

function isUnique(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint_name?: string; constraint?: string } | null;
  if (e?.code !== '23505') return false;
  return !constraint || e.constraint_name === constraint || e.constraint === constraint;
}

// ───────────────────────────────────────────────────────────── lookups

/** Volumes on for this organization, and the storage configured at all. */
export function assertVolumesEnabled(auth: AuthCtx): void {
  if (!volumesEntitlement(auth.orgId).enabled) throw new VolumeError('forbidden', 'volumes are not enabled for this organization');
  if (!juicefsEnvironmentEnabled()) throw volErr.unavailable();
}

/** Resolve a route's volume reference (id or name) to one of the caller's
 *  live volumes, or 404. Another tenant's volume is indistinguishable from a
 *  missing one. */
export async function resolveVolumeRef(auth: AuthCtx, ref: string): Promise<Volume> {
  assertVolumesEnabled(auth);
  if (!VOLUME_ID.test(ref) && !VOLUME_NAME.test(ref)) throw volErr.notFound();
  const volume = await findVolume(auth, ref);
  if (volume) return volume;
  const legacy = await findVolume(auth, ref, true);
  if (legacy) throw new LegacyVolumeRef(legacy);
  throw volErr.notFound();
}

/** One of the caller's live volumes by id or name. Never another tenant's.
 *  `legacy` looks for an older Local or object-storage volume instead. */
export async function findVolume(auth: AuthCtx, ref: string, legacy = false): Promise<Volume | null> {
  const driver = legacy ? sql`${volumes.driver} IS DISTINCT FROM 'juicefs'` : eq(volumes.driver, 'juicefs');
  if (/^vol_/i.test(ref)) {
    const [row] = await db.select().from(volumes).where(and(
      eq(volumes.id, ref), orgScope(auth, volumes), driver, isNull(volumes.deletedAt),
    )).limit(1);
    return row ?? null;
  }
  const [row] = await db.select().from(volumes).where(and(
    eq(volumes.orgId, auth.orgId), sql`lower(${volumes.name}) = lower(${ref})`, driver, isNull(volumes.deletedAt),
  )).limit(1);
  return row ?? null;
}

export async function reloadVolume(id: string): Promise<Volume | null> {
  const [row] = await db.select().from(volumes).where(eq(volumes.id, id)).limit(1);
  return row ?? null;
}

async function lockVolume(tx: Tx, volumeId: string): Promise<Volume> {
  const [row] = await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1).for('update');
  if (!row || row.deletedAt || row.driver !== 'juicefs') throw volErr.notFound();
  return row;
}

/** Fences shared by every mutation of a live volume. */
function assertSettled(row: Volume, what: string): void {
  if (row.state !== 'available' || row.deletionStartedAt) throw volErr.busy(`the volume is not ready; retry the ${what} once it is`);
  if (row.juicefsQuotaRecoveryState) throw volErr.unavailable();
  if (row.snapshottingAt || row.writeLocked) throw volErr.busy(`a snapshot of this volume is in progress; retry the ${what} after it completes`);
  if (row.juicefsResizeOperationId || row.gatewayOp) throw volErr.busy(`a resize of this volume is in progress; retry the ${what} after it completes`);
}

// ────────────────────────────────────────────────────── rate windows

async function consumeRate(tx: Tx, orgId: string, action: 'volume_create' | 'snapshot_create', maximum: number, window: string, label: string): Promise<void> {
  await tx.delete(juicefsVolumeRateEvents).where(and(eq(juicefsVolumeRateEvents.orgId, orgId), sql`${juicefsVolumeRateEvents.createdAt} < NOW() - INTERVAL '25 hours'`));
  const [row] = await tx.execute(sql`
    SELECT count(*)::int AS count FROM juicefs_volume_rate_events
     WHERE org_id = ${orgId} AND action = ${action} AND created_at >= NOW() - ${window}::interval
  `) as Array<{ count: number }>;
  const used = Number(row?.count ?? 0);
  if (used + 1 > maximum) throw volErr.quota(`${label} limit reached; retry later`, maximum, used + 1);
  await tx.insert(juicefsVolumeRateEvents).values({ id: `jfrate_${ulid()}`, orgId, action });
}

/** Count, per-volume size, aggregate size and create rate for one new volume. */
async function admitNewVolume(tx: Tx, orgId: string, ent: VolumesEntitlement, sizeGib: number): Promise<void> {
  if (ent.emergency_write_lock) throw volErr.unavailable('volume creation is temporarily disabled');
  if (sizeGib > ent.max_size_gib) throw volErr.quota(`size_gib exceeds the ${ent.max_size_gib} GiB per-volume limit`, ent.max_size_gib, sizeGib);
  const [totals] = await tx.execute(sql`
    SELECT count(*)::int AS count, COALESCE(SUM(size_gb), 0)::bigint AS gib
      FROM volumes WHERE org_id = ${orgId} AND driver = 'juicefs' AND deleted_at IS NULL
  `) as Array<{ count: number; gib: number | string }>;
  const count = Number(totals?.count ?? 0);
  const gib = Number(totals?.gib ?? 0);
  if (count + 1 > ent.max_count) throw volErr.quota(`the organization has ${count} of its ${ent.max_count} volumes`, ent.max_count, count + 1);
  if (gib + sizeGib > ent.max_total_gib) throw volErr.quota(`the organization's volumes would total ${gib + sizeGib} of ${ent.max_total_gib} GiB`, ent.max_total_gib, gib + sizeGib);
  await consumeRate(tx, orgId, 'volume_create', ent.create_per_hour, '1 hour', 'hourly volume create');
}

// ────────────────────────────────────────────── create / resize / delete

/**
 * Insert a new, empty volume in `creating` with its gateway create recorded.
 * The caller drives the create (driveGatewayOp). Returns the existing volume
 * instead when `ifExists` and the name is taken.
 */
export async function admitCreate(auth: AuthCtx, input: { name: string; sizeGib: number; ifExists: boolean }): Promise<{ volume: Volume; created: boolean }> {
  const ent = volumesEntitlement(auth.orgId);
  const fingerprint = await volumeNamespace();
  const existing = await findVolume(auth, input.name);
  if (existing) {
    if (input.ifExists) return { volume: existing, created: false };
    throw volErr.exists(`a volume named ${input.name} already exists`, { volume_id: existing.id });
  }
  const id = `vol_${ulid()}`;
  const inodes = volumeInodeQuota(input.sizeGib, ent);
  try {
    const volume = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId);
      await assertNoFilesystemRecovery(tx);
      await admitNewVolume(tx, auth.orgId, ent, input.sizeGib);
      const op = newGatewayOp('create', { quota_bytes: input.sizeGib * JUICEFS_GIB, inodes, generation: 1 });
      const [row] = await tx.insert(volumes).values({
        id, orgId: auth.orgId, name: input.name, type: 'shared', driver: 'juicefs', kind: 'volume',
        sizeGb: input.sizeGib, inodeQuota: inodes, state: 'pending', backingType: 'juicefs', mountPath: null,
        storageConfigFingerprint: fingerprint, gatewayOp: op as any,
      }).returning();
      return row!;
    });
    return { volume, created: true };
  } catch (error) {
    if (isUnique(error, 'volumes_org_live_name_ci_uq')) {
      const winner = await findVolume(auth, input.name);
      if (winner && input.ifExists) return { volume: winner, created: false };
      throw volErr.exists(`a volume named ${input.name} already exists`, winner ? { volume_id: winner.id } : {});
    }
    throw error;
  }
}

export async function renameVolume(volume: Volume, name: string): Promise<void> {
  if (volume.deletionStartedAt || ['deleting', 'pending', 'restoring'].includes(volume.state)) throw volErr.busy('the volume is not ready; retry the rename once it is');
  try {
    await db.update(volumes).set({ name }).where(and(eq(volumes.id, volume.id), isNull(volumes.deletedAt)));
  } catch (error) {
    if (isUnique(error, 'volumes_org_live_name_ci_uq')) throw volErr.exists(`a volume named ${name} already exists`);
    throw error;
  }
}

/** A background usage measurement is short; let it finish rather than
 *  refuse the resize or delete that arrived during it. */
async function settleUsageSample(volume: Volume): Promise<void> {
  if (!volume.juicefsUsageOperationId) return;
  await waitFor(() => reloadVolume(volume.id), (v) => !v?.juicefsUsageOperationId, 15_000);
}

/** Record a resize (grow or shrink) and fence the volume until the host applies it. */
export async function admitResize(volume: Volume, sizeGib: number): Promise<boolean> {
  const ent = volumesEntitlement(volume.orgId);
  await volumeNamespace(volume);
  await settleUsageSample(volume);
  return db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
    const row = await lockVolume(tx, volume.id);
    if (row.sizeGb === sizeGib) return false;
    assertSettled(row, 'resize');
    if (row.juicefsUsageOperationId) throw volErr.busy('a usage measurement of this volume is in progress; retry shortly');
    if (!row.inodeQuota) throw volErr.internal();
    await assertNoFilesystemRecovery(tx);
    if (ent.emergency_write_lock) throw volErr.unavailable('volume changes are temporarily disabled');
    if (sizeGib > ent.max_size_gib) throw volErr.quota(`size_gib exceeds the ${ent.max_size_gib} GiB per-volume limit`, ent.max_size_gib, sizeGib);
    if (sizeGib > row.sizeGb) {
      const [totals] = await tx.execute(sql`
        SELECT COALESCE(SUM(size_gb), 0)::bigint AS gib FROM volumes
         WHERE org_id = ${volume.orgId} AND driver = 'juicefs' AND deleted_at IS NULL
      `) as Array<{ gib: number | string }>;
      const after = Number(totals?.gib ?? 0) - row.sizeGb + sizeGib;
      if (after > ent.max_total_gib) throw volErr.quota(`the organization's volumes would total ${after} of ${ent.max_total_gib} GiB`, ent.max_total_gib, after);
    }
    const op = newGatewayOp('resize', {
      quota_bytes: sizeGib * JUICEFS_GIB, inodes: volumeInodeQuota(sizeGib, ent), generation: row.generation,
      current_quota_bytes: row.sizeGb * JUICEFS_GIB, current_inodes: Number(row.inodeQuota),
    });
    // The resize fence every other JuiceFS admission already honours.
    await tx.update(volumes).set({ juicefsResizeOperationId: op.op_id, gatewayOp: op as any }).where(eq(volumes.id, volume.id));
    return true;
  });
}

/**
 * Mark the volume deleting and record its gateway delete. Refused while it is
 * mounted, used by a Git workspace, written by an upload or mid-snapshot. Its
 * snapshots are deleted first (the cascade), then the volume itself.
 */
export async function admitDelete(volume: Volume): Promise<void> {
  if (volume.state === 'deleting' && volume.gatewayOp) return; // already on its way
  await volumeNamespace(volume);
  await settleUsageSample(volume);
  await db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
    const row = await lockVolume(tx, volume.id);
    if (row.state === 'deleting' || row.deletionStartedAt) {
      if (row.gatewayOp) return;
      throw volErr.busy('the volume is already being deleted');
    }
    if (!['available', 'failed'].includes(row.state)) throw volErr.busy('the volume is still being created; retry the delete once it is ready');
    if (row.juicefsQuotaRecoveryState) throw volErr.unavailable();
    if (row.snapshottingAt || row.writeLocked || row.juicefsResizeOperationId || row.gatewayOp || row.juicefsUsageOperationId) {
      throw volErr.busy('another change to this volume is in progress; retry the delete after it completes');
    }
    if (!row.inodeQuota) throw volErr.internal();
    await assertNoFilesystemRecovery(tx);
    if (await activeLifecycleOperation(tx, volume.id)) throw volErr.busy('another change to this volume is in progress; retry the delete after it completes');
    const [mounted] = await tx.select({ id: volumeAttachments.id }).from(volumeAttachments)
      .where(and(eq(volumeAttachments.volumeId, volume.id), isNull(volumeAttachments.detachedAt))).limit(1);
    if (mounted) throw volErr.inUse('the volume is mounted; unmount it from every sandbox first');
    const [workspace] = await tx.select({ id: juicefsGitWorkspaces.id }).from(juicefsGitWorkspaces)
      .where(and(eq(juicefsGitWorkspaces.volumeId, volume.id), isNull(juicefsGitWorkspaces.deletedAt))).limit(1);
    if (workspace) throw volErr.inUse('a Git workspace still uses this volume');
    if ((await activeJuicefsWriteLeases(tx, [volume.id])).size) throw volErr.busy('an upload to this volume is open; close or abort it first');
    const [creating] = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots).where(and(
      eq(volumeSnapshots.volumeId, volume.id), isNull(volumeSnapshots.deletedAt), eq(volumeSnapshots.state, 'creating'),
    )).limit(1);
    if (creating) throw volErr.busy('a snapshot of this volume is still being taken; retry the delete after it completes');
    const op = newGatewayOp('delete', { quota_bytes: row.sizeGb * JUICEFS_GIB, inodes: Number(row.inodeQuota), generation: row.generation });
    await tx.update(volumes).set({ state: 'deleting', deletionStartedAt: new Date(), deletionError: null, gatewayOp: op as any })
      .where(eq(volumes.id, volume.id));
  });
  const current = await reloadVolume(volume.id);
  if (current) await admitCascadeSnapshotDeletes(current).catch((error) => console.warn(`[volumes] cascade snapshot delete for ${volume.id}: ${String(error)}`));
}

// ───────────────────────────────────────────────────────────── mounts

export async function findLiveMounts(volumeId: string, sandboxId?: string, mountPath?: string): Promise<Attachment[]> {
  return db.select().from(volumeAttachments).where(and(
    eq(volumeAttachments.volumeId, volumeId), isNull(volumeAttachments.detachedAt),
    sandboxId ? eq(volumeAttachments.sandboxId, sandboxId) : undefined,
    mountPath ? eq(volumeAttachments.mountPath, mountPath) : undefined,
  ));
}

export async function reloadMount(id: string): Promise<Attachment | null> {
  const [row] = await db.select().from(volumeAttachments).where(eq(volumeAttachments.id, id)).limit(1);
  return row ?? null;
}

async function sandboxCaptureInFlight(tx: Tx, sandboxId: string): Promise<boolean> {
  const rows = await tx.execute(sql`
    SELECT id FROM host_commands
     WHERE sandbox_id = ${sandboxId} AND finished_at IS NULL AND op IN ('sandbox.snapshot', 'sandbox.backup')
     LIMIT 1
  `) as Array<{ id: string }>;
  return rows.length > 0;
}

/**
 * Hot-mount a volume into a running sandbox. Mounting the same (sandbox,
 * path) again returns the existing mount; a different volume or mode at that
 * path is in_use.
 */
export async function admitMount(volume: Volume, input: { sandboxId: string; mountPath: string; readOnly: boolean; subPath: string }): Promise<{ mount: Attachment; created: boolean }> {
  const mode = input.readOnly ? 'ro' : 'rw';
  const [same] = await findLiveMounts(volume.id, input.sandboxId, input.mountPath);
  if (same) {
    if (same.mode === mode && (same.subpath ?? '') === input.subPath && same.state !== 'detaching' && same.state !== 'failed') return { mount: same, created: false };
    throw volErr.inUse('this sandbox already mounts the volume at that path with different options');
  }
  const fingerprint = await volumeNamespace(volume);
  const ent = volumesEntitlement(volume.orgId);
  const attachmentId = `vatt_${ulid()}`;
  const attachEpoch = 1;
  try {
    const out = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
      const row = await lockVolume(tx, volume.id);
      assertSettled(row, 'mount');
      if (await activeLifecycleOperation(tx, volume.id)) throw volErr.busy('the volume is being created, restored or deleted');
      const [sandbox] = await tx.execute(sql`
        SELECT id, state, host_id, deleted_at FROM sandboxes WHERE id = ${input.sandboxId} AND org_id = ${volume.orgId} FOR UPDATE
      `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
      if (!sandbox || sandbox.deleted_at) throw volErr.notFound('sandbox');
      if (sandbox.state !== 'running' || !sandbox.host_id) throw volErr.busy('the sandbox is not running; start it, or mount the volume when creating it');
      const hostId = sandbox.host_id;
      const [host] = await tx.select({ juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint })
        .from(hosts).where(and(eq(hosts.id, hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`)).limit(1);
      if (!host || !hostSupportsJuicefs(host, fingerprint)) throw volErr.unavailable("the sandbox's host cannot mount volumes right now");
      if (await sandboxCaptureInFlight(tx, input.sandboxId)) throw volErr.busy('the sandbox is being snapshotted or backed up; retry shortly');
      if (mode === 'rw' && ent.emergency_write_lock) throw volErr.unavailable('read-write mounts are temporarily disabled');
      const [mounted] = await tx.execute(sql`
        SELECT count(*)::int AS count FROM volume_attachments a JOIN volumes v ON v.id = a.volume_id
         WHERE a.sandbox_id = ${input.sandboxId} AND v.driver = 'juicefs' AND a.detached_at IS NULL
           AND a.state IN ('pending', 'attached', 'detaching')
      `) as Array<{ count: number }>;
      const mounts = Number(mounted?.count ?? 0);
      if (mounts + 1 > ent.max_mounts_per_sandbox) throw volErr.quota(`the sandbox already has ${mounts} of its ${ent.max_mounts_per_sandbox} volume mounts`, ent.max_mounts_per_sandbox, mounts + 1);
      if (mode === 'rw') {
        const writers = await liveWriters(tx, volume.id);
        if (writers + 1 > ent.max_writers) throw volErr.quota(`the volume already has ${writers} of its ${ent.max_writers} writers; mount it read-only`, ent.max_writers, writers + 1);
      }
      if (await sandboxVolumeMountPathCollision(tx, input.sandboxId, input.mountPath)) throw volErr.inUse('something is already mounted at or around that path in the sandbox');
      const request = {
        attachmentId, volumeId: volume.id, sandboxId: input.sandboxId, mountPath: input.mountPath, subpath: input.subPath, mode,
        volumeGeneration: row.generation, attachEpoch,
      };
      const { row: operation } = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'attach', idempotencyKey: `volumes:mount:${attachmentId}`, request, expected: request, volumeId: volume.id, hostId: null,
      });
      await tx.insert(volumeAttachments).values({
        id: attachmentId, volumeId: volume.id, sandboxId: input.sandboxId, hostId, mountPath: input.mountPath,
        subpath: input.subPath, mode, driver: 'juicefs', state: 'pending',
      });
      const commandId = await enqueueHostCommand({
        hostId, sandboxId: input.sandboxId, op: 'volume.juicefs_attach',
        payload: {
          attachmentId, volumeId: volume.id, organizationId: volume.orgId, sandboxId: input.sandboxId, mountPath: input.mountPath,
          subpath: input.subPath, mode, quotaBytes: row.sizeGb * JUICEFS_GIB, inodeQuota: row.inodeQuota, volumeGeneration: row.generation,
          attachEpoch, namespaceFingerprint: fingerprint, operationId: operation.id,
        },
      }, tx);
      await tx.update(juicefsVolumeOperations).set({ attachmentId, hostId, commandId, state: 'dispatched', updatedAt: new Date() })
        .where(eq(juicefsVolumeOperations.id, operation.id));
      const [mount] = await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() })
        .where(eq(volumeAttachments.id, attachmentId)).returning();
      return { mount: mount!, hostId };
    });
    wakeHost(out.hostId);
    return { mount: out.mount, created: true };
  } catch (error) {
    if (isUnique(error)) {
      const [winner] = await findLiveMounts(volume.id, input.sandboxId, input.mountPath);
      if (winner && winner.mode === mode && (winner.subpath ?? '') === input.subPath) return { mount: winner, created: false };
      throw volErr.inUse('something is already mounted at that path in the sandbox');
    }
    throw error;
  }
}

/** Start the unmount of one mount. Returns it (now detaching). */
export async function admitUnmount(volume: Volume, mount: Attachment): Promise<Attachment> {
  if (mount.state === 'detaching') return mount;
  if (mount.state === 'pending') throw volErr.busy('the mount is still attaching; retry the unmount once it is attached');
  const fingerprint = await volumeNamespace(volume);
  const out = await db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
    const row = await lockVolume(tx, volume.id);
    if (row.writeLocked || row.snapshottingAt) throw volErr.busy('a snapshot of this volume is in progress; retry the unmount after it completes');
    const [locked] = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.id, mount.id), isNull(volumeAttachments.detachedAt))).limit(1).for('update');
    if (!locked) return { mount: null, hostId: null };
    if (locked.state === 'detaching') return { mount: locked, hostId: null };
    if (!locked.hostId || (locked.state !== 'attached' && locked.state !== 'failed')) throw volErr.busy('the mount is still attaching; retry the unmount once it is attached');
    const [host] = await tx.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint })
      .from(hosts).where(and(eq(hosts.id, locked.hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(fingerprint))).limit(1);
    if (!host || !hostSupportsJuicefs(host, fingerprint)) throw volErr.unavailable("the sandbox's host cannot unmount volumes right now");
    const request = { volumeId: volume.id, sandboxId: locked.sandboxId, mountPath: locked.mountPath };
    const { row: operation } = await getOrCreateJuicefsOperation(tx, {
      orgId: volume.orgId, kind: 'detach', idempotencyKey: `volumes:unmount:${locked.id}:${ulid()}`, request,
      expected: { ...request, attachmentId: locked.id, volumeGeneration: row.generation, attachEpoch: locked.attachEpoch },
      volumeId: volume.id, attachmentId: locked.id, hostId: host.id,
    });
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: locked.sandboxId, op: 'volume.juicefs_detach', payload: {
      attachmentId: locked.id, volumeId: volume.id, organizationId: volume.orgId, sandboxId: locked.sandboxId, mountPath: locked.mountPath,
      quotaBytes: row.sizeGb * JUICEFS_GIB, inodeQuota: row.inodeQuota, volumeGeneration: row.generation, attachEpoch: locked.attachEpoch,
      namespaceFingerprint: fingerprint, operationId: operation.id,
    } }, tx);
    await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, operation.id));
    const [updated] = await tx.update(volumeAttachments).set({ state: 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() })
      .where(and(eq(volumeAttachments.id, locked.id), inArray(volumeAttachments.state, ['attached', 'failed']), isNull(volumeAttachments.detachedAt))).returning();
    return { mount: updated ?? locked, hostId: host.id };
  });
  if (out.hostId) wakeHost(out.hostId);
  return out.mount ?? mount;
}

// ─────────────────────────────────────────────────────────── snapshots

export async function findSnapshotByName(volumeId: string, name: string): Promise<Snapshot | null> {
  const [row] = await db.select().from(volumeSnapshots).where(and(
    eq(volumeSnapshots.volumeId, volumeId), isNull(volumeSnapshots.deletedAt), sql`lower(${volumeSnapshots.name}) = lower(${name})`,
  )).limit(1);
  return row ?? null;
}

export async function reloadSnapshot(id: string): Promise<Snapshot | null> {
  const [row] = await db.select().from(volumeSnapshots).where(eq(volumeSnapshots.id, id)).limit(1);
  return row ?? null;
}

async function snapshotHost(fingerprint: string): Promise<string> {
  const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint, juicefsSnapshotV: hosts.juicefsSnapshotV })
    .from(hosts).where(and(eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(fingerprint)))
    .orderBy(sql`${hosts.lastHeartbeat} DESC`).limit(1);
  if (!host || !hostSupportsJuicefsSnapshots(host, fingerprint)) {
    // No host that has ever advertised snapshots is a deployment without
    // them, not a passing outage; say so instead of "retry shortly".
    const [any] = await db.select({ id: hosts.id }).from(hosts).where(juicefsSnapshotHostSqlGate(fingerprint)).limit(1);
    if (!any) throw volErr.notEnabled('volume snapshots are not available on this deployment yet');
    throw volErr.unavailable('no host can take snapshots right now');
  }
  return host.id;
}

/**
 * Take a point-in-time snapshot. Writers are flushed and paused for the clone
 * by the checkpoint protocol the reconciler already runs. A repeated create
 * with the same name returns the existing snapshot.
 */
export async function admitSnapshot(volume: Volume, name: string | null): Promise<{ snapshot: Snapshot; created: boolean }> {
  if (name) {
    const existing = await findSnapshotByName(volume.id, name);
    if (existing) return { snapshot: existing, created: false };
  }
  const fingerprint = await volumeNamespace(volume);
  const hostId = await snapshotHost(fingerprint);
  const ent = volumesEntitlement(volume.orgId);
  const snapshotId = `vsnap_${ulid()}`;
  try {
    const snapshot = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
      const row = await lockVolume(tx, volume.id);
      assertSettled(row, 'snapshot');
      if (ent.emergency_write_lock) throw volErr.unavailable('snapshots are temporarily disabled');
      if (await activeLifecycleOperation(tx, volume.id)) throw volErr.busy('the volume is being created, restored or deleted');
      const [git] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.volumeId, volume.id),
        inArray(juicefsVolumeOperations.kind, ['git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete']),
        inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
      )).limit(1);
      if (git) throw volErr.busy('a Git workspace change on this volume is in progress; retry shortly');
      if ((await activeJuicefsWriteLeases(tx, [volume.id])).size) throw volErr.busy('an upload to this volume is open; close it before taking a snapshot');
      const [counted] = await tx.execute(sql`
        SELECT count(*)::int AS count FROM volume_snapshots WHERE volume_id = ${volume.id} AND deleted_at IS NULL
      `) as Array<{ count: number }>;
      const count = Number(counted?.count ?? 0);
      if (count + 1 > ent.max_snapshots_per_volume) throw volErr.quota(`the volume has ${count} of its ${ent.max_snapshots_per_volume} snapshots`, ent.max_snapshots_per_volume, count + 1);
      await consumeRate(tx, volume.orgId, 'snapshot_create', ent.snapshot_per_day, '1 day', 'daily snapshot');
      const expected = { volumeId: volume.id, sourceGeneration: row.generation, volumeGeneration: row.generation, namespaceFingerprint: fingerprint, checkpointProtocolVersion: 2 };
      const { row: operation } = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'checkpoint', idempotencyKey: `volumes:snapshot:${snapshotId}`, request: { volumeId: volume.id }, expected,
        volumeId: volume.id, hostId,
      });
      await admitJuicefsClientCheckpoint(tx, fingerprint, operation.id);
      await tx.update(volumes).set({
        snapshottingAt: new Date(), snapshotOperation: 'create', snapshotOperationId: snapshotId, snapshotOperationRunId: operation.id,
        snapshotOperationError: null, writeLocked: true,
      }).where(eq(volumes.id, volume.id));
      // The checkpoint flushes and re-exports every live writer around the clone.
      await tx.update(volumeAttachments).set({ checkpointLeaseId: operation.id, updatedAt: new Date() }).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
        isNull(volumeAttachments.detachedAt), inArray(volumeAttachments.state, ['pending', 'attached']),
      ));
      const [inserted] = await tx.insert(volumeSnapshots).values({
        id: snapshotId, volumeId: volume.id, orgId: volume.orgId, name, type: 'shared', driver: 'juicefs', state: 'creating',
        sourceGeneration: row.generation, retentionUntil: null, reservedBytes: row.sizeGb * JUICEFS_GIB, reservedInodes: Number(row.inodeQuota ?? 0),
        stagingCleanupAfter: new Date(Date.now() + 30 * 60_000),
      }).returning();
      await tx.update(juicefsVolumeOperations).set({ snapshotId, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, operation.id));
      return inserted!;
    });
    return { snapshot, created: true };
  } catch (error) {
    if (name && isUnique(error, 'volume_snapshots_volume_live_name_uq')) {
      const winner = await findSnapshotByName(volume.id, name);
      if (winner) return { snapshot: winner, created: false };
    }
    throw error;
  }
}

/** Start deleting one snapshot. Idempotent while it is being deleted. */
export async function admitSnapshotDelete(volume: Volume, snapshot: Snapshot): Promise<void> {
  if (snapshot.state === 'deleting') return;
  if (snapshot.state === 'creating') throw volErr.busy('the snapshot is still being taken; retry the delete after it completes');
  const fingerprint = await volumeNamespace(volume);
  const hostId = await snapshotHost(fingerprint);
  await db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId);
    const [locked] = await tx.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.id, snapshot.id), isNull(volumeSnapshots.deletedAt))).limit(1).for('update');
    if (!locked) throw volErr.notFound('snapshot');
    if (locked.state === 'deleting') return;
    if (locked.state !== 'ready' && locked.state !== 'failed') throw volErr.busy('the snapshot is still being taken; retry the delete after it completes');
    const active = await tx.select({ id: juicefsVolumeOperations.id, kind: juicefsVolumeOperations.kind }).from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.snapshotId, snapshot.id), inArray(juicefsVolumeOperations.kind, ['restore', 'snapshot_delete']),
      inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
    )).limit(1);
    if (active[0]?.kind === 'restore') throw volErr.busy('a volume is being created from this snapshot; retry the delete after it completes');
    if (active[0]) return;
    const request = { volumeId: volume.id, snapshotId: snapshot.id, volumeGeneration: volume.generation };
    const { row: operation } = await getOrCreateJuicefsOperation(tx, {
      orgId: volume.orgId, kind: 'snapshot_delete', idempotencyKey: `volumes:snapshot-delete:${snapshot.id}:${ulid()}`, request,
      volumeId: volume.id, snapshotId: snapshot.id, hostId,
    });
    const commandId = await enqueueHostCommand({ hostId, sandboxId: null, op: 'volume.juicefs_snapshot_delete', payload: {
      volumeId: volume.id, organizationId: volume.orgId, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
      volumeGeneration: volume.generation, namespaceFingerprint: fingerprint, snapshotId: snapshot.id, checkpointLeaseId: operation.id, operationId: operation.id,
    } }, tx);
    await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, operation.id));
    await tx.update(volumeSnapshots).set({ state: 'deleting' }).where(eq(volumeSnapshots.id, snapshot.id));
  });
  wakeHost(hostId);
}

/** One of the caller's snapshots by id, with its (live) source volume. */
export async function findSnapshotForOrg(auth: AuthCtx, snapshotId: string): Promise<{ snapshot: Snapshot; source: Volume } | null> {
  const [row] = await db.select({ snapshot: volumeSnapshots, source: volumes }).from(volumeSnapshots)
    .innerJoin(volumes, eq(volumes.id, volumeSnapshots.volumeId))
    .where(and(eq(volumeSnapshots.id, snapshotId), orgScope(auth, volumes), eq(volumeSnapshots.driver, 'juicefs'), isNull(volumeSnapshots.deletedAt), isNull(volumes.deletedAt)))
    .limit(1);
  return row ?? null;
}

/**
 * Create a new volume holding a snapshot's contents. It is a fork: the source
 * volume and its snapshot are untouched. The new volume has the source's size.
 */
export async function admitRestore(auth: AuthCtx, input: { name: string; snapshotId: string; sizeGib?: number; ifExists: boolean }): Promise<{ volume: Volume; created: boolean }> {
  const existing = await findVolume(auth, input.name);
  if (existing) {
    if (input.ifExists) return { volume: existing, created: false };
    throw volErr.exists(`a volume named ${input.name} already exists`, { volume_id: existing.id });
  }
  const found = await findSnapshotForOrg(auth, input.snapshotId);
  if (!found) throw volErr.notFound('snapshot');
  const { snapshot, source } = found;
  if (snapshot.state !== 'ready') throw volErr.busy('the snapshot is not ready yet');
  if (input.sizeGib !== undefined && input.sizeGib !== source.sizeGb) throw volErr.invalid(`a volume created from a snapshot has its source's size (${source.sizeGb} GiB); resize it afterwards`);
  if (!source.inodeQuota) throw volErr.internal();
  const fingerprint = await volumeNamespace(source);
  const hostId = await snapshotHost(fingerprint);
  const ent = volumesEntitlement(source.orgId);
  const targetId = `vol_${ulid()}`;
  try {
    const volume = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, source.orgId);
      await admitNewVolume(tx, source.orgId, ent, source.sizeGb);
      const [snap] = await tx.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.id, snapshot.id), eq(volumeSnapshots.state, 'ready'), isNull(volumeSnapshots.deletedAt))).limit(1).for('update');
      if (!snap) throw volErr.busy('the snapshot is not ready yet');
      const [row] = await tx.insert(volumes).values({
        id: targetId, orgId: source.orgId, name: input.name, type: 'shared', driver: 'juicefs', kind: 'volume',
        sizeGb: source.sizeGb, inodeQuota: source.inodeQuota, state: 'restoring', backingType: 'juicefs',
        storageConfigFingerprint: fingerprint, generation: source.generation,
      }).returning();
      const request = { sourceVolumeId: source.id, snapshotId: snapshot.id, targetName: input.name };
      const { row: operation } = await getOrCreateJuicefsOperation(tx, {
        orgId: source.orgId, kind: 'restore', idempotencyKey: `volumes:restore:${targetId}`, request,
        expected: {
          sourceVolumeId: source.id, targetVolumeId: targetId, snapshotId: snapshot.id, sourceGeneration: snap.sourceGeneration,
          targetGeneration: source.generation, volumeGeneration: source.generation, targetQuotaBytes: source.sizeGb * JUICEFS_GIB,
          targetInodeQuota: source.inodeQuota, targetName: input.name,
        },
        volumeId: source.id, targetVolumeId: targetId, snapshotId: snapshot.id, hostId,
      });
      const commandId = await enqueueHostCommand({ hostId, sandboxId: null, op: 'volume.juicefs_create', payload: {
        volumeId: targetId, organizationId: source.orgId, quotaBytes: source.sizeGb * JUICEFS_GIB, inodeQuota: source.inodeQuota,
        volumeGeneration: source.generation, namespaceFingerprint: fingerprint, operationId: juicefsHostStageOperationId(operation.id, 'create'),
      } }, tx);
      await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, operation.id));
      return row!;
    });
    wakeHost(hostId);
    return { volume, created: true };
  } catch (error) {
    if (isUnique(error, 'volumes_org_live_name_ci_uq')) {
      const winner = await findVolume(auth, input.name);
      if (winner && input.ifExists) return { volume: winner, created: false };
      throw volErr.exists(`a volume named ${input.name} already exists`);
    }
    throw error;
  }
}

export type { GatewayOp };
