import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsHostEnrollments, juicefsVolumeOperations, sandboxes, volumeAttachments, volumeSnapshots, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { juicefsRecoveryHostSqlGate, readyJuicefsConfigFingerprint } from './juicefsHostCapability';
import { JUICEFS_GIB, lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { filesystemWriterBarrier, juicefsRecoveryRoundAllowsWork } from './juicefsQuotaRecovery';
import { wakeHost } from './commandWake';
import { ulid } from 'ulid';
import { canonicalJson, sha256hex } from './idempotency';
import { juicefsHostStageOperationId } from './juicefsVolumeOperations';

/** Resume the one historical checkpoint barrier whose CP rows were already
 * tombstoned by an older delete path. This is intentionally separate from the
 * live checkpoint dispatcher: it never reopens or publishes the failed parent.
 */
export async function resumeHistoricalDeletedCheckpoint(checkpointId: string) {
  return db.transaction(async (tx) => {
    // Find only the immutable org identity first, then take the same org ->
    // volume -> attachment -> operation order as normal recovery.  Taking the
    // parent row lock before the advisory org lock inverts that order against
    // checkpoint completion.
    const [candidate] = await tx.select({ orgId: juicefsVolumeOperations.orgId }).from(juicefsVolumeOperations)
      .where(eq(juicefsVolumeOperations.id, checkpointId)).limit(1);
    if (candidate) await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
    const [parent] = await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.id, checkpointId), eq(juicefsVolumeOperations.kind, 'checkpoint'),
      eq(juicefsVolumeOperations.state, 'failed'), isNull(juicefsVolumeOperations.commandId),
      sql`${juicefsVolumeOperations.manualResolution} = 'attachment_transport'`,
    )).limit(1).for('update');
    const expected = (parent?.expected ?? {}) as Record<string, unknown>;
    const [volume] = parent?.volumeId ? await tx.select().from(volumes).where(and(eq(volumes.id, parent.volumeId), eq(volumes.orgId, parent.orgId), eq(volumes.driver, 'juicefs'), sql`${volumes.deletedAt} IS NOT NULL`)).limit(1).for('update') : [];
    const [snapshot] = parent?.snapshotId && volume ? await tx.select().from(volumeSnapshots).where(and(
      eq(volumeSnapshots.id, parent.snapshotId), eq(volumeSnapshots.orgId, parent.orgId),
      eq(volumeSnapshots.volumeId, volume.id), eq(volumeSnapshots.driver, 'juicefs'),
      sql`${volumeSnapshots.deletedAt} IS NOT NULL`,
    )).limit(1).for('update') : [];
    const fingerprint = await readyJuicefsConfigFingerprint();
    if (!parent || !volume || !snapshot || !fingerprint || volume.storageConfigFingerprint !== fingerprint
      || expected.volumeId !== volume.id || expected.volumeGeneration !== volume.generation
      || expected.sourceGeneration !== snapshot.sourceGeneration) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'historical checkpoint tombstones no longer match');
    }
    // A newer checkpoint publication belongs to a distinct volume lineage.
    // Tombstoning clears the mutable current-operation pointers, so prove that
    // no later successful publication replaced this failed parent instead of
    // trying to resurrect its cleared pointer.
    const [newerPublication] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'checkpoint'), eq(juicefsVolumeOperations.volumeId, volume.id),
      sql`${juicefsVolumeOperations.createdAt} > ${parent.createdAt.toISOString()}`,
      sql`(${juicefsVolumeOperations.state} = 'succeeded' OR ${juicefsVolumeOperations.result}->>'checkpointCloneOutcome' = 'succeeded')`,
    )).limit(1).for('update');
    if (newerPublication) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'a newer checkpoint publication owns this deleted volume lineage');
    }
    const children = await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.volumeId, volume.id),
      eq(juicefsVolumeOperations.orgId, parent.orgId),
      sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${parent.id}`,
      sql`${juicefsVolumeOperations.expected}->>'checkpointStage' = 'quiesce'`,
      eq(juicefsVolumeOperations.manualResolution, 'attachment_transport'),
    )).orderBy(juicefsVolumeOperations.createdAt).limit(2).for('update');
    const child = children.length === 1 ? children[0] : undefined;
    const [attachment] = child?.attachmentId ? await tx.select().from(volumeAttachments).where(and(
      eq(volumeAttachments.id, child.attachmentId), eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.hostId, child.hostId!),
      eq(volumeAttachments.attachEpoch, Number((child.expected as Record<string, unknown>)?.attachEpoch)),
      sql`${volumeAttachments.detachedAt} IS NOT NULL`, eq(volumeAttachments.state, 'detached'), isNull(volumeAttachments.quotaRepairLeaseId),
    )).limit(1).for('update') : [];
    const childExpected = (child?.expected ?? {}) as Record<string, unknown>;
    // Legacy quiesce rows predate namespaceFingerprint. Its complete absence
    // is compatible only because the authenticated status receipt and current
    // ready bootstrap/volume binding below independently prove this namespace.
    // Any present value remains an exact, fail-closed equality fence.
    const childFingerprintAbsent = !Object.hasOwn(childExpected, 'namespaceFingerprint');
    if (!child || !attachment || !child.hostId || !child.commandId
      || childExpected.volumeId !== volume.id || childExpected.attachmentId !== attachment.id
      || childExpected.sandboxId !== attachment.sandboxId || childExpected.mountPath !== attachment.mountPath
      || childExpected.subpath !== attachment.subpath || childExpected.mode !== attachment.mode
      || String(childExpected.quotaBytes) !== String(volume.sizeGb * JUICEFS_GIB)
      || String(childExpected.inodeQuota) !== String(volume.inodeQuota)
      || String(childExpected.volumeGeneration) !== String(volume.generation)
      || String(childExpected.attachEpoch) !== String(attachment.attachEpoch)
      || childExpected.checkpointLeaseId !== parent.id || childExpected.checkpointStage !== 'quiesce'
      || (!childFingerprintAbsent && childExpected.namespaceFingerprint !== fingerprint)) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'original checkpoint child, detached lease, or host is unavailable');
    }
    // This narrow retained branch must be established from the current
    // failed-start guest before interpreting an old status projection. Only
    // that historical shape lacked two fields which the host's durable receipt
    // still proves independently; deleted-guest recovery remains strict.
    const [guest] = attachment ? await tx.select().from(sandboxes).where(and(
      eq(sandboxes.id, attachment.sandboxId), eq(sandboxes.orgId, parent.orgId), isNull(sandboxes.deletedAt),
    )).limit(1).for('update') : [];
    const retainedCancellation = guest?.state === 'failed-start';
    if (guest && !retainedCancellation) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'retained checkpoint cancellation requires its original failed-start sandbox');
    }
    const [oldCommand] = await tx.select().from(hostCommands).where(and(eq(hostCommands.id, child.commandId), eq(hostCommands.hostId, child.hostId))).limit(1);
    const oldResult = (oldCommand?.result ?? {}) as Record<string, unknown>;
    const legacyStatusOmittedAttachEpoch = retainedCancellation && !Object.hasOwn(oldResult, 'attachEpoch');
    const legacyStatusOmittedCheckpointLease = retainedCancellation && !Object.hasOwn(oldResult, 'checkpointLeaseId');
    const exactOldAttachEpoch = legacyStatusOmittedAttachEpoch
      || (typeof oldResult.attachEpoch === 'number' && Number.isSafeInteger(oldResult.attachEpoch) && oldResult.attachEpoch === attachment.attachEpoch)
      || (typeof oldResult.attachEpoch === 'string' && oldResult.attachEpoch === String(attachment.attachEpoch));
    if (!oldCommand || oldCommand.status !== 'done' || oldCommand.op !== 'volume.juicefs_status'
      || (oldCommand.payload as Record<string, unknown>)?.operationId !== child.id
      || oldResult.operationId !== child.id || oldResult.commandOp !== 'volume.juicefs_checkpoint_quiesce'
      || oldResult.state !== 'manual_required' || oldResult.resolution !== 'attachment_transport'
      || oldResult.organizationId !== parent.orgId || oldResult.volumeId !== volume.id || oldResult.attachmentId !== attachment.id
      || String(oldResult.volumeGeneration) !== String(volume.generation) || !exactOldAttachEpoch
      || oldResult.namespaceFingerprint !== fingerprint || (!legacyStatusOmittedCheckpointLease && oldResult.checkpointLeaseId !== parent.id)
      // A status receipt for the original quiesce deliberately has no resume
      // child identity.  A non-null value is evidence for a later resume and
      // must never be accepted as this historical barrier.
      || oldResult.quiesceOperationId != null) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'original checkpoint child receipt identity changed');
    }
    const [existingRetained] = retainedCancellation ? await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.volumeId, volume.id),
      sql`${juicefsVolumeOperations.expected}->>'checkpointStage' = 'resume'`,
      sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${parent.id}`,
      sql`${juicefsVolumeOperations.expected}->>'quiesceOperationId' = ${child.id}`,
      sql`${juicefsVolumeOperations.expected}->>'retainedCheckpointCancellation' = 'true'`,
    )).limit(1).for('update') : [];
    const existingRetainedExpected = (existingRetained?.expected ?? {}) as Record<string, unknown>;
    const storedDetachOperationId = typeof existingRetainedExpected.displacedDetachOperationId === 'string' ? existingRetainedExpected.displacedDetachOperationId : null;
    const storedDetachCommandId = typeof existingRetainedExpected.displacedDetachCommandId === 'string' ? existingRetainedExpected.displacedDetachCommandId : null;
    if (retainedCancellation && Boolean(storedDetachOperationId) !== Boolean(storedDetachCommandId)) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'retained checkpoint cancellation has incomplete persisted detach identity');
    }
    const displacedDetaches = retainedCancellation && !storedDetachOperationId ? await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'detach'), eq(juicefsVolumeOperations.orgId, parent.orgId),
      eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.attachmentId, attachment!.id),
      eq(juicefsVolumeOperations.hostId, child!.hostId!), eq(juicefsVolumeOperations.commandId, attachment!.operationCommandId!),
      sql`${juicefsVolumeOperations.expected}->>'sandboxId' = ${attachment!.sandboxId}`,
      sql`${juicefsVolumeOperations.expected}->>'mountPath' = ${attachment!.mountPath}`,
      sql`${juicefsVolumeOperations.expected}->>'attachmentId' = ${attachment!.id}`,
      sql`${juicefsVolumeOperations.expected}->>'volumeGeneration' = ${String(volume.generation)}`,
      sql`${juicefsVolumeOperations.expected}->>'attachEpoch' = ${String(attachment!.attachEpoch)}`,
    )).limit(2).for('update') : [];
    const displacedDetach = displacedDetaches.length === 1 ? displacedDetaches[0] : undefined;
    const displacedDetachOperationId = storedDetachOperationId ?? displacedDetach?.id;
    const displacedDetachCommandId = storedDetachCommandId ?? displacedDetach?.commandId;
    if (retainedCancellation && (displacedDetaches.length > 1 || !displacedDetachOperationId || !displacedDetachCommandId
      || (!existingRetained && attachment!.operationCommandId !== displacedDetachCommandId))) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'retained checkpoint cancellation lacks its original detach pointer');
    }
    const [verifiedDisplacedDetach] = retainedCancellation ? await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.id, displacedDetachOperationId!), eq(juicefsVolumeOperations.commandId, displacedDetachCommandId!),
      eq(juicefsVolumeOperations.kind, 'detach'), eq(juicefsVolumeOperations.orgId, parent.orgId),
      eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.attachmentId, attachment!.id), eq(juicefsVolumeOperations.hostId, child!.hostId!),
      sql`${juicefsVolumeOperations.expected}->>'sandboxId' = ${attachment!.sandboxId}`,
      sql`${juicefsVolumeOperations.expected}->>'mountPath' = ${attachment!.mountPath}`,
      sql`${juicefsVolumeOperations.expected}->>'attachmentId' = ${attachment!.id}`,
      sql`${juicefsVolumeOperations.expected}->>'volumeGeneration' = ${String(volume.generation)}`,
      sql`${juicefsVolumeOperations.expected}->>'attachEpoch' = ${String(attachment!.attachEpoch)}`,
    )).limit(1).for('update') : [];
    if (retainedCancellation && !verifiedDisplacedDetach) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'retained checkpoint cancellation displaced detach identity changed');
    }
    const [existing] = await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.volumeId, volume.id),
      sql`${juicefsVolumeOperations.expected}->>'checkpointStage' = 'resume'`,
      sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${parent.id}`,
      sql`${juicefsVolumeOperations.expected}->>'quiesceOperationId' = ${child.id}`,
    )).limit(1).for('update');
    const existingExpected = (existing?.expected ?? {}) as Record<string, unknown>;
    if (existing && (existing.orgId !== parent.orgId || existing.attachmentId !== attachment.id || existing.hostId !== child.hostId
      || (!retainedCancellation && existingExpected.historicalDeletedCheckpoint !== true)
      || (retainedCancellation && (existingExpected.retainedCheckpointCancellation !== true
        || existingExpected.displacedDetachOperationId !== displacedDetachOperationId || existingExpected.displacedDetachCommandId !== displacedDetachCommandId))
      || existingExpected.volumeId !== volume.id
      || existingExpected.attachmentId !== attachment.id || existingExpected.sandboxId !== attachment.sandboxId
      || existingExpected.mountPath !== attachment.mountPath || existingExpected.subpath !== attachment.subpath
      || existingExpected.mode !== attachment.mode || String(existingExpected.quotaBytes) !== String(volume.sizeGb * JUICEFS_GIB)
      || String(existingExpected.inodeQuota) !== String(volume.inodeQuota) || String(existingExpected.volumeGeneration) !== String(volume.generation)
      || String(existingExpected.attachEpoch) !== String(attachment.attachEpoch) || existingExpected.namespaceFingerprint !== fingerprint)) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'historical checkpoint resume identity changed');
    }
    // A completed historical resume cleared the exact old lease. Return that
    // durable child before checking dispatch-only lease/host availability.
    if (existing?.commandId) {
      if (retainedCancellation) {
        const completed = existing.state === 'succeeded' && !attachment.checkpointLeaseId && attachment.operationCommandId === displacedDetachCommandId;
        if (!completed && attachment.operationCommandId !== existing.commandId) {
          throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'retained checkpoint cancellation child pointer changed');
        }
      }
      return { operationId: existing.id, commandId: existing.commandId, hostId: existing.hostId!, replayed: true };
    }
    const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, child.hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`, juicefsRecoveryHostSqlGate(fingerprint))).limit(1).for('update');
    if (!host || attachment.checkpointLeaseId !== parent.id) {
      throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'original checkpoint detached lease or host is unavailable');
    }
    if (!retainedCancellation && attachment.operationCommandId && attachment.operationCommandId !== child.commandId) {
      const [newerCommand] = await tx.select({ status: hostCommands.status }).from(hostCommands).where(eq(hostCommands.id, attachment.operationCommandId)).limit(1);
      if (!newerCommand || newerCommand.status !== 'failed') throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'a newer attachment command still owns the lease');
    }
    const resumeId = existing?.id ?? `jfop_${ulid()}`;
    const resumePayload = { attachmentId: attachment.id, volumeId: volume.id, sandboxId: attachment.sandboxId, mountPath: attachment.mountPath,
      subpath: attachment.subpath, mode: attachment.mode, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
      volumeGeneration: volume.generation, attachEpoch: attachment.attachEpoch, checkpointLeaseId: parent.id, quiesceOperationId: child.id,
      namespaceFingerprint: volume.storageConfigFingerprint, organizationId: volume.orgId, operationId: resumeId,
      ...(retainedCancellation ? { retainedCheckpointCancellation: true, displacedDetachOperationId, displacedDetachCommandId }
        : { historicalDeletedCheckpoint: true }) };
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_checkpoint_resume', payload: resumePayload }, tx);
    if (existing) await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: existing.attempt + 1, error: null, updatedAt: new Date() }).where(and(eq(juicefsVolumeOperations.id, existing.id), isNull(juicefsVolumeOperations.commandId)));
    else await tx.insert(juicefsVolumeOperations).values({ id: resumeId, orgId: parent.orgId, volumeId: volume.id, attachmentId: attachment.id, hostId: host.id,
      kind: 'quiesce', idempotencyKey: `historical-checkpoint-resume:${parent.id}:${attachment.id}:${attachment.attachEpoch}`, requestHash: sha256hex(canonicalJson(resumePayload)),
      expected: { ...resumePayload, checkpointStage: 'resume' }, state: 'dispatched', commandId, attempt: 1 });
    const attached = await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() }).where(and(
      eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.checkpointLeaseId, parent.id), eq(volumeAttachments.state, 'detached'),
      retainedCancellation ? eq(volumeAttachments.operationCommandId, displacedDetachCommandId!) : sql`true`,
    )).returning({ id: volumeAttachments.id });
    if (attached.length !== 1) throw new JuicefsOperationRecoveryError('juicefs_historical_checkpoint_not_admitted', 'retained checkpoint cancellation detach pointer changed during admission');
    return { operationId: resumeId, commandId, hostId: host.id, replayed: false };
  }).then(result => { wakeHost(result.hostId); return result; });
}

