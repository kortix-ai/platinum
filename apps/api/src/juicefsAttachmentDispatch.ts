import { juicefsNamespace } from './juicefsEnvironment';
// Desired-state replay for JuiceFS attachments, separate from object-FUSE.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hosts, juicefsFilesystemRecoveryEpochs, juicefsGitWorkspaces, juicefsVolumeOperations, sandboxes, volumeAttachments, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { readyJuicefsConfigFingerprint, hostSupportsJuicefs, juicefsHostSqlGate } from './juicefsHostCapability';
import { wakeHost } from './commandWake';
import { getOrCreateJuicefsOperation } from './juicefsVolumeOperations';
import { juicefsVolumeLimits } from './config';
import { lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { canRelocateJuicefsAttachment } from './juicefsAttachmentRelocationSafety';

/** A host has positively proved an old attach export exists, but the matching
 * CP attachment CAS missed.  Keep this exact string shared with completion
 * handling: it is the narrow authorization for the recovery-owned cleanup
 * below, not a blanket retry of arbitrary manual attachment failures. */
export const MANUAL_ATTACH_TRANSPORT_FENCE_ERROR = 'attach completion is stale for the current attachment epoch';

/**
 * Decode the original attach identity for a stale-success transport cleanup.
 *
 * The identity is deliberately from the parent operation rather than the
 * current attachment row: the current row may already describe a relocated
 * or reattached session.  An empty subpath is the canonical root export, so
 * it is a valid exact value and must not be confused with an absent field.
 */
export function parseManualAttachTransportIdentity(expected: Record<string, unknown>, fingerprint: string): {
  generation: number;
  attachEpoch: number;
  quotaBytes: number;
  inodeQuota: number;
  namespaceFingerprint: string;
  sandboxId: string;
  mountPath: string;
  subpath: string;
  mode: 'rw' | 'ro';
} | null {
  const generation = Number(expected.volumeGeneration);
  const attachEpoch = Number(expected.attachEpoch);
  const quotaBytes = Number(expected.quotaBytes);
  const inodeQuota = Number(expected.inodeQuota);
  const namespaceFingerprint = typeof expected.namespaceFingerprint === 'string' ? expected.namespaceFingerprint : null;
  const sandboxId = typeof expected.sandboxId === 'string' ? expected.sandboxId : null;
  const mountPath = typeof expected.mountPath === 'string' ? expected.mountPath : null;
  const subpath = typeof expected.subpath === 'string' ? expected.subpath : null;
  const mode = expected.mode === 'rw' || expected.mode === 'ro' ? expected.mode : null;
  const exactNumbers = [generation, attachEpoch, quotaBytes, inodeQuota]
    .every((value) => Number.isSafeInteger(value) && value > 0);
  if (!exactNumbers || !namespaceFingerprint || namespaceFingerprint !== fingerprint
    || !sandboxId || !mountPath || subpath === null || !mode) return null;
  return {
    generation, attachEpoch, quotaBytes, inodeQuota, namespaceFingerprint,
    sandboxId, mountPath, subpath, mode,
  };
}

/**
 * A sandbox relocation/start never reuses an old JuiceFS attach completion.
 * It moves only desired state, clears the prior command fence, and lets the
 * pending dispatcher issue the next operation on the selected exact-fingerprint
 * host. Object-FUSE has its own dispatcher and is deliberately untouched.
 */
/** Acquire every JuiceFS organization fence for a sandbox before its row is
 * locked. Relocation callers must use this *before* `FOR UPDATE sandboxes`:
 * public attach does org -> sandbox, and taking the sandbox first here makes
 * a real cross-transaction deadlock rather than a harmless retry. The query
 * is read-only and advisory locks are re-entrant within this transaction, so
 * the mover can call it defensively too. */
export async function lockJuicefsAttachmentOrgsForSandbox(tx: any, sandboxId: string): Promise<void> {
  const orgRows = await tx.execute(sql`
    SELECT DISTINCT v.org_id
      FROM ${volumes} v
      JOIN ${volumeAttachments} a ON a.volume_id = v.id
     WHERE a.sandbox_id = ${sandboxId}
       AND a.detached_at IS NULL
       AND a.driver = 'juicefs'
       AND v.driver = 'juicefs'
     ORDER BY v.org_id
  `) as Array<{ org_id: string }>;
  for (const row of orgRows) await lockJuicefsVolumeOrgInTransaction(tx, row.org_id);
}

export async function moveJuicefsVolumeAttachmentsToHost(tx: any, sandboxId: string, hostId: string): Promise<string[]> {
  // Defensive for non-lifecycle callers. Canonical callers take this before
  // their sandbox row; see lockJuicefsAttachmentOrgsForSandbox above.
  await lockJuicefsAttachmentOrgsForSandbox(tx, sandboxId);
  // Lock both sides before moving the desired host. A checkpoint/write lease
  // acquired concurrently must make relocation fail atomically, never leave a
  // sandbox on host B while the corresponding guest export remains on host A.
  // Lock ordering is canonical: volume rows before attachment rows. Checkpoint
  // admission takes the same order under the org advisory lock, so a move and
  // a clone barrier cannot deadlock by locking the join in different plans.
  const lockedVolumes = await tx.execute(sql`
    SELECT v.id, v.write_locked, v.snapshotting_at
      FROM ${volumes} v
     WHERE v.id IN (
       SELECT a.volume_id FROM ${volumeAttachments} a
        WHERE a.sandbox_id = ${sandboxId}
          AND a.detached_at IS NULL AND a.driver = 'juicefs'
     )
       AND v.driver = 'juicefs'
     ORDER BY v.id
     FOR UPDATE
  `) as Array<{ id: string; write_locked: boolean; snapshotting_at: Date | null }>;
  if (lockedVolumes.some((row) => row.write_locked || row.snapshotting_at !== null)) {
    throw new Error('cannot relocate a sandbox while a JuiceFS volume is checkpointing or write-locked');
  }
  const expected = await tx.execute(sql`
    SELECT a.id, a.volume_id, a.state, a.operation_command_id,
           o.state AS operation_state
      FROM ${volumeAttachments} a
      LEFT JOIN ${juicefsVolumeOperations} o ON o.command_id = a.operation_command_id
     WHERE a.sandbox_id = ${sandboxId}
       AND a.detached_at IS NULL
       AND a.driver = 'juicefs'
     ORDER BY a.id
     -- The operation side is nullable in this receipt lookup. PostgreSQL rejects a
     -- bare FOR UPDATE for an outer join, and we deliberately do not lock the
     -- operation here: its completion also rechecks this attachment's command
     -- and epoch fence. Locking only the attachment preserves that fence while
     -- keeping all relocation SQL executable on real PostgreSQL.
     FOR UPDATE OF a
  `) as Array<{
    id: string;
    volume_id: string;
    state: string;
    operation_command_id: string | null;
    operation_state: string | null;
  }>;
  const lockedIds = new Set(lockedVolumes.map((row) => row.id));
  if (expected.some((row) => !lockedIds.has(row.volume_id))) {
    throw new Error('JuiceFS attachment changed driver or volume identity during relocation');
  }
  if (expected.some((row) => !canRelocateJuicefsAttachment({
    state: row.state,
    operationCommandId: row.operation_command_id,
    operationState: row.operation_state,
  }))) {
    throw new Error('cannot relocate a JuiceFS attachment with a pending, uncertain, or detach lifecycle operation');
  }
  if (!expected.length) return [];
  const moved = await tx.execute(sql`
    UPDATE ${volumeAttachments} a
       SET host_id = ${hostId}, state = 'pending', error = NULL,
           operation_command_id = NULL, attached_at = NULL, updated_at = NOW()
           , attach_epoch = a.attach_epoch + 1
      FROM ${volumes} v
     WHERE a.volume_id = v.id
       AND a.sandbox_id = ${sandboxId}
       AND a.detached_at IS NULL
       AND a.driver = 'juicefs'
       AND v.driver = 'juicefs'
     RETURNING a.id
  `) as Array<{ id: string }>;
  const movedIds = new Set(moved.map((row) => row.id));
  if (movedIds.size !== expected.length || expected.some((row) => !movedIds.has(row.id))) {
    throw new Error('JuiceFS attachment relocation did not move every locked desired attachment');
  }
  return expected.map((row) => row.id);
}

/**
 * States in which a Git workspace's exported worktree must exist. Creating,
 * and every live post-create state, are the only ones an attach may bring a
 * directory back for: a deleting, retained or deleted workspace has had, or is
 * having, that directory purged, and a re-attach must not resurrect an empty
 * one behind the cleanup it would then have to redo.
 */
const JUICEFS_GIT_LIVE_WORKSPACE_STATES = ['creating', 'ready', 'checkpointing', 'restoring', 'conflicted'];

/**
 * Resolve the Git workspace an attachment exports, or null for an ordinary
 * JuiceFS attachment. Every field is re-read under the same transaction locks
 * the attach dispatch already holds, and the subpath must be exactly the one
 * the control plane derives from the workspace ID: a mismatch is a corrupted
 * pairing, so it yields no declaration rather than a guessed one.
 */
export async function juicefsGitWorkspaceAttachmentIdentity(
  tx: any,
  attachment: Pick<typeof volumeAttachments.$inferSelect, 'id' | 'mode' | 'subpath' | 'volumeId' | 'sandboxId'>,
  orgId: string,
  hostId: string,
): Promise<string | null> {
  if (attachment.mode !== 'rw' || !attachment.subpath.startsWith('workspaces/')) return null;
  const [workspace] = await tx.select().from(juicefsGitWorkspaces).where(and(
    eq(juicefsGitWorkspaces.attachmentId, attachment.id),
    eq(juicefsGitWorkspaces.orgId, orgId),
    isNull(juicefsGitWorkspaces.deletedAt),
  )).limit(1).for('update');
  if (!workspace || workspace.volumeId !== attachment.volumeId || workspace.sandboxId !== attachment.sandboxId
    || workspace.hostId !== hostId || attachment.subpath !== `workspaces/${workspace.id}`
    || !JUICEFS_GIT_LIVE_WORKSPACE_STATES.includes(workspace.state)) return null;
  return workspace.id;
}

/**
 * Dispatch the desired attachments a caller already owns, without waiting for
 * the reconciler's next pass.
 *
 * The public attach route publishes its own host command inside the admission
 * transaction; a Git workspace's attachment is the one that does not, and the
 * whole workspace create then stalls for a full reconciler cycle before
 * anything reaches a host. Admitting one and dispatching it here is the same
 * work the reconciler would do — the same candidate scan, locks, idempotent
 * operation key and attachment CAS — so the reconciler remains the recovery
 * path for a control plane that dies between the two.
 */
export async function dispatchPendingJuicefsAttachments(limit = 50, onlyAttachmentId?: string): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const rows = await db.select({ attachment: volumeAttachments, volume: volumes, sandbox: sandboxes, host: hosts })
    .from(volumeAttachments).innerJoin(volumes, eq(volumes.id, volumeAttachments.volumeId)).innerJoin(sandboxes, eq(sandboxes.id, volumeAttachments.sandboxId)).innerJoin(hosts, eq(hosts.id, volumeAttachments.hostId))
    .where(and(eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt), eq(sandboxes.hostId, volumeAttachments.hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      ...(onlyAttachmentId ? [eq(volumeAttachments.id, onlyAttachmentId)] : []))).limit(limit);
  let dispatched = 0;
  for (const row of rows) {
    const committed = await db.transaction(async (tx) => {
      // Canonical mutation order: org advisory → volume → attachment. This is
      // the same order used by public attach/detach and checkpoint admission.
      // Reversing these two row locks deadlocks a busy desired-state replay
      // against a clone barrier.
      await lockJuicefsVolumeOrgInTransaction(tx, row.volume.orgId);
      // The candidate scan is not admission authority. A public delete, stop,
      // or relocation may have won while this dispatcher waited for the org.
      // Pin the current guest before its storage rows, matching sandbox
      // lifecycle's org -> sandbox -> volume/attachment lock order. The share
      // lock also prevents a tombstone from committing between this read and
      // publishing a new host command.
      const [guest] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(
        eq(sandboxes.id, row.sandbox.id), eq(sandboxes.orgId, row.volume.orgId), eq(sandboxes.state, 'running'),
        isNull(sandboxes.deletedAt), eq(sandboxes.hostId, row.host.id),
      )).limit(1).for('share');
      if (!guest) return false;
      const [v] = await tx.select().from(volumes).where(eq(volumes.id, row.volume.id)).limit(1).for('update');
      const [a] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment.id)).limit(1).for('update');
      // Do not lock the epoch after org/resource locks: normal public
      // admission deliberately reads it without FOR UPDATE to avoid the
      // inverse edge. A committed root incident is still revalidated through
      // every exact incident/lease/generation field below.
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
      const rootEpochActive = !!epoch && epoch.state === 'reattaching' && !!epoch.rootsFencedAt
        && !!epoch.sourceHostId && !!epoch.previousRootGeneration && !!epoch.rootGeneration && !!epoch.agentGeneration;
      const sourceRecoveryHost = rootEpochActive && epoch!.sourceHostId === row.host.id;
      // The source host is still v0 and owns the durable root-loss record.
      // Every healthy peer was deliberately quiesced too, but it has no
      // source-local record to prove; host gives it a distinct recovery-owned
      // attach command that requires both normal capability and this exact
      // incident/lease identity. Ordinary attach remains fenced until the one
      // global incident ACK.
      const peerRecoveryHost = rootEpochActive && epoch!.sourceHostId !== row.host.id
        && hostSupportsJuicefs(row.host, fingerprint);
      const rwRecoveryReattach = !!a && !!v && (sourceRecoveryHost || peerRecoveryHost) && a.mode === 'rw'
        && v.writeLocked && v.juicefsQuotaRecoveryState === 'reattaching'
        && v.juicefsQuotaRecoveryIncidentId === epoch!.incidentId && v.juicefsQuotaRecoveryHostId === epoch!.sourceHostId
        && !!v.juicefsQuotaRecoveryLeaseId && v.juicefsQuotaRecoveryLeaseId === epoch!.leaseId
        && a.quotaRepairLeaseId === epoch!.leaseId;
      const [transportAck] = sourceRecoveryHost && a?.mode === 'ro'
        ? await tx.select({ state: juicefsVolumeOperations.state, expected: juicefsVolumeOperations.expected })
          .from(juicefsVolumeOperations).where(and(
            eq(juicefsVolumeOperations.kind, 'root_recovery_ack'), eq(juicefsVolumeOperations.attachmentId, a.id),
            eq(juicefsVolumeOperations.volumeId, v?.id ?? ''), eq(juicefsVolumeOperations.hostId, row.host.id),
          )).orderBy(sql`${juicefsVolumeOperations.updatedAt} DESC`).limit(1).for('update')
        : [];
      const transportExpected = (transportAck?.expected ?? {}) as Record<string, unknown>;
      const roRecoveryReattach = !!a && !!v && sourceRecoveryHost && a.mode === 'ro'
        && transportAck?.state === 'succeeded'
        && transportExpected.incidentId === epoch!.incidentId
        && Number(transportExpected.newAttachEpoch) === a.attachEpoch
        && String(transportExpected.volumeGeneration) === String(v.generation)
        && transportExpected.previousRootGeneration === epoch!.previousRootGeneration
        && transportExpected.rootGeneration === epoch!.rootGeneration
        && transportExpected.agentGeneration === epoch!.agentGeneration;
      const recoveryReattach = rwRecoveryReattach || roRecoveryReattach;
      const recoveryAttachCommand = sourceRecoveryHost
        ? 'volume.juicefs_root_recovery_attach'
        : 'volume.juicefs_recovery_attach';
      if (!a || !v || a.sandboxId !== guest.id || a.state !== 'pending' || a.operationCommandId || a.hostId !== row.host.id || a.detachedAt
        || a.driver !== 'juicefs' || v.driver !== 'juicefs' || v.deletedAt || v.state !== 'available'
        || (!recoveryReattach && v.writeLocked) || v.snapshottingAt || v.generation !== row.volume.generation
        || v.storageConfigFingerprint !== fingerprint) return false;
      if (!recoveryReattach && !hostSupportsJuicefs(row.host, fingerprint)) return false;
      // The global emergency lock has to stop not-yet-exported RW state too.
      // RO recovery remains available for diagnostics and evacuation.
      if (a.mode === 'rw' && juicefsVolumeLimits(v.orgId).emergencyWriteLock) return false;
      // A Git worktree exports `workspaces/<workspace id>`, and nothing has
      // created that directory yet: the host only bootstraps a workspace once
      // the CP can prove a live guest export, so the export has to come first.
      // Naming the workspace on the attach lets the host make exactly that one
      // CP-derived directory beneath the authorized volume. It is read from the
      // locked workspace row, never from the caller-supplied subpath, so an
      // ordinary attach that happens to use a `workspaces/...` subpath stays an
      // ordinary attach.
      const gitWorkspaceId = await juicefsGitWorkspaceAttachmentIdentity(tx, a, v.orgId, row.host.id);
      const request = {
        attachmentId: a.id, volumeId: v.id, sandboxId: a.sandboxId,
        mountPath: a.mountPath, subpath: a.subpath, mode: a.mode,
        quotaBytes: v.sizeGb * 1024 ** 3, inodeQuota: v.inodeQuota, volumeGeneration: v.generation,
        attachEpoch: a.attachEpoch, quotaRepairLeaseId: recoveryReattach ? epoch!.leaseId : null,
        ...(gitWorkspaceId ? { gitWorkspaceId } : {}),
      };
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: v.orgId, kind: 'attach', idempotencyKey: `desired:${a.id}:${v.generation}:${a.attachEpoch}`,
        request,
        // The global recovery gate reads immutable expected values, never a
        // mutable request object.  Without this exact lease the recovery-owned
        // reattach was correctly rejected as a normal writer even though the
        // volume had advanced to its fenced reattach phase.
        expected: recoveryReattach ? {
          ...request, namespaceFingerprint: fingerprint,
          quotaRepairIncidentId: epoch!.incidentId, previousRootGeneration: epoch!.previousRootGeneration,
          rootGeneration: epoch!.rootGeneration, agentGeneration: epoch!.agentGeneration,
          recoveryAttach: true,
        } : { ...request, namespaceFingerprint: fingerprint },
        volumeId: v.id, attachmentId: a.id, hostId: row.host.id,
      });
      if (!created.created || created.row.state !== 'pending') return false;
      const commandId = await enqueueHostCommand({ hostId: row.host.id, sandboxId: a.sandboxId,
        op: recoveryReattach ? recoveryAttachCommand : 'volume.juicefs_attach', payload: recoveryReattach ? {
          ...request, organizationId: v.orgId, namespaceFingerprint: fingerprint, operationId: created.row.id,
          incidentId: epoch!.incidentId, previousRootGeneration: epoch!.previousRootGeneration,
          rootGeneration: epoch!.rootGeneration, agentGeneration: epoch!.agentGeneration,
        } : { ...request, organizationId: v.orgId, namespaceFingerprint: fingerprint, operationId: created.row.id },
      }, tx);
      const claimed = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, created.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning({ id: juicefsVolumeOperations.id });
      const attachment = await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() })
        .where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.state, 'pending'), eq(volumeAttachments.attachEpoch, a.attachEpoch), isNull(volumeAttachments.detachedAt)))
        .returning({ id: volumeAttachments.id });
      return claimed.length === 1 && attachment.length === 1;
    });
    if (committed) { dispatched++; wakeHost(row.host.id); }
  }
  return dispatched;
}

