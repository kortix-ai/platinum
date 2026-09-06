import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands, hosts, juicefsVolumeOperations, sandboxes, volumeAttachments, volumeSnapshots, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { juicefsRecoveryHostSqlGate, readyJuicefsConfigFingerprint } from './juicefsHostCapability';
import { JUICEFS_GIB, lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { wakeHost } from './commandWake';

export class JuicefsOperationRecoveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** An operator resumes the original receipt and owning host. Minting a new
 * logical operation would bypass a started/manual receipt's ownership and
 * permit two concurrent resolutions to detach the same attachment epoch. */
export async function resumeJuicefsOperation(operationId: string) {
  const [candidate] = await db.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, operationId)).limit(1);
  const refuse = (code: string, message: string): never => { throw new JuicefsOperationRecoveryError(code, message); };
  if (!candidate) return refuse('juicefs_operation_not_found', 'operation not found');
  const checkpointResume = candidate.kind === 'quiesce'
    && (candidate.expected as Record<string, unknown> | null)?.checkpointStage === 'resume';
  const quotaQuiesce = candidate.kind === 'quiesce' && !checkpointResume
    && typeof (candidate.expected as Record<string, unknown> | null)?.quotaRepairLeaseId === 'string';
  if (!['detach', 'delete', 'snapshot_delete'].includes(candidate.kind) && !checkpointResume && !quotaQuiesce) {
    return refuse('juicefs_operation_kind_unsupported', 'this operation requires its specific recovery protocol');
  }
  if (candidate.state !== 'uncertain' && candidate.state !== 'failed' && candidate.state !== 'dispatched') {
    const [previous] = candidate.commandId ? await db.select({ payload: hostCommands.payload }).from(hostCommands)
      .where(eq(hostCommands.id, candidate.commandId)).limit(1) : [];
    const payload = (previous?.payload ?? {}) as Record<string, unknown>;
    if (candidate.state !== 'succeeded' || (payload.resumeManual !== true && payload.operatorRecovery !== true)) {
      return refuse('juicefs_operation_not_manual', 'operation is not awaiting manual recovery');
    }
  }
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return refuse('juicefs_storage_mismatch', 'JuiceFS storage configuration is unavailable');
  return db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
    const [volume] = candidate.volumeId ? await tx.select().from(volumes).where(eq(volumes.id, candidate.volumeId)).limit(1).for('update') : [];
    const [attachment] = candidate.attachmentId ? await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, candidate.attachmentId)).limit(1).for('update') : [];
    const [snapshot] = candidate.snapshotId ? await tx.select().from(volumeSnapshots).where(eq(volumeSnapshots.id, candidate.snapshotId)).limit(1).for('update') : [];
    const [operation] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, candidate.id)).limit(1).for('update');
    if (!operation) return refuse('juicefs_operation_not_found', 'operation not found');
    const [command] = operation.commandId ? await tx.select().from(hostCommands).where(eq(hostCommands.id, operation.commandId)).limit(1) : [];
    const payload = (command?.payload ?? {}) as Record<string, unknown>;
    const expected = (operation.expected ?? {}) as Record<string, unknown>;
    const previousOperatorRequest = payload.resumeManual === true || payload.operatorRecovery === true;
    if (previousOperatorRequest && ['dispatched', 'succeeded'].includes(operation.state)) {
      return { operation, hostId: operation.hostId!, replayed: true };
    }
    // Older CPs prematurely finalized visibility expiry as failed and restored
    // the attachment projection. Only that exact queue-generated failure may
    // be re-opened; an ordinary host failure is still terminal.
    const legacyExpired = operation.state === 'failed' && command?.status === 'failed'
      && command.errorMessage?.includes('[reconcile: in_progress past visibility_timeout, host-agent crash?]');
    const receipt = (command?.result ?? {}) as Record<string, unknown>;
    // A historical CP/operator projection may say failed while the last
    // authenticated same-operation status still says the effect is uncertain.
    // Only quota-quiesce cleanup can use this proof; never reopen an ordinary
    // failed mutation or infer authority from an error-message substring.
    const legacyManualQuota = quotaQuiesce && operation.state === 'failed' && command?.status === 'done'
      && command.op === 'volume.juicefs_status' && receipt.state === 'manual_required'
      && receipt.kind === 'quiesce' && receipt.commandOp === 'volume.juicefs_quiesce'
      && receipt.operationId === operation.id && receipt.organizationId === operation.orgId
      && receipt.volumeId === operation.volumeId && receipt.attachmentId === operation.attachmentId
      && receipt.namespaceFingerprint === fingerprint && String(receipt.volumeGeneration) === String(expected.volumeGeneration);
    if (!(operation.state === 'uncertain' && operation.manualRequiredAt) && !legacyExpired && !legacyManualQuota) {
      return refuse('juicefs_operation_not_manual', 'operation is not awaiting manual recovery');
    }
    if (!volume || volume.driver !== 'juicefs' || volume.deletedAt || volume.orgId !== operation.orgId
      || volume.storageConfigFingerprint !== fingerprint || expected.volumeGeneration !== volume.generation) {
      return refuse('juicefs_operation_fence_changed', 'the original volume generation or filesystem no longer matches');
    }
    if (!operation.hostId) return refuse('juicefs_host_incompatible', 'operation has no original host');
    const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(eq(hosts.id, operation.hostId), eq(hosts.state, 'ready'),
      sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`, juicefsRecoveryHostSqlGate(fingerprint))).limit(1);
    if (!host) return refuse('juicefs_host_incompatible', 'the original host must be fresh and enrolled in this filesystem');
    if (command && (command.hostId !== host.id || payload.operationId !== operation.id)) {
      return refuse('juicefs_operation_fence_changed', 'the original host receipt identity no longer matches');
    }
    const statusPayload: Record<string, unknown> = {
      operationId: operation.id, kind: operation.kind, resumeManual: true,
      organizationId: operation.orgId, volumeId: volume.id, volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
    };
    let commandOp = 'volume.juicefs_status';
    let recoveryPayload = statusPayload;
    const deletedCheckpointWriter = checkpointResume && Boolean(attachment?.detachedAt);
    // Older sandbox.delete completion prematurely tombstoned the attachment
    // while its already-admitted detach receipt remained uncertain. Retrying
    // that exact host receipt is cleanup, not authority to revive the row.
    const deletedDetach = operation.kind === 'detach' && Boolean(attachment?.detachedAt);
    if (quotaQuiesce) {
      if (!command || !attachment || attachment.volumeId !== volume.id || attachment.driver !== 'juicefs'
        || attachment.detachedAt || !['attached', 'detaching'].includes(attachment.state)
        || attachment.hostId !== host.id || attachment.operationCommandId !== command.id
        || attachment.attachEpoch !== expected.attachEpoch || attachment.id !== expected.attachmentId
        || attachment.sandboxId !== expected.sandboxId || attachment.mountPath !== expected.mountPath
        || !expected.quotaRepairLeaseId || attachment.quotaRepairLeaseId !== expected.quotaRepairLeaseId
        || volume.juicefsQuotaRecoveryLeaseId !== expected.quotaRepairLeaseId || !volume.juicefsQuotaRecoveryIncidentId
        || !volume.writeLocked || attachment.checkpointLeaseId || volume.snapshottingAt) {
        return refuse('juicefs_operation_fence_changed', 'the original quota quiesce lease no longer matches');
      }
      Object.assign(statusPayload, { attachmentId: attachment.id, attachEpoch: attachment.attachEpoch,
        quotaRepairLeaseId: expected.quotaRepairLeaseId });
    } else if (checkpointResume) {
      const [deletedGuest] = deletedCheckpointWriter && attachment ? await tx.select({ id: sandboxes.id }).from(sandboxes)
        .where(and(eq(sandboxes.id, attachment.sandboxId), eq(sandboxes.orgId, operation.orgId), sql`${sandboxes.deletedAt} IS NOT NULL`)).limit(1) : [];
      if (operation.kind !== 'quiesce' || expected.checkpointStage !== 'resume'
        || !command || !attachment || attachment.volumeId !== volume.id || attachment.driver !== 'juicefs'
        || (expected.checkpointDeletedAttachment === true && !deletedCheckpointWriter)
        || (deletedCheckpointWriter ? (!deletedGuest || !attachment.detachedAt || attachment.state !== 'detached')
          : (attachment.detachedAt || attachment.state !== 'attached')) || attachment.hostId !== host.id
        || attachment.operationCommandId !== command.id || attachment.attachEpoch !== expected.attachEpoch
        || expected.attachmentId !== attachment.id || typeof expected.checkpointLeaseId !== 'string'
        || typeof expected.quiesceOperationId !== 'string' || !expected.quiesceOperationId
        || attachment.checkpointLeaseId !== expected.checkpointLeaseId || volume.snapshotOperationRunId !== expected.checkpointLeaseId
        || !volume.writeLocked || !volume.snapshottingAt) {
        return refuse('juicefs_operation_fence_changed', 'the original checkpoint resume lease no longer matches');
      }
      Object.assign(statusPayload, { kind: 'checkpoint_resume', attachmentId: attachment.id, attachEpoch: attachment.attachEpoch,
        checkpointLeaseId: expected.checkpointLeaseId, quiesceOperationId: expected.quiesceOperationId,
        ...(deletedCheckpointWriter ? { checkpointDeletedAttachment: true } : {}) });
    } else if (operation.kind === 'detach') {
      const [deletedGuest] = deletedDetach && attachment ? await tx.select({ deletedAt: sandboxes.deletedAt }).from(sandboxes)
        .where(eq(sandboxes.id, attachment.sandboxId)).limit(1) : [];
      if (!attachment || attachment.volumeId !== volume.id || attachment.driver !== 'juicefs'
        || (deletedDetach && (!deletedGuest?.deletedAt || !command || attachment.state !== 'detached'))
        || attachment.hostId !== host.id || attachment.attachEpoch !== expected.attachEpoch
        || expected.attachmentId !== attachment.id || expected.sandboxId !== attachment.sandboxId || expected.mountPath !== attachment.mountPath
        || (!deletedDetach && !['attached', 'detaching'].includes(attachment.state)) || attachment.checkpointLeaseId || attachment.quotaRepairLeaseId || volume.snapshottingAt) {
        return refuse('juicefs_operation_fence_changed', 'the original attachment epoch, host, or checkpoint lease no longer matches');
      }
      Object.assign(statusPayload, { attachmentId: attachment.id, attachEpoch: attachment.attachEpoch });
      if (deletedDetach) statusPayload.deletedDetachCleanup = true;
      if (command) {
        if (attachment.operationCommandId !== command.id) return refuse('juicefs_operation_fence_changed', 'another command owns this attachment');
      } else {
        // A sandbox-delete report creates a durable orphan-detach record but
        // has never submitted a detach receipt. Only this exact case may issue
        // a first mutation; every already-dispatched operation uses status.
        const [sandbox] = await tx.select({ deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, attachment.sandboxId)).limit(1);
        if (expected.reason !== 'sandbox_deleted_without_detach' || !sandbox?.deletedAt) {
          return refuse('juicefs_operation_receipt_missing', 'there is no original host receipt to resume');
        }
        const [owner] = attachment.operationCommandId ? await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
          .where(and(eq(juicefsVolumeOperations.commandId, attachment.operationCommandId),
            sql`${juicefsVolumeOperations.state} IN ('pending', 'dispatched', 'uncertain')`)).limit(1) : [];
        if (owner) return refuse('juicefs_operation_fence_changed', 'an unresolved host operation still owns this attachment');
        commandOp = 'volume.juicefs_detach';
        recoveryPayload = {
          operationId: operation.id, operatorRecovery: true, organizationId: operation.orgId, volumeId: volume.id,
          sandboxId: attachment.sandboxId, attachmentId: attachment.id, mountPath: attachment.mountPath,
          quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
          volumeGeneration: volume.generation, attachEpoch: attachment.attachEpoch, namespaceFingerprint: fingerprint,
        };
      }
    } else if (operation.kind === 'delete') {
      if (!command || volume.state !== 'deleting' || !volume.deletionStartedAt
        || (command.op !== 'volume.juicefs_status' && payload.deleteLeaseId !== operation.id)) {
        return refuse('juicefs_operation_fence_changed', 'the original volume delete lease no longer matches');
      }
      statusPayload.deleteLeaseId = operation.id;
    } else {
      if (!command || !snapshot || snapshot.volumeId !== volume.id || snapshot.driver !== 'juicefs' || snapshot.deletedAt
        || snapshot.state !== 'deleting' || (command.op !== 'volume.juicefs_status' && payload.checkpointLeaseId !== operation.id)) {
        return refuse('juicefs_operation_fence_changed', 'the original snapshot delete lease no longer matches');
      }
      Object.assign(statusPayload, { snapshotId: snapshot.id, checkpointLeaseId: operation.id });
    }
    // Keep sandbox_id NULL: queue orphan cleanup must not discard this host
    // cleanup request merely because the guest is already tombstoned.
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: commandOp, payload: recoveryPayload }, tx);
    const [updated] = await tx.update(juicefsVolumeOperations).set({ state: 'dispatched', commandId,
      manualRequiredAt: null, manualResolution: null, completedAt: null, error: null, updatedAt: new Date(), attempt: operation.attempt + 1 })
      .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, operation.state))).returning();
    if (!updated) return refuse('juicefs_operation_fence_changed', 'operation changed during recovery admission');
    if (attachment) {
      const applied = await tx.update(volumeAttachments).set({ state: deletedCheckpointWriter || deletedDetach ? 'detached' : checkpointResume ? 'attached' : 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() })
        .where(and(eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.attachEpoch, attachment.attachEpoch),
          eq(volumeAttachments.hostId, host.id), deletedCheckpointWriter || deletedDetach ? sql`${volumeAttachments.detachedAt} IS NOT NULL` : isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
      if (applied.length !== 1) return refuse('juicefs_operation_fence_changed', 'attachment changed during recovery admission');
    }
    if (checkpointResume) {
      await tx.update(juicefsVolumeOperations).set({ state: 'pending', manualRequiredAt: null,
        manualResolution: null, error: null, updatedAt: new Date() }).where(and(
        eq(juicefsVolumeOperations.id, expected.checkpointLeaseId as string), eq(juicefsVolumeOperations.kind, 'checkpoint'),
        eq(juicefsVolumeOperations.orgId, operation.orgId), eq(juicefsVolumeOperations.volumeId, volume.id),
        eq(juicefsVolumeOperations.state, 'uncertain'), isNull(juicefsVolumeOperations.commandId),
        sql`${juicefsVolumeOperations.result}->>'checkpointCloneOutcome' IN ('failed', 'succeeded')`,
      ));
    }
    return { operation: updated, hostId: host.id, replayed: false };
  });
}

/** An explicit repeated cancellation also resumes its own interrupted resume
 * children, retaining their host-side ResumeOperationID. Never mint a second
 * resume mutation against a checkpoint barrier already owned by the first. */
export async function resumeManualCheckpointCancellation(checkpointId: string): Promise<void> {
  const children = await db.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
    .where(and(eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.state, 'uncertain'),
      sql`${juicefsVolumeOperations.manualRequiredAt} IS NOT NULL`,
      sql`${juicefsVolumeOperations.expected}->>'checkpointStage' = 'resume'`,
      sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${checkpointId}`)).limit(50);
  for (const child of children) {
    const recovered = await resumeJuicefsOperation(child.id);
    if (!recovered.replayed) wakeHost(recovered.hostId);
  }
}