export class JuicefsOperationRecoveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Re-run only an original conservative-init receipt which failed before its
 * deterministic local recovery journal was written. This acquires the global
 * epoch before the org/volume locks, matching the normal quota dispatcher. */
async function resumeConservativeJuicefsInit(operationId: string) {
  const refuse = (code: string, message: string): never => { throw new JuicefsOperationRecoveryError(code, message); };
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return refuse('juicefs_storage_mismatch', 'JuiceFS storage configuration is unavailable');
  return db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, 'development')).limit(1).for('update');
    if (!epoch || !epoch.rootsFencedAt || !['quiescing', 'repairing', 'reattaching', 'manual_required'].includes(epoch.state)
      || !(await juicefsRecoveryRoundAllowsWork(tx, epoch))) {
      return refuse('juicefs_operation_fence_changed', 'the active filesystem recovery epoch is not eligible');
    }
    const [identity] = await tx.select({ orgId: juicefsVolumeOperations.orgId, volumeId: juicefsVolumeOperations.volumeId }).from(juicefsVolumeOperations)
      .where(eq(juicefsVolumeOperations.id, operationId)).limit(1);
    if (!identity) return refuse('juicefs_operation_not_found', 'operation not found');
    await lockJuicefsVolumeOrgInTransaction(tx, identity.orgId);
    const [volume] = identity.volumeId ? await tx.select().from(volumes).where(and(
      eq(volumes.id, identity.volumeId), eq(volumes.orgId, identity.orgId), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
    )).limit(1).for('update') : [];
    const [operation] = await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.id, operationId), eq(juicefsVolumeOperations.orgId, identity.orgId),
      eq(juicefsVolumeOperations.kind, 'quota_repair'),
    )).limit(1).for('update');
    const expected = (operation?.expected ?? {}) as Record<string, unknown>;
    const [command] = operation?.commandId ? await tx.select().from(hostCommands)
      .where(eq(hostCommands.id, operation.commandId)).limit(1).for('update') : [];
    const payload = (command?.payload ?? {}) as Record<string, unknown>;
    const initOperationId = operation ? juicefsHostStageOperationId(operation.id, 'conservative-init') : '';
    const repairOperationId = operation ? juicefsHostStageOperationId(operation.id, 'repair') : '';
    const ackOperationId = operation ? juicefsHostStageOperationId(operation.id, 'ack') : '';
    const originalFailedInit = command?.status === 'failed' && command.op === 'volume.juicefs_root_recovery_conservative_init'
      && payload.operationId === initOperationId;
    const lostRetry = command?.status === 'failed' && command.op === 'volume.juicefs_status'
      && payload.operationId === initOperationId && payload.retryConservativeInit === true && payload.resumeManual === true;
    const initialized = (operation?.result as Record<string, unknown> | null)?.conservativeInit === true
      && (operation?.result as Record<string, unknown> | null)?.incidentId === epoch.incidentId
      && (operation?.result as Record<string, unknown> | null)?.quotaRepairLeaseId === epoch.leaseId;
    const repairReceipt = command?.op === 'volume.juicefs_quota_repair' && command.status === 'done'
      && payload.operationId === repairOperationId;
    const repairStatusRetry = command?.op === 'volume.juicefs_status' && command.status === 'failed'
      && payload.operationId === repairOperationId && payload.retryConservativeRepair === true && payload.resumeManual === true;
    const ackReceipt = command?.op === 'volume.juicefs_quota_repair_ack' && command.status === 'done'
      && payload.operationId === ackOperationId;
    const ackStatusRetry = command?.op === 'volume.juicefs_status' && command.status === 'failed'
      && payload.operationId === ackOperationId && payload.retryConservativeAck === true && payload.resumeManual === true;
    const retryInit = originalFailedInit || lostRetry;
    const retryRepair = repairReceipt || repairStatusRetry;
    const retryAck = ackReceipt || ackStatusRetry;
    const queueRepair = initialized && operation?.state === 'pending' && epoch.state === 'manual_required';
    if (!operation || !volume || operation.volumeId !== volume.id || (!command && !queueRepair) || (!retryInit && !retryRepair && !retryAck && !queueRepair) || (command && command.hostId !== operation.hostId)
      || (!queueRepair && operation.manualResolution !== 'namespace_mutation')
      || (queueRepair && epoch.manualResolution !== 'namespace_mutation')
      || expected.conservative !== true || expected.organizationId !== operation.orgId || expected.volumeId !== volume.id
      || expected.namespaceFingerprint !== fingerprint || String(expected.volumeGeneration) !== String(volume.generation)
      || expected.quotaBytes !== volume.sizeGb * JUICEFS_GIB || expected.inodeQuota !== volume.inodeQuota
      || expected.quotaRepairIncidentId !== epoch.incidentId || expected.quotaRepairLeaseId !== epoch.leaseId
      || expected.sourceHostId !== epoch.sourceHostId || expected.previousRootGeneration !== epoch.previousRootGeneration
      || expected.rootGeneration !== epoch.rootGeneration || expected.agentGeneration !== epoch.agentGeneration
      || operation.hostId !== epoch.sourceHostId || volume.storageConfigFingerprint !== fingerprint
      || !volume.writeLocked || volume.juicefsQuotaRecoveryState !== (queueRepair ? 'quiescing' : 'manual_required')
      || volume.juicefsQuotaRecoveryOperationId !== operation.id || volume.juicefsQuotaRecoveryIncidentId !== epoch.incidentId
      || volume.juicefsQuotaRecoveryLeaseId !== epoch.leaseId || volume.juicefsQuotaRecoveryHostId !== epoch.sourceHostId
      || volume.snapshottingAt) {
      return refuse('juicefs_operation_fence_changed', 'the original conservative recovery fence no longer matches');
    }
    const commonPayload = payload.organizationId === operation.orgId && payload.volumeId === volume.id
      && payload.namespaceFingerprint === fingerprint && String(payload.volumeGeneration) === String(volume.generation)
      && payload.quotaBytes === volume.sizeGb * JUICEFS_GIB && payload.inodeQuota === volume.inodeQuota
      && payload.quotaRepairLeaseId === epoch.leaseId;
    const exactPayload = queueRepair || (retryInit
      ? commonPayload && payload.incidentId === epoch.incidentId
        && payload.previousRootGeneration === epoch.previousRootGeneration && payload.rootGeneration === epoch.rootGeneration
        && payload.agentGeneration === epoch.agentGeneration
      : commonPayload && payload.quotaRepairIncidentId === epoch.incidentId);
    if (!exactPayload) return refuse('juicefs_operation_fence_changed', 'the original conservative-init receipt identity changed');
    if (queueRepair) {
      if ((await filesystemWriterBarrier(tx, epoch.incidentId)) !== 'clear') {
        return refuse('juicefs_operation_fence_changed', 'the filesystem writer barrier is not clear for conservative repair');
      }
    }
    const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(eq(hosts.id, epoch.sourceHostId), eq(hosts.state, 'ready'),
      sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`, juicefsRecoveryHostSqlGate(fingerprint))).limit(1).for('update');
    if (!host) return refuse('juicefs_host_incompatible', 'the original recovery host must be fresh and enrolled');
    if (queueRepair) {
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_quota_repair', payload: {
        operationId: repairOperationId, volumeId: volume.id, organizationId: operation.orgId, volumeGeneration: volume.generation,
        quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, namespaceFingerprint: fingerprint,
        quotaRepairLeaseId: epoch.leaseId, quotaRepairIncidentId: epoch.incidentId,
      } }, tx);
      const [claimed] = await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'repairing' }).where(and(
        eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryState, 'quiescing'), eq(volumes.juicefsQuotaRecoveryOperationId, operation.id),
        eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId), eq(volumes.juicefsQuotaRecoveryLeaseId, epoch.leaseId),
      )).returning({ id: volumes.id });
      const [updated] = claimed ? await tx.update(juicefsVolumeOperations).set({ state: 'dispatched', commandId, error: null, updatedAt: new Date(), attempt: operation.attempt + 1 })
        .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId))).returning() : [];
      if (!updated) return refuse('juicefs_operation_fence_changed', 'conservative repair changed during manual admission');
      return { operation: updated, hostId: host.id, replayed: false };
    }
    const retryPayload = retryInit
      ? { operationId: initOperationId, kind: 'root_recovery_conservative_init', resumeManual: true, retryConservativeInit: true,
      organizationId: operation.orgId, volumeId: volume.id, volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
      quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, quotaRepairLeaseId: epoch.leaseId,
      incidentId: epoch.incidentId, previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration, agentGeneration: epoch.agentGeneration }
      : retryRepair
        ? { operationId: repairOperationId, kind: 'quota_repair', resumeManual: true, retryConservativeRepair: true,
          organizationId: operation.orgId, volumeId: volume.id, volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
          quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, quotaRepairLeaseId: epoch.leaseId,
          quotaRepairIncidentId: epoch.incidentId }
        : { operationId: ackOperationId, kind: 'quota_repair', resumeManual: true, retryConservativeAck: true,
          organizationId: operation.orgId, volumeId: volume.id, volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
          quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, quotaRepairLeaseId: epoch.leaseId,
          quotaRepairIncidentId: epoch.incidentId };
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_status', payload: retryPayload }, tx);
    const [updated] = await tx.update(juicefsVolumeOperations).set({ state: 'dispatched', commandId,
      manualRequiredAt: null, manualResolution: null, completedAt: null, error: null, updatedAt: new Date(), attempt: operation.attempt + 1 })
      .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'uncertain'),
        sql`${juicefsVolumeOperations.manualRequiredAt} IS NOT NULL`)).returning();
    if (!updated) return refuse('juicefs_operation_fence_changed', 'conservative recovery changed during retry admission');
    return { operation: updated, hostId: host.id, replayed: false };
  });
}

/** Re-drive one retained Development join owner without changing its
 * enrollment operation id. Membership is not completion: only the original
 * host command's exact UUID/fingerprint payload may be replayed. The host
 * remains responsible for the non-formatting join and authenticated receipt. */
export async function resumeJuicefsHostJoin(hostId: string, operationId: string) {
  return db.transaction(async (tx) => {
    const [bootstrap] = await tx.select().from(juicefsFilesystemBootstraps)
      .where(eq(juicefsFilesystemBootstraps.namespace, 'development')).limit(1);
    const [enrollment] = await tx.select().from(juicefsHostEnrollments).where(and(
      eq(juicefsHostEnrollments.namespace, 'development'), eq(juicefsHostEnrollments.hostId, hostId),
      eq(juicefsHostEnrollments.operationId, operationId),
    )).limit(1).for('update');
    const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, hostId), eq(hosts.state, 'ready'),
      sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`)).limit(1).for('update');
    const refuse = (code: string, message: string): never => { throw new JuicefsOperationRecoveryError(code, message); };
    if (!bootstrap || bootstrap.state !== 'ready' || !bootstrap.filesystemUuid || !bootstrap.bootstrapConfigFingerprint || !bootstrap.configFingerprint || !bootstrap.storageIdentityHash || !enrollment || !host) {
      return refuse('juicefs_join_recovery_not_admitted', 'exact Development bootstrap, enrollment, and fresh host are required');
    }
    // The original host's local journal and fresh physical readback are the
    // recovery authority. CP must not invent a local root incident from the
    // global recovery lease: a fenced or recovering host rejects this payload.
    const recovery = { retainedOwner: true };
    const rows = await tx.select().from(hostCommands).where(and(eq(hostCommands.hostId, hostId), eq(hostCommands.op, 'volume.juicefs_join'), sql`${hostCommands.payload}->>'operationId' = ${operationId}`)).orderBy(hostCommands.createdAt, hostCommands.id).for('update');
    // Older CPs emitted repeated retryable rows for the same stable join
    // operation. Their count is not authority. Retain the first exact tuple
    // as the deterministic owner, but refuse any divergent tuple or any live
    // sibling rather than creating a concurrent recovery dispatch.
    const original = rows[0];
    const payload = (original?.payload ?? {}) as Record<string, unknown>;
    const requestedPayload = { operationId, filesystemUuid: bootstrap.filesystemUuid,
      bootstrapFingerprint: bootstrap.bootstrapConfigFingerprint, configFingerprint: bootstrap.configFingerprint,
      recovery };
    const originalPayload = { operationId, filesystemUuid: bootstrap.filesystemUuid,
      bootstrapFingerprint: bootstrap.bootstrapConfigFingerprint, configFingerprint: bootstrap.configFingerprint };
    const sameBaseTuple = (row: typeof hostCommands.$inferSelect) => {
      const candidate = (row.payload ?? {}) as Record<string, unknown>;
      return canonicalJson(candidate) === canonicalJson(originalPayload)
        || canonicalJson(candidate) === canonicalJson(requestedPayload);
    };
    const priorRecovery = payload.recovery;
    const priorRecoveryMatches = canonicalJson(priorRecovery) === canonicalJson(recovery);
    if (!original || !rows.every(sameBaseTuple)
      || payload.filesystemUuid !== bootstrap.filesystemUuid
      || payload.bootstrapFingerprint !== bootstrap.bootstrapConfigFingerprint
      || payload.configFingerprint !== bootstrap.configFingerprint
      || (canonicalJson(payload) !== canonicalJson(originalPayload) && (!priorRecoveryMatches || canonicalJson(payload) !== canonicalJson(requestedPayload)))) {
      return refuse('juicefs_join_recovery_identity_changed', 'retained join command lineage or bootstrap identity is ambiguous');
    }
    const active = rows.filter(row => ['pending', 'in_progress'].includes(row.status));
    if (active.length) {
      if (active.length === 1 && active[0]!.id === original.id && enrollment.state === 'dispatched'
        && enrollment.commandId === original.id && priorRecoveryMatches) {
        return { hostId, operationId, commandId: original.id, replayed: true };
      }
      return refuse('juicefs_join_recovery_changed', 'an exact retained join command is already active');
    }
    const completedResult = (original.result ?? {}) as Record<string, unknown>;
    if (original.status === 'done') {
      // A lost CP response after host completion must return the same durable
      // command, never re-arm a completed join. Enrollment alone is not proof:
      // require the host's exact non-secret identity readback as well.
      if (enrollment.state === 'succeeded' && enrollment.commandId === original.id
        && completedResult.filesystemUuid === bootstrap.filesystemUuid
        && completedResult.bootstrapConfigFingerprint === bootstrap.bootstrapConfigFingerprint
        && completedResult.configFingerprint === bootstrap.configFingerprint) {
        return { hostId, operationId, commandId: original.id, replayed: true, completed: true };
      }
      return refuse('juicefs_join_recovery_changed', 'completed retained join receipt or enrollment identity changed');
    }
    if (!['retryable', 'failed'].includes(original.status)) return refuse('juicefs_join_recovery_not_admitted', 'the original join receipt is not retryable');
    const [rearmed] = await tx.update(hostCommands).set({ status: 'pending', pickedAt: null, ackedAt: null, finishedAt: null,
      result: null, errorMessage: null, attempts: original.attempts + 1, payload: requestedPayload })
      .where(and(eq(hostCommands.id, original.id), eq(hostCommands.status, original.status))).returning({ id: hostCommands.id });
    if (!rearmed) return refuse('juicefs_join_recovery_changed', 'original join receipt changed during recovery admission');
    const [updated] = await tx.update(juicefsHostEnrollments).set({ state: 'dispatched', commandId: original.id, attempt: enrollment.attempt + 1, error: null, updatedAt: new Date() })
      .where(and(eq(juicefsHostEnrollments.namespace, 'development'), eq(juicefsHostEnrollments.hostId, hostId), eq(juicefsHostEnrollments.operationId, operationId), eq(juicefsHostEnrollments.state, enrollment.state))).returning();
    if (!updated) return refuse('juicefs_join_recovery_changed', 'enrollment changed during recovery admission');
    return { hostId, operationId, commandId: original.id, replayed: false };
  }).then(result => { wakeHost(result.hostId); return result; });
}