/**
 * Quiesce RW exports that predate the emergency write lock.  This is a host
 * flush/detach operation, not a risky live virtio-fs RW→RO remount.  Missing,
 * stale or mismatched hosts deliberately stay visible as outstanding; only a
 * positive host receipt can transition an attachment to detached.
 */
export async function reconcileJuicefsEmergencyWriteLock(limit = 50): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const manualResizeFence = sql<boolean>`EXISTS (
    SELECT 1 FROM ${juicefsVolumeOperations} resize_fence
     WHERE resize_fence.id = ${volumes.juicefsResizeOperationId}
       AND resize_fence.kind = 'resize'
       AND resize_fence.state = 'uncertain'
       AND resize_fence.manual_required_at IS NOT NULL
  )`;
  const rows = await db.select({ attachment: volumeAttachments, volume: volumes, host: hosts, manualResizeFence })
    .from(volumeAttachments)
    .innerJoin(volumes, eq(volumes.id, volumeAttachments.volumeId))
    .innerJoin(hosts, eq(hosts.id, volumeAttachments.hostId))
    .where(and(
      eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
      eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt),
      eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
      eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      juicefsHostSqlGate(fingerprint),
    )).limit(limit);
  let queued = 0;
  for (const row of rows) {
    // A host-confirmed resize can have changed a hard quota even though CP's
    // exact declare-and-apply CAS lost. It is not safe to leave existing RW
    // exporters running while an operator resolves that physical/declared
    // mismatch. Reuse the bounded detach boundary, but only for the exact
    // manual resize parent — checkpoint/root-recovery write locks have their
    // own lease protocols and never enter this path.
    if (!hostSupportsJuicefs(row.host, fingerprint)
      || (!juicefsVolumeLimits(row.volume.orgId).emergencyWriteLock && !row.manualResizeFence)) continue;
    const committed = await db.transaction(async (tx) => {
      // Keep lock order identical to checkpoint/public lifecycle mutations.
      await lockJuicefsVolumeOrgInTransaction(tx, row.volume.orgId);
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, row.volume.id)).limit(1).for('update');
      const [attachment] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment.id)).limit(1).for('update');
      const [resizeFence] = !juicefsVolumeLimits(row.volume.orgId).emergencyWriteLock && volume?.juicefsResizeOperationId
        ? await tx.select({ id: juicefsVolumeOperations.id, state: juicefsVolumeOperations.state, manualRequiredAt: juicefsVolumeOperations.manualRequiredAt })
          .from(juicefsVolumeOperations).where(and(
            eq(juicefsVolumeOperations.id, volume.juicefsResizeOperationId), eq(juicefsVolumeOperations.kind, 'resize'),
          )).limit(1).for('update')
        : [];
      const manualResizeQuiesce = !!resizeFence && resizeFence.state === 'uncertain' && !!resizeFence.manualRequiredAt
        && !!volume?.writeLocked && !volume.snapshottingAt;
      const emergencyLock = juicefsVolumeLimits(row.volume.orgId).emergencyWriteLock;
      if (!attachment || !volume || attachment.driver !== 'juicefs' || attachment.mode !== 'rw'
        || attachment.state !== 'attached' || attachment.detachedAt || attachment.hostId !== row.host.id
        || volume.driver !== 'juicefs' || volume.deletedAt || volume.generation !== row.volume.generation
        || volume.storageConfigFingerprint !== fingerprint || (!emergencyLock && !manualResizeQuiesce)) return false;
      // A completed-but-failed emergency quiesce is not an authorization to
      // leave a live writer mounted.  Mint a new attachment-local attempt
      // fence before every retry so the old host receipt cannot be reused.
      const emergencyQuiesceEpoch = attachment.emergencyQuiesceEpoch + 1;
      const request = {
        attachmentId: attachment.id, volumeId: volume.id, sandboxId: attachment.sandboxId,
        volumeGeneration: volume.generation, attachEpoch: attachment.attachEpoch,
        emergencyQuiesceEpoch,
      };
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId, kind: 'quiesce', idempotencyKey: `emergency-quiesce:${attachment.id}:${volume.generation}:${attachment.attachEpoch}:${emergencyQuiesceEpoch}`,
        request, expected: {
          ...request, mountPath: attachment.mountPath, quotaBytes: volume.sizeGb * 1024 ** 3,
          inodeQuota: volume.inodeQuota, namespaceFingerprint: fingerprint,
        },
        volumeId: volume.id, attachmentId: attachment.id, hostId: row.host.id,
      });
      if (!created.created || created.row.state !== 'pending') return false;
      const commandId = await enqueueHostCommand({
        hostId: row.host.id, sandboxId: attachment.sandboxId, op: 'volume.juicefs_quiesce', payload: {
          attachmentId: attachment.id, volumeId: volume.id, organizationId: volume.orgId,
          sandboxId: attachment.sandboxId, mountPath: attachment.mountPath,
          quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
          volumeGeneration: volume.generation, attachEpoch: attachment.attachEpoch,
          emergencyQuiesceEpoch, namespaceFingerprint: fingerprint, operationId: created.row.id,
        },
      }, tx);
      const updated = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, created.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning({ id: juicefsVolumeOperations.id });
      if (!updated.length) return false;
      const claimed = await tx.update(volumeAttachments).set({
        state: 'detaching', operationCommandId: commandId, error: null,
        emergencyQuiesceEpoch, updatedAt: new Date(),
      }).where(and(
        eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.state, 'attached'),
        eq(volumeAttachments.attachEpoch, attachment.attachEpoch),
        eq(volumeAttachments.emergencyQuiesceEpoch, attachment.emergencyQuiesceEpoch),
        isNull(volumeAttachments.detachedAt),
      )).returning({ id: volumeAttachments.id });
      if (!claimed.length) return false;
      return true;
    });
    if (committed) { queued++; wakeHost(row.host.id); }
  }
  return queued;
}