/** Sandbox deletion already requested host cleanup. Continue only synthetic
 * orphan-detach records that have never been dispatched; a real manual host
 * receipt still requires the explicit operator path above. */
export async function dispatchDeletedSandboxJuicefsDetaches(limit = 20): Promise<number> {
  const candidates = await db.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
    .innerJoin(volumeAttachments, eq(volumeAttachments.id, juicefsVolumeOperations.attachmentId))
    .innerJoin(sandboxes, eq(sandboxes.id, volumeAttachments.sandboxId))
    .where(and(eq(juicefsVolumeOperations.kind, 'detach'), eq(juicefsVolumeOperations.state, 'uncertain'),
      isNull(juicefsVolumeOperations.commandId), isNull(volumeAttachments.detachedAt), isNull(volumeAttachments.checkpointLeaseId),
      sql`${sandboxes.deletedAt} IS NOT NULL`,
      sql`${juicefsVolumeOperations.expected}->>'reason' = 'sandbox_deleted_without_detach'`))
    .orderBy(juicefsVolumeOperations.updatedAt).limit(Math.max(0, Math.min(limit, 50)));
  let dispatched = 0;
  for (const candidate of candidates) {
    try {
      const recovered = await resumeJuicefsOperation(candidate.id);
      if (!recovered.replayed) { dispatched++; wakeHost(recovered.hostId); }
    } catch (error) {
      if (!(error instanceof JuicefsOperationRecoveryError)) throw error;
      // A checkpoint, uncertain original detach, or unavailable original host
      // still owns the fence. Keep the visible record for its next safe pass.
    }
  }
  return dispatched;
}