/**
 * Re-drive the original sandbox.delete receipt after a lost/failed host
 * delivery.  This is deliberately not a new destructive admission: the
 * tombstone, host, and command identity are the authority, and the same queue
 * row (therefore the same host-side idempotency key) is returned on replay.
 */
export async function retryDeletedSandboxCleanup(sandboxId: string) {
  return db.transaction(async (tx) => {
    const [sandbox] = await tx.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1).for('update');
    const refuse = (code: string, message: string): never => { throw new JuicefsOperationRecoveryError(code, message); };
    if (!sandbox) return refuse('sandbox_not_found', 'sandbox not found');
    if (!sandbox.deletedAt || !['stopping', 'deleted'].includes(sandbox.state) || !sandbox.hostId) {
      return refuse('sandbox_cleanup_not_admitted', 'only a deleted sandbox with its original host can be retried');
    }
    const [owner] = await tx.select().from(hostCommands).where(and(
      eq(hostCommands.sandboxId, sandbox.id), eq(hostCommands.hostId, sandbox.hostId), eq(hostCommands.op, 'sandbox.delete'),
      sql`${hostCommands.payload}->>'sandboxId' = ${sandbox.id}`,
    )).orderBy(hostCommands.createdAt).limit(1).for('update');
    if (!owner) return refuse('sandbox_cleanup_owner_missing', 'the original sandbox.delete receipt is missing');
    if (owner.status === 'pending' || owner.status === 'in_progress') return { commandId: owner.id, hostId: owner.hostId, replayed: true };
    if (owner.status === 'done' && (owner.payload as Record<string, unknown>)?.recoveryRetry) {
      return { commandId: owner.id, hostId: owner.hostId, replayed: true, completed: true };
    }
    if (!['failed', 'done'].includes(owner.status)) return refuse('sandbox_cleanup_owner_invalid', 'the original cleanup receipt is not retryable');

    // A reused sandbox id or a later lifecycle command is never allowed to
    // share this destructive receipt.  Do not infer incarnation from state.
    const newer = await tx.select({ id: hostCommands.id, op: hostCommands.op }).from(hostCommands).where(and(
      eq(hostCommands.sandboxId, sandbox.id), sql`${hostCommands.createdAt} > ${owner.createdAt.toISOString()}`,
      sql`${hostCommands.op} <> 'sandbox.delete'`,
    )).limit(1);
    if (newer.length) return refuse('sandbox_cleanup_lineage_changed', 'a newer sandbox lifecycle receipt owns this id');
    const conflicting = await tx.select({ id: hostCommands.id, op: hostCommands.op }).from(hostCommands).where(and(
      eq(hostCommands.sandboxId, sandbox.id), sql`${hostCommands.status} IN ('pending', 'in_progress')`,
      sql`${hostCommands.op} <> 'sandbox.delete'`,
    )).limit(1);
    if (conflicting.length) return refuse('sandbox_cleanup_conflict', 'another host command is active for this sandbox');
    const [updated] = await tx.update(hostCommands).set({
      status: 'pending', pickedAt: null, ackedAt: null, finishedAt: null, result: null,
      errorMessage: null, attempts: owner.attempts + 1,
      // Preserve the terminal receipt: a CP-side done callback can be lost
      // before the host tombstone is observed. The host command remains the
      // durable lineage, while this nested record prevents recovery from
      // erasing the earlier result.
      payload: { ...(owner.payload as Record<string, unknown>), recoveryRetry: {
        priorStatus: owner.status, priorResult: owner.result, priorError: owner.errorMessage, requestedAt: new Date().toISOString(),
      } },
    }).where(and(eq(hostCommands.id, owner.id), eq(hostCommands.status, owner.status))).returning({ id: hostCommands.id });
    if (!updated) return refuse('sandbox_cleanup_changed', 'cleanup receipt changed during recovery admission');
    return { commandId: updated.id, hostId: owner.hostId, replayed: false };
  }).then(result => { wakeHost(result.hostId); return result; });
}