/**
 * A successful attach receipt can arrive after a relocation, checkpoint
 * release, or another exact attachment epoch has won the CP row.  Leaving
 * that old host export mounted is unsafe: it may still be RW even though CP
 * has correctly refused to consume the stale receipt.  The parent operation
 * is already manual/fenced; this bounded child is *only* an exact old-host
 * flush/detach attempt.  It never rewrites a newer desired attachment.
 *
 * The normal emergency reconciler intentionally cannot own this case: its
 * candidate attachment is normally still `pending`, not `attached`, and the
 * host identity comes from the stale parent operation rather than the row's
 * possibly-relocated desired host.  A missing/stale old host remains manual
 * and write-locked rather than being guessed at or rehomed.
 */
export async function reconcileJuicefsManualAttachTransportFences(limit = 50): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const rows = await db.select({
    parent: juicefsVolumeOperations,
    attachment: volumeAttachments,
    volume: volumes,
    host: hosts,
  }).from(juicefsVolumeOperations)
    .innerJoin(volumes, eq(volumes.id, juicefsVolumeOperations.volumeId))
    .innerJoin(volumeAttachments, eq(volumeAttachments.id, juicefsVolumeOperations.attachmentId))
    .innerJoin(hosts, eq(hosts.id, juicefsVolumeOperations.hostId))
    .where(and(
      eq(juicefsVolumeOperations.kind, 'attach'),
      eq(juicefsVolumeOperations.state, 'uncertain'),
      sql`${juicefsVolumeOperations.manualRequiredAt} IS NOT NULL`,
      eq(juicefsVolumeOperations.error, MANUAL_ATTACH_TRANSPORT_FENCE_ERROR),
      eq(volumes.driver, 'juicefs'),
      eq(volumeAttachments.driver, 'juicefs'),
      eq(hosts.state, 'ready'),
      sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
    )).limit(limit);
  let queued = 0;
  for (const row of rows) {
    // The host must still advertise the same carrier/config identity which
    // owned the stale export.  A v0/stale host is intentionally left under the
    // parent manual fence; a generic compatible peer cannot prove or revoke
    // this source host's old bind mount.
    if (!hostSupportsJuicefs(row.host, fingerprint)) continue;
    const committed = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, row.volume.orgId);
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, row.volume.id)).limit(1).for('update');
      const [attachment] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, row.attachment.id)).limit(1).for('update');
      const [parent] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, row.parent.id)).limit(1).for('update');
      const [host] = await tx.select().from(hosts).where(eq(hosts.id, row.host.id)).limit(1);
      if (!volume || !attachment || !parent || !host
        || volume.driver !== 'juicefs' || volume.orgId !== row.parent.orgId
        || attachment.driver !== 'juicefs' || attachment.volumeId !== volume.id
        || parent.kind !== 'attach' || parent.state !== 'uncertain' || !parent.manualRequiredAt
        || parent.error !== MANUAL_ATTACH_TRANSPORT_FENCE_ERROR
        || parent.volumeId !== volume.id || parent.attachmentId !== attachment.id || parent.hostId !== host.id
        || !volume.writeLocked
        || host.state !== 'ready' || !host.lastHeartbeat || host.lastHeartbeat.getTime() < Date.now() - 60_000
        || !hostSupportsJuicefs(host, fingerprint)) return false;
      const parentCommandId = parent.commandId;
      if (!parentCommandId) return false;

      const identity = parseManualAttachTransportIdentity(
        (parent.expected ?? {}) as Record<string, unknown>, fingerprint,
      );
      // The old host validates its persisted mount against these exact values.
      // Never substitute today's quota/generation: an online resize or a new
      // epoch is precisely why this cleanup must not touch a newer export.
      if (!identity) return false;
      const {
        generation, attachEpoch, quotaBytes, inodeQuota, namespaceFingerprint,
        sandboxId, mountPath, subpath, mode,
      } = identity;

      const request = {
        manualFenceOperationId: parent.id,
        attachmentId: attachment.id, volumeId: volume.id, sandboxId,
        mountPath, subpath, mode, volumeGeneration: generation, attachEpoch,
      };
      const created = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId,
        kind: 'quiesce',
        idempotencyKey: `manual-attach-quiesce:${parent.id}:${attachment.id}:${attachEpoch}`,
        request,
        expected: {
          ...request, quotaBytes, inodeQuota, namespaceFingerprint,
          parentAttachOperationId: parent.id, parentAttachCommandId: parentCommandId,
        },
        volumeId: volume.id, attachmentId: attachment.id, hostId: host.id,
      });
      if (!created.created || created.row.state !== 'pending') return false;
      const commandId = await enqueueHostCommand({
        hostId: host.id, sandboxId, op: 'volume.juicefs_quiesce',
        payload: {
          operationId: created.row.id,
          attachmentId: attachment.id, volumeId: volume.id, organizationId: volume.orgId,
          sandboxId, mountPath, subpath, mode, quotaBytes, inodeQuota,
          volumeGeneration: generation, attachEpoch, namespaceFingerprint,
          manualFenceOperationId: parent.id,
        },
      }, tx);
      const claimed = await tx.update(juicefsVolumeOperations).set({
        commandId, state: 'dispatched', attempt: 1, updatedAt: new Date(),
      }).where(and(
        eq(juicefsVolumeOperations.id, created.row.id),
        eq(juicefsVolumeOperations.state, 'pending'),
      )).returning({ id: juicefsVolumeOperations.id });
      if (claimed.length !== 1) return false;

      // Only consume CP attachment state when it still describes the original
      // export.  If relocation/checkpoint has minted a later epoch or host,
      // the exact host command still revokes the old transport, but the newer
      // desired row is left wholly untouched.
      await tx.update(volumeAttachments).set({
        state: 'detaching', operationCommandId: commandId,
        error: 'quiescing stale successful attachment transport', updatedAt: new Date(),
      }).where(and(
        eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.volumeId, volume.id),
        eq(volumeAttachments.hostId, host.id), eq(volumeAttachments.state, 'pending'),
        eq(volumeAttachments.operationCommandId, parentCommandId),
        eq(volumeAttachments.attachEpoch, attachEpoch), isNull(volumeAttachments.detachedAt),
      ));
      return true;
    });
    if (committed) { queued++; wakeHost(row.host.id); }
  }
  return queued;
}