/** An operator resumes the original receipt and owning host. Minting a new
 * logical operation would bypass a started/manual receipt's ownership and
 * permit two concurrent resolutions to detach the same attachment epoch. */
/** Operator escape for a delete whose outcome can never be reconstructed.
 *
 * An unknown delete is HELD, not released: the volume stays `deleting` behind a
 * manual fence, because releasing it would re-advertise a namespace that may
 * already be destroyed. Resume then probes the host for the original receipt --
 * and when that receipt is gone for good, the probe is ambiguous every time, the
 * loop re-fences, and there is no way out at all. `abandon` refuses by design.
 *
 * Re-running the delete is the exit, and it is the SAFE direction. Delete is
 * idempotent at the namespace: already gone converges to gone, still there
 * converges to gone. Either way the outcome stops being unknown, which is the
 * only thing standing between this volume and a terminal state. What must never
 * happen -- releasing the row to `available` on no evidence -- is not what this
 * does.
 *
 * It is deliberately an explicit, audited operator action rather than something
 * the retry loop may decide: replaying a mutation is exactly what the ordinary
 * path refuses to do on its own.
 */
export async function resumeJuicefsOperation(operationId: string, options: { replayDelete?: boolean } = {}) {
  const [candidate] = await db.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, operationId)).limit(1);
  const refuse = (code: string, message: string): never => { throw new JuicefsOperationRecoveryError(code, message); };
  if (!candidate) return refuse('juicefs_operation_not_found', 'operation not found');
  if (candidate.kind === 'quota_repair' && (candidate.expected as Record<string, unknown> | null)?.conservative === true) {
    return resumeConservativeJuicefsInit(operationId);
  }
  const checkpointResume = candidate.kind === 'quiesce'
    && (candidate.expected as Record<string, unknown> | null)?.checkpointStage === 'resume';
  const quotaQuiesce = candidate.kind === 'quiesce' && !checkpointResume
    && typeof (candidate.expected as Record<string, unknown> | null)?.quotaRepairLeaseId === 'string';
  if (!['detach', 'delete', 'snapshot_delete'].includes(candidate.kind) && !checkpointResume && !quotaQuiesce) {
    return refuse('juicefs_operation_kind_unsupported', 'this operation requires its specific recovery protocol');
  }
  // A September control-plane build recorded a status lookup as succeeded
  // before it persisted the lookup result. That is not a verified success:
  // only the exact retained detach path below may recover its original
  // receipt. Every other succeeded operation remains terminal.
  const incompleteSucceededDetach = candidate.kind === 'detach' && candidate.state === 'succeeded' && candidate.result === null;
  if (candidate.state !== 'uncertain' && candidate.state !== 'failed' && candidate.state !== 'dispatched' && !incompleteSucceededDetach) {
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
    const retainedCheckpointResume = checkpointResume && expected.retainedCheckpointCancellation === true;
    const previousOperatorRequest = payload.resumeManual === true || payload.operatorRecovery === true;
    if (previousOperatorRequest && (operation.state === 'dispatched' || (operation.state === 'succeeded' && operation.result !== null))) {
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
    const historicalDeleteIntent = payload.operationId === operation.id && payload.organizationId === operation.orgId && payload.volumeId === operation.volumeId
      && payload.namespaceFingerprint === fingerprint && String(payload.volumeGeneration) === String(expected.volumeGeneration);
    // A previous CP version persisted its status command before it added the
    // redundant request tuple. The authenticated receipt remains exact, and
    // the command is still bound to the original ready host below. Optional
    // fields are checked when present; do not use this narrow compatibility
    // case for a failed mutation command.
    const historicalStatusPayloadMatches = payload.operationId === operation.id && payload.kind === 'delete'
      && (payload.organizationId === undefined || payload.organizationId === operation.orgId)
      && (payload.volumeId === undefined || payload.volumeId === operation.volumeId)
      && (payload.namespaceFingerprint === undefined || payload.namespaceFingerprint === fingerprint)
      && (payload.volumeGeneration === undefined || String(payload.volumeGeneration) === String(expected.volumeGeneration));
    const historicalManualDeleteStatus = command?.status === 'done' && command.op === 'volume.juicefs_status'
      && historicalStatusPayloadMatches && receipt.kind === 'delete' && receipt.commandOp === 'volume.juicefs_delete'
      && ((receipt.state === 'started' && receipt.result === undefined)
        || (receipt.state === 'manual_required' && (receipt.resolution === 'attachment_transport' || receipt.resolution === 'namespace_mutation') && receipt.result === undefined))
      && receipt.operationId === operation.id
      && receipt.organizationId === operation.orgId && receipt.volumeId === operation.volumeId
      && receipt.namespaceFingerprint === fingerprint && String(receipt.volumeGeneration) === String(expected.volumeGeneration);
    const historicalFailedDeleteCommand = command?.status === 'failed' && command.op === 'volume.juicefs_delete' && historicalDeleteIntent
      && Number.isSafeInteger(payload.quotaBytes) && (payload.quotaBytes as number) >= JUICEFS_GIB && (payload.quotaBytes as number) % JUICEFS_GIB === 0
      && Number.isSafeInteger(payload.inodeQuota) && (payload.inodeQuota as number) > 0;
    const historicalTombstoneDelete = operation.kind === 'delete' && (operation.state === 'failed'
      || (operation.state === 'uncertain' && Boolean(operation.manualRequiredAt) && payload.historicalTombstoneProof === true)) && Boolean(volume?.deletedAt)
      && (historicalManualDeleteStatus || historicalFailedDeleteCommand)
      && !volume?.snapshottingAt && !volume?.juicefsQuotaRecoveryLeaseId;
    // A September legacy CP path recorded the parent detach as failed after
    // its authenticated status receipt had already fenced host cleanup as
    // manual_required. Its attachment is deliberately already tombstoned: a
    // status-only retry may finish the original receipt, never reattach it.
    const exactDetachStatusReceipt = operation.kind === 'detach' && command?.status === 'done'
      && command.op === 'volume.juicefs_status' && payload.operationId === operation.id
      && receipt.kind === 'detach' && receipt.commandOp === 'volume.juicefs_detach'
      && receipt.operationId === operation.id && receipt.organizationId === operation.orgId
      && receipt.volumeId === operation.volumeId && receipt.attachmentId === operation.attachmentId
      && receipt.namespaceFingerprint === fingerprint && String(receipt.volumeGeneration) === String(expected.volumeGeneration);
    const exactManualDetachReceipt = exactDetachStatusReceipt && receipt.result === undefined
      && receipt.state === 'manual_required' && receipt.resolution === 'attachment_transport';
    const exactStartedDetachReceipt = exactDetachStatusReceipt && receipt.result === undefined && receipt.state === 'started';
    const exactFailedDetachCommand = operation.kind === 'detach' && operation.state === 'failed'
      && command?.status === 'failed' && command.op === 'volume.juicefs_detach'
      && payload.operationId === operation.id && payload.organizationId === operation.orgId
      && payload.volumeId === operation.volumeId && payload.attachmentId === operation.attachmentId
      && payload.sandboxId === expected.sandboxId && payload.mountPath === expected.mountPath
      && String(payload.volumeGeneration) === String(expected.volumeGeneration)
      && String(payload.attachEpoch) === String(expected.attachEpoch)
      && payload.namespaceFingerprint === fingerprint;
    const legacyManualDetach = exactManualDetachReceipt && (
      operation.state === 'failed'
      || (operation.state === 'uncertain' && Boolean(operation.manualRequiredAt) && payload.retainedDetachCleanup === true)
    );
    const legacyIncompleteSucceededDetach = operation.state === 'succeeded' && operation.result === null
      && (exactManualDetachReceipt || exactStartedDetachReceipt);
    const retainedDetachRecovery = legacyManualDetach || legacyIncompleteSucceededDetach || exactFailedDetachCommand;
    if (!(operation.state === 'uncertain' && operation.manualRequiredAt) && !legacyExpired && !legacyManualQuota && !retainedDetachRecovery && !historicalTombstoneDelete) {
      return refuse('juicefs_operation_not_manual', 'operation is not awaiting manual recovery');
    }
    if (!volume || volume.driver !== 'juicefs' || (!retainedDetachRecovery && !retainedCheckpointResume && !historicalTombstoneDelete && volume.deletedAt) || volume.orgId !== operation.orgId
      || volume.storageConfigFingerprint !== fingerprint || expected.volumeGeneration !== volume.generation) {
      return refuse('juicefs_operation_fence_changed', 'the original volume generation or filesystem no longer matches');
    }
    if (!operation.hostId) return refuse('juicefs_host_incompatible', 'operation has no original host');
    if (historicalTombstoneDelete) {
      const [owner] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
        .where(and(eq(juicefsVolumeOperations.volumeId, operation.volumeId!), ne(juicefsVolumeOperations.id, operation.id),
          inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']))).limit(1).for('update');
      if (owner) return refuse('juicefs_operation_fence_changed', 'another lifecycle operation owns this tombstoned volume');
    }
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
    // The operator asked to re-run the delete rather than keep probing for a
    // receipt that is not coming back. Admitted only for a delete still holding
    // its own lease on a volume still mid-delete, so this can never resurrect a
    // volume that has moved on, and never touches another kind.
    const replayDelete = options.replayDelete === true && operation.kind === 'delete';
    if (options.replayDelete === true && operation.kind !== 'delete') {
      return refuse('juicefs_operation_kind_unsupported', 'only a delete can be replayed by an operator');
    }
    const retainedCheckpointCancellation = retainedCheckpointResume;
    const deletedCheckpointWriter = checkpointResume && Boolean(attachment?.detachedAt);
    // Older sandbox.delete completion prematurely tombstoned the attachment
    // while its already-admitted detach receipt remained uncertain. Retrying
    // that exact host receipt is cleanup, not authority to revive the row.
    const historicalDeletedSandboxDetach = operation.kind === 'detach'
      && expected.reason === SANDBOX_DELETED_HISTORICAL_DETACH;
    const projectionAttachEpoch = historicalDeletedSandboxDetach ? Number(expected.projectionAttachEpoch) : Number(expected.attachEpoch);
    const projectionHostId = historicalDeletedSandboxDetach && typeof expected.projectionHostId === 'string'
      ? expected.projectionHostId : null;
    if (historicalDeletedSandboxDetach && (!Number.isSafeInteger(projectionAttachEpoch) || projectionAttachEpoch <= 0 || !projectionHostId || expected.cleanupHostId !== host.id)) {
      return refuse('juicefs_operation_fence_changed', 'historical sandbox-delete cleanup is missing its projection epoch');
    }
    const deletedDetach = operation.kind === 'detach' && Boolean(attachment?.detachedAt)
      && !retainedDetachRecovery && !historicalDeletedSandboxDetach;
    // A sandbox deleted while its attachment was still `pending` never reached
    // `attached`: it has no detachedAt and no prior command, so every branch
    // above refuses it and the fallback below refuses it too, because `pending`
    // is not an admitted live state. dispatchDeletedSandboxJuicefsDetaches
    // selects exactly this shape -- orphan reason, commandId IS NULL,
    // detachedAt IS NULL -- so the dispatcher picked these up on every tick,
    // resumeJuicefsOperation refused every one, and the refusal was swallowed
    // by that loop's bare catch. Measured on the rig: 12 attachments stuck
    // `pending` for over an hour behind deleted sandboxes, their volumes
    // permanently undeletable (409, "volume still has attachments"), with no
    // log line anywhere. The guest is gone, so unmount-if-mounted is exactly
    // the right cleanup and the only thing that frees the volume.
    //
    // The state test belongs in the DEFINITION, not only in the guard below.
    // Written as a guard alone it captured every orphan detach whose attachment
    // simply had no detachedAt yet -- an `attached` row the deleted-sandbox
    // dispatcher had just picked up, a `detaching` row already carrying its
    // original command -- and then refused each one for not being `pending`,
    // taking the ordinary path's admission away from cases that were never
    // broken. Narrowing it here means this branch adds the two states nothing
    // else admits and changes nothing about the rest.
    const orphanPendingDetach = operation.kind === 'detach'
      && expected.reason === SANDBOX_DELETED_ORPHAN_DETACH && !attachment?.detachedAt
      && !retainedDetachRecovery && !historicalDeletedSandboxDetach
      && ['pending', 'failed'].includes(attachment?.state ?? '');
    const retainedDetachCleanup = retainedDetachRecovery && Boolean(attachment?.detachedAt);
    if (retainedDetachRecovery && !retainedDetachCleanup) {
      return refuse('juicefs_operation_fence_changed', 'legacy manual detach admission requires its retained detached attachment');
    }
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
        .where(and(eq(sandboxes.id, attachment.sandboxId), eq(sandboxes.orgId, operation.orgId),
          retainedCheckpointCancellation ? isNull(sandboxes.deletedAt) : sql`${sandboxes.deletedAt} IS NOT NULL`,
          retainedCheckpointCancellation ? eq(sandboxes.state, 'failed-start') : sql`true`)).limit(1) : [];
      if (operation.kind !== 'quiesce' || expected.checkpointStage !== 'resume'
        || !command || !attachment || attachment.volumeId !== volume.id || attachment.driver !== 'juicefs'
        || ((expected.checkpointDeletedAttachment === true || retainedCheckpointCancellation) && !deletedCheckpointWriter)
        || (deletedCheckpointWriter ? (!deletedGuest || !attachment.detachedAt || attachment.state !== 'detached')
          : (attachment.detachedAt || attachment.state !== 'attached')) || attachment.hostId !== host.id
        || attachment.operationCommandId !== command.id || attachment.attachEpoch !== expected.attachEpoch
        || expected.attachmentId !== attachment.id || typeof expected.checkpointLeaseId !== 'string'
        || typeof expected.quiesceOperationId !== 'string' || !expected.quiesceOperationId
        || attachment.checkpointLeaseId !== expected.checkpointLeaseId
        || (!retainedCheckpointCancellation && (volume.snapshotOperationRunId !== expected.checkpointLeaseId || !volume.writeLocked || !volume.snapshottingAt))) {
        return refuse('juicefs_operation_fence_changed', 'the original checkpoint resume lease no longer matches');
      }
      Object.assign(statusPayload, { kind: 'checkpoint_resume', attachmentId: attachment.id, attachEpoch: attachment.attachEpoch,
        checkpointLeaseId: expected.checkpointLeaseId, quiesceOperationId: expected.quiesceOperationId,
        ...(deletedCheckpointWriter && !retainedCheckpointCancellation ? { checkpointDeletedAttachment: true } : {}),
        ...(retainedCheckpointCancellation ? { retainedCheckpointCancellation: true } : {}) });
    } else if (operation.kind === 'detach') {
      const [deletedGuest] = (deletedDetach || historicalDeletedSandboxDetach || orphanPendingDetach) && attachment ? await tx.select({ deletedAt: sandboxes.deletedAt, orgId: sandboxes.orgId }).from(sandboxes)
        .where(eq(sandboxes.id, attachment.sandboxId)).limit(1) : [];
      const [retainedGuest] = retainedDetachCleanup && attachment ? await tx.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt, orgId: sandboxes.orgId }).from(sandboxes)
        .where(eq(sandboxes.id, attachment.sandboxId)).limit(1) : [];
      if (!attachment || attachment.volumeId !== volume.id || attachment.driver !== 'juicefs'
        || (deletedDetach && (!deletedGuest?.deletedAt || !command || attachment.state !== 'detached'))
        || (historicalDeletedSandboxDetach && (!deletedGuest?.deletedAt || deletedGuest.orgId !== operation.orgId || attachment.state !== 'detached'))
        || (retainedDetachCleanup && (!retainedGuest || retainedGuest.orgId !== operation.orgId || retainedGuest.deletedAt || retainedGuest.state !== 'failed-start' || !command || attachment.state !== 'detached'))
        // The guest must genuinely be gone and owned by this org. The two states
        // this branch exists for are already fixed by its definition above;
        // `detached` is deletedDetach's case and a live `attached` row keeps
        // the ordinary path, so a running guest can never lose its volume here.
        || (orphanPendingDetach && (!deletedGuest?.deletedAt || deletedGuest.orgId !== operation.orgId))
        || attachment.hostId !== (historicalDeletedSandboxDetach ? projectionHostId : host.id) || attachment.attachEpoch !== projectionAttachEpoch
        || expected.attachmentId !== attachment.id || expected.sandboxId !== attachment.sandboxId || expected.mountPath !== attachment.mountPath
        || (!deletedDetach && !historicalDeletedSandboxDetach && !retainedDetachCleanup && !orphanPendingDetach && !['attached', 'detaching'].includes(attachment.state)) || attachment.checkpointLeaseId || attachment.quotaRepairLeaseId || volume.snapshottingAt) {
        return refuse('juicefs_operation_fence_changed', 'the original attachment epoch, host, or checkpoint lease no longer matches');
      }
      Object.assign(statusPayload, { attachmentId: attachment.id, attachEpoch: historicalDeletedSandboxDetach ? Number(expected.attachEpoch) : attachment.attachEpoch });
      if (deletedDetach) statusPayload.deletedDetachCleanup = true;
      if (retainedDetachCleanup) statusPayload.retainedDetachCleanup = true;
      if (historicalDeletedSandboxDetach) Object.assign(statusPayload, { operatorRecovery: true, historicalDeletedSandboxCleanup: true,
        projectionAttachEpoch, cleanupHostId: host.id, projectionHostId, namespaceFingerprint: fingerprint });
      if (command) {
        if (attachment.operationCommandId !== command.id) return refuse('juicefs_operation_fence_changed', 'another command owns this attachment');
      } else {
        // A sandbox-delete report creates a durable orphan-detach record but
        // has never submitted a detach receipt. Only this exact case may issue
        // a first mutation; every already-dispatched operation uses status.
        const [sandbox] = await tx.select({ deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, attachment.sandboxId)).limit(1);
        const ordinaryOrphan = expected.reason === SANDBOX_DELETED_ORPHAN_DETACH;
        if ((!ordinaryOrphan && !historicalDeletedSandboxDetach) || !sandbox?.deletedAt) {
          return refuse('juicefs_operation_receipt_missing', 'there is no original host receipt to resume');
        }
        if (historicalDeletedSandboxDetach) {
          const [deleteReceipt] = typeof expected.sandboxDeleteCommandId === 'string' ? await tx.select({ id: hostCommands.id, hostId: hostCommands.hostId, payload: hostCommands.payload })
            .from(hostCommands).where(and(eq(hostCommands.id, expected.sandboxDeleteCommandId), eq(hostCommands.sandboxId, attachment.sandboxId),
              eq(hostCommands.op, 'sandbox.delete'), eq(hostCommands.status, 'done'))).limit(1).for('update') : [];
          const [attachReceipt] = typeof expected.historicalAttachOperationId === 'string' ? await tx.select().from(juicefsVolumeOperations)
            .where(and(eq(juicefsVolumeOperations.id, expected.historicalAttachOperationId), eq(juicefsVolumeOperations.orgId, operation.orgId),
              eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.attachmentId, attachment.id),
              eq(juicefsVolumeOperations.hostId, host.id), eq(juicefsVolumeOperations.kind, 'attach'),
              eq(juicefsVolumeOperations.state, 'succeeded'))).limit(1).for('update') : [];
          const deletePayload = (deleteReceipt?.payload ?? {}) as Record<string, unknown>;
          const attachExpected = (attachReceipt?.expected ?? {}) as Record<string, unknown>;
          if (!deleteReceipt || deleteReceipt.hostId !== expected.sandboxDeleteHostId || deletePayload.sandboxId !== attachment.sandboxId
            || expected.cleanupHostId !== host.id || projectionHostId !== attachment.hostId
            || !attachReceipt || attachExpected.attachmentId !== attachment.id || attachExpected.sandboxId !== attachment.sandboxId
            || attachExpected.mountPath !== attachment.mountPath || String(attachExpected.volumeGeneration) !== String(volume.generation)
            || String(attachExpected.attachEpoch) !== String(expected.attachEpoch) || expected.namespaceFingerprint !== fingerprint) {
            return refuse('juicefs_operation_fence_changed', 'historical sandbox-delete cleanup authority no longer matches');
          }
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
          volumeGeneration: volume.generation, attachEpoch: historicalDeletedSandboxDetach ? Number(expected.attachEpoch) : attachment.attachEpoch, namespaceFingerprint: fingerprint,
          ...(historicalDeletedSandboxDetach ? { historicalDeletedSandboxCleanup: true, projectionAttachEpoch, cleanupHostId: host.id, projectionHostId } : {}),
        };
      }
    } else if (operation.kind === 'delete') {
      if (historicalTombstoneDelete) {
        if (replayDelete) return refuse('juicefs_operation_fence_changed', 'a historical tombstone delete has nothing left to replay');
        statusPayload.historicalTombstoneProof = true;
      } else if (!command || volume.state !== 'deleting' || !volume.deletionStartedAt
        || (command.op !== 'volume.juicefs_status' && payload.deleteLeaseId !== operation.id)) {
        return refuse('juicefs_operation_fence_changed', 'the original volume delete lease no longer matches');
      } else {
        statusPayload.deleteLeaseId = operation.id;
        if (replayDelete) {
          // The SAME operation id remains the delete lease, so the host's own
          // admission still binds this to the transaction that authorised it.
          // Nothing about the volume's fence is relaxed to get here.
          commandOp = 'volume.juicefs_delete';
          recoveryPayload = {
            operationId: operation.id, volumeId: volume.id, organizationId: operation.orgId,
            quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
            volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
            deleteLeaseId: operation.id,
            // A FAILURE HERE PROVES NOTHING ABOUT THE NAMESPACE.
            //
            // Ordinarily a host-reported `failed` on a delete means "I did not
            // do it", and the completion restores the volume. That inference
            // does not survive a replay: the outcome being unknown is WHY this
            // is running, so an earlier attempt may already have removed the
            // quota or part of the tree, and this attempt can then fail on the
            // wreckage. Restoring the row would advertise a half-deleted
            // namespace as usable -- the exact thing the hold exists to stop.
            // The completion reads this and keeps the volume held instead.
            operatorReplay: true,
          };
        }
      }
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
      const applied = await tx.update(volumeAttachments).set({ state: deletedCheckpointWriter || deletedDetach || historicalDeletedSandboxDetach || retainedDetachCleanup ? 'detached' : checkpointResume ? 'attached' : 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() })
        .where(and(eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.attachEpoch, projectionAttachEpoch),
          eq(volumeAttachments.hostId, historicalDeletedSandboxDetach ? projectionHostId! : host.id), deletedCheckpointWriter || deletedDetach || historicalDeletedSandboxDetach || retainedDetachCleanup ? sql`${volumeAttachments.detachedAt} IS NOT NULL` : isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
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
const SANDBOX_DELETED_ORPHAN_DETACH = 'sandbox_deleted_without_detach';
const SANDBOX_DELETED_HISTORICAL_DETACH = 'sandbox_deleted_historical_attachment';

/**
 * A completed sandbox delete is authority to clean a JuiceFS export even
 * after the attachment projection was already tombstoned.  This is distinct
 * from the ordinary delete residue path: its only admissible evidence is the
 * original completed sandbox.delete plus exactly one successful attach
 * operation for this attachment's current historical host and epoch.
 */
async function mintHistoricalDeletedSandboxDetachOperations(limit: number): Promise<void> {
  const candidates = await db.select({ id: volumeAttachments.id, volumeId: volumeAttachments.volumeId, orgId: volumes.orgId }).from(volumeAttachments)
    .innerJoin(volumes, eq(volumes.id, volumeAttachments.volumeId))
    .innerJoin(sandboxes, eq(sandboxes.id, volumeAttachments.sandboxId))
    .where(and(eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.state, 'detached'),
      sql`${volumeAttachments.detachedAt} IS NOT NULL`, isNull(volumeAttachments.checkpointLeaseId),
      isNull(volumeAttachments.quotaRepairLeaseId), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
      isNull(volumes.snapshottingAt), sql`${sandboxes.deletedAt} IS NOT NULL`,
      sql`NOT EXISTS (SELECT 1 FROM juicefs_volume_operations prior
        WHERE prior.org_id = ${volumes.orgId} AND prior.volume_id = ${volumeAttachments.volumeId}
          AND prior.attachment_id = ${volumeAttachments.id}
          AND prior.kind = 'detach' AND (prior.expected->>'projectionAttachEpoch' = ${volumeAttachments.attachEpoch}::text
            OR prior.expected->>'attachEpoch' = ${volumeAttachments.attachEpoch}::text))`,
      sql`EXISTS (SELECT 1 FROM juicefs_volume_operations attached
        WHERE attached.org_id = ${volumes.orgId} AND attached.volume_id = ${volumeAttachments.volumeId}
          AND attached.attachment_id = ${volumeAttachments.id}
          AND attached.kind = 'attach' AND attached.state = 'succeeded'
          AND attached.expected->>'attachmentId' = ${volumeAttachments.id}
          AND attached.expected->>'sandboxId' = ${volumeAttachments.sandboxId}
          AND attached.expected->>'mountPath' = ${volumeAttachments.mountPath}
          AND attached.expected->>'volumeGeneration' = ${volumes.generation}::text)`))
    .orderBy(volumeAttachments.updatedAt).limit(Math.max(0, Math.min(limit, 50)));
  for (const candidate of candidates) {
    await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
      const [volume] = await tx.select().from(volumes).where(and(eq(volumes.id, candidate.volumeId), eq(volumes.orgId, candidate.orgId), eq(volumes.driver, 'juicefs'))).limit(1).for('update');
      if (!volume) return;
      const [attachment] = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.id, candidate.id), eq(volumeAttachments.volumeId, volume.id))).limit(1).for('update');
      if (!attachment || !attachment.hostId) return;
      const [sandbox] = await tx.select().from(sandboxes).where(and(eq(sandboxes.id, attachment.sandboxId), eq(sandboxes.orgId, volume.orgId))).limit(1).for('update');
      if (!sandbox || !sandbox.deletedAt || attachment.driver !== 'juicefs' || attachment.state !== 'detached' || !attachment.detachedAt
        || attachment.checkpointLeaseId || attachment.quotaRepairLeaseId || volume.driver !== 'juicefs' || volume.deletedAt || volume.snapshottingAt) return;

      const deleteCommands = await tx.select({ id: hostCommands.id, hostId: hostCommands.hostId, payload: hostCommands.payload })
        .from(hostCommands).where(and(eq(hostCommands.sandboxId, sandbox.id), eq(hostCommands.op, 'sandbox.delete'), eq(hostCommands.status, 'done')))
        .orderBy(asc(hostCommands.createdAt)).limit(1).for('update');
      const deleteCommand = deleteCommands.length === 1 && (deleteCommands[0].payload as Record<string, unknown> | null)?.sandboxId === sandbox.id
        ? deleteCommands[0] : null;
      if (!deleteCommand) return;

      const successfulAttaches = await tx.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.orgId, volume.orgId), eq(juicefsVolumeOperations.volumeId, volume.id),
        eq(juicefsVolumeOperations.attachmentId, attachment.id),
        eq(juicefsVolumeOperations.kind, 'attach'), eq(juicefsVolumeOperations.state, 'succeeded'),
      )).limit(2).for('update');
      const attachOperation = successfulAttaches.length === 1 ? successfulAttaches[0] : null;
      const attachExpected = (attachOperation?.expected ?? {}) as Record<string, unknown>;
      if (!attachOperation || !attachOperation.hostId || attachExpected.attachmentId !== attachment.id || attachExpected.sandboxId !== sandbox.id
        || attachExpected.mountPath !== attachment.mountPath || String(attachExpected.volumeGeneration) !== String(volume.generation)
        || !Number.isSafeInteger(Number(attachExpected.attachEpoch)) || Number(attachExpected.attachEpoch) <= 0) return;
      const cleanupAttachEpoch = Number(attachExpected.attachEpoch);

      const [existingDetach] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.orgId, volume.orgId), eq(juicefsVolumeOperations.volumeId, volume.id),
        eq(juicefsVolumeOperations.attachmentId, attachment.id),
        eq(juicefsVolumeOperations.kind, 'detach'), or(
          sql`${juicefsVolumeOperations.expected}->>'projectionAttachEpoch' = ${String(attachment.attachEpoch)}`,
          sql`${juicefsVolumeOperations.expected}->>'attachEpoch' = ${String(attachment.attachEpoch)}`,
        ),
      )).limit(1).for('update');
      if (existingDetach) return;

      const request = { volumeId: volume.id, sandboxId: sandbox.id, mountPath: attachment.mountPath };
      const idempotencyKey = `sandbox-deleted-historical:${attachment.id}:${attachment.attachEpoch}`;
      await tx.insert(juicefsVolumeOperations).values({
        id: ulid(), orgId: volume.orgId, volumeId: volume.id, attachmentId: attachment.id, hostId: attachOperation.hostId,
        kind: 'detach', idempotencyKey, requestHash: sha256hex(canonicalJson(request)), state: 'uncertain', manualRequiredAt: new Date(),
        expected: { ...request, attachmentId: attachment.id, volumeGeneration: volume.generation, attachEpoch: cleanupAttachEpoch,
          projectionAttachEpoch: attachment.attachEpoch,
          namespaceFingerprint: volume.storageConfigFingerprint, reason: SANDBOX_DELETED_HISTORICAL_DETACH,
          sandboxDeleteCommandId: deleteCommand.id, sandboxDeleteHostId: deleteCommand.hostId, historicalAttachOperationId: attachOperation.id,
          cleanupHostId: attachOperation.hostId, projectionHostId: attachment.hostId },
        error: 'sandbox deleted after attachment was already detached; awaiting historical host export cleanup',
      }).onConflictDoNothing();
    });
  }
}

export async function dispatchDeletedSandboxJuicefsDetaches(limit = 20): Promise<number> {
  await mintHistoricalDeletedSandboxDetachOperations(limit);
  const candidates = await db.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations)
    .innerJoin(volumeAttachments, eq(volumeAttachments.id, juicefsVolumeOperations.attachmentId))
    .innerJoin(sandboxes, eq(sandboxes.id, volumeAttachments.sandboxId))
    .where(and(eq(juicefsVolumeOperations.kind, 'detach'), eq(juicefsVolumeOperations.state, 'uncertain'),
      isNull(juicefsVolumeOperations.commandId), isNull(volumeAttachments.checkpointLeaseId), sql`${sandboxes.deletedAt} IS NOT NULL`,
      or(
        and(isNull(volumeAttachments.detachedAt), sql`${juicefsVolumeOperations.expected}->>'reason' = ${SANDBOX_DELETED_ORPHAN_DETACH}`),
        and(sql`${volumeAttachments.detachedAt} IS NOT NULL`, eq(volumeAttachments.state, 'detached'),
          sql`${juicefsVolumeOperations.expected}->>'reason' = ${SANDBOX_DELETED_HISTORICAL_DETACH}`),
      )))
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
