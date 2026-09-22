import { juicefsNamespace } from './juicefsEnvironment';
// Durable multi-stage JuiceFS checkpoint barrier.
//
// A metadata clone is not a point-in-time snapshot while a guest can write.
// Checkpoints therefore freeze the exact existing RW virtio-fs export in
// place: guest fsfreeze -> host bind RO -> sync/readback -> clone -> host bind
// RW -> guest thaw. The guest mount/device never disappears and every stage is
// receipt-fenced by checkpoint lease plus attachment epoch.

import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hosts, juicefsFilesystemRecoveryEpochs, juicefsVolumeOperations, sandboxes, volumeAttachments, volumeSnapshots, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { getOrCreateJuicefsOperation } from './juicefsVolumeOperations';
import { hostSupportsJuicefs, hostSupportsJuicefsSnapshots, juicefsHostSqlGate, juicefsRecoveryHostSqlGate, juicefsSnapshotHostSqlGate, readyJuicefsConfigFingerprint } from './juicefsHostCapability';
import { lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { validJuicefsCheckpointDrain } from './juicefsCheckpointProtocol';

type CheckpointOutcome = 'succeeded' | 'failed' | null;

function checkpointField(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
}

function checkpointOutcome(value: unknown): CheckpointOutcome {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const outcome = (value as Record<string, unknown>).checkpointCloneOutcome;
  return outcome === 'succeeded' || outcome === 'failed' ? outcome : null;
}

function checkpointChildStage(value: unknown): 'quiesce' | 'resume' | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const stage = (value as Record<string, unknown>).checkpointStage;
  return stage === 'quiesce' || stage === 'resume' ? stage : null;
}

function checkpointResultFlag(value: unknown, flag: 'quiesced' | 'resumed'): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>)[flag] === true);
}

export class JuicefsCheckpointCancellationError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Record cancellation while holding the same lease as the dispatcher. No
 * host state or writer fence is released here: the dispatcher must collect
 * positive resume receipts from every quiesce child before finalizing. */
export async function requestJuicefsCheckpointCancellation(operationId: string) {
  const [candidate] = await db.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, operationId)).limit(1);
  if (!candidate || candidate.kind !== 'checkpoint' || !candidate.volumeId || !candidate.snapshotId) {
    throw new JuicefsCheckpointCancellationError('juicefs_checkpoint_not_found', 'checkpoint operation not found');
  }
  return db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
    const [volume] = await tx.select().from(volumes).where(eq(volumes.id, candidate.volumeId!)).limit(1).for('update');
    const [snapshot] = await tx.select().from(volumeSnapshots).where(eq(volumeSnapshots.id, candidate.snapshotId!)).limit(1).for('update');
    const [operation] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, candidate.id)).limit(1).for('update');
    if (!operation) throw new JuicefsCheckpointCancellationError('juicefs_checkpoint_not_found', 'checkpoint operation not found');
    if (checkpointField(operation.result, 'checkpointCancellationRequested') === true && ['pending', 'failed'].includes(operation.state)) return operation;
    if (!volume || !snapshot || volume.driver !== 'juicefs' || volume.deletedAt
      || snapshot.driver !== 'juicefs' || snapshot.state !== 'creating'
      || snapshot.volumeId !== volume.id || snapshot.sourceGeneration !== volume.generation
      || volume.snapshotOperationRunId !== operation.id || volume.snapshotOperationId !== snapshot.id
      || !volume.writeLocked || !['pending', 'uncertain'].includes(operation.state)) {
      throw new JuicefsCheckpointCancellationError('juicefs_checkpoint_fence_changed', 'checkpoint no longer owns the active volume and snapshot lease');
    }
    if (operation.commandId) {
      throw new JuicefsCheckpointCancellationError('juicefs_checkpoint_clone_unresolved', 'verify the dispatched checkpoint clone receipt before cancelling its writer barrier');
    }
    const [updated] = await tx.update(juicefsVolumeOperations).set({
      state: 'pending', manualRequiredAt: null, manualResolution: null, error: 'checkpoint_cancelled', updatedAt: new Date(),
      result: { checkpointCloneOutcome: 'failed', checkpointFailure: 'checkpoint_cancelled', checkpointCancellationRequested: true },
    }).where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, operation.state),
      isNull(juicefsVolumeOperations.commandId))).returning();
    if (!updated) throw new JuicefsCheckpointCancellationError('juicefs_checkpoint_fence_changed', 'checkpoint ownership changed during cancellation');
    return updated;
  });
}

/** Clear only checkpoint ownership. Checkpoint quiesce leaves the guest mount
 * and attachment epoch intact; this is deliberately unlike emergency/recovery
 * quiesce, which detaches the export. */
export async function releaseCheckpointAttachmentLeases(tx: any, input: { volumeId: string; checkpointLeaseId: string }): Promise<void> {
  await tx.execute(sql`
    UPDATE ${volumeAttachments}
       SET checkpoint_lease_id = NULL,
           operation_command_id = CASE WHEN state IN ('attached', 'pending') THEN NULL ELSE operation_command_id END,
           error = CASE WHEN state IN ('attached', 'pending') THEN NULL ELSE error END,
           updated_at = NOW()
     WHERE volume_id = ${input.volumeId}
       AND driver = 'juicefs'
       AND checkpoint_lease_id = ${input.checkpointLeaseId}
  `);
}

async function stageCheckpointOutcome(tx: any, input: { operationId: string; failure: string }): Promise<void> {
  const applied = await tx.update(juicefsVolumeOperations).set({
    result: { checkpointCloneOutcome: 'failed', checkpointFailure: input.failure },
    error: input.failure, updatedAt: new Date(),
  }).where(and(
    eq(juicefsVolumeOperations.id, input.operationId), eq(juicefsVolumeOperations.kind, 'checkpoint'),
    eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId),
  )).returning({ id: juicefsVolumeOperations.id });
  if (applied.length !== 1) throw new Error('checkpoint failure outcome no longer matches its parent fence');
}

/** Publish a clone only after every guest thaw receipt. Callers hold the
 * canonical org -> volume -> snapshot -> attachment -> operation locks; a CAS
 * miss throws so no partial publication or write release can commit. */
async function finalizeCheckpointAfterResume(tx: any, input: {
  operation: typeof juicefsVolumeOperations.$inferSelect;
  volume: typeof volumes.$inferSelect;
  snapshot: typeof volumeSnapshots.$inferSelect;
  outcome: Exclude<CheckpointOutcome, null>;
}): Promise<void> {
  const result = (input.operation.result ?? {}) as Record<string, unknown>;
  const failure = typeof result.checkpointFailure === 'string' ? result.checkpointFailure : 'juicefs_host_command_failed';
  const snapshotApplied = input.outcome === 'succeeded'
    ? await tx.update(volumeSnapshots).set({
      state: 'ready', completedAt: new Date(), error: null,
      logicalBytes: Number(result.logicalBytes), inodeCount: Number(result.inodes),
      reservedBytes: Number(result.logicalBytes), reservedInodes: Number(result.inodes),
      sizeBytes: Number(result.logicalBytes), stagingCleanupAfter: null,
    }).where(and(eq(volumeSnapshots.id, input.snapshot.id), eq(volumeSnapshots.volumeId, input.volume.id),
      eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'creating'))).returning({ id: volumeSnapshots.id })
    : await tx.update(volumeSnapshots).set({ state: 'failed', error: failure, completedAt: new Date(), stagingCleanupAfter: new Date() })
      .where(and(eq(volumeSnapshots.id, input.snapshot.id), eq(volumeSnapshots.volumeId, input.volume.id),
        eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'creating'))).returning({ id: volumeSnapshots.id });
  // A root-client incident may commit after the clone receipt but before the
  // last thaw/finalizer. The checkpoint is allowed to become terminal so the
  // recovery phase can drain it, but it must never clear the global writer
  // fence and leave the resumed bind export writable in that interval.
  const volumeApplied = await tx.update(volumes).set({
    snapshottingAt: null, snapshotOperation: null, snapshotOperationId: null, snapshotOperationRunId: null,
    // The error remains on the snapshot and durable operation. The volume's
    // snapshot-operation tuple must be entirely NULL once its lease ends
    // (volumes_snapshot_operation_ck), including on failed checkpoints.
    snapshotOperationError: null,
    writeLocked: sql<boolean>`CASE WHEN EXISTS (
      SELECT 1 FROM ${juicefsFilesystemRecoveryEpochs} AS recovery_epoch
       WHERE recovery_epoch.namespace = ${juicefsNamespace()}
         AND recovery_epoch.state IN ('quiescing', 'repairing', 'reattaching', 'manual_required')
    ) THEN TRUE ELSE FALSE END`,
  }).where(and(eq(volumes.id, input.volume.id), eq(volumes.snapshotOperationId, input.snapshot.id),
    eq(volumes.snapshotOperationRunId, input.operation.id), eq(volumes.writeLocked, true))).returning({ id: volumes.id });
  if (snapshotApplied.length !== 1 || volumeApplied.length !== 1) {
    throw new Error('checkpoint final publication no longer matches snapshot/volume lease fences');
  }
  await releaseCheckpointAttachmentLeases(tx, { volumeId: input.volume.id, checkpointLeaseId: input.operation.id });
  if (result.checkpointCancellationRequested === true) {
    // Their paired resume receipts have now proved the host barriers gone.
    // Retain each original child as a cancelled audit record, but do not let
    // a superseded manual quiesce keep filesystem recovery blocked forever.
    await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', manualRequiredAt: null,
      manualResolution: null, error: 'checkpoint_cancelled_after_verified_resume', completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.volumeId, input.volume.id),
        sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${input.operation.id}`,
        sql`${juicefsVolumeOperations.expected}->>'checkpointStage' = 'quiesce'`,
        inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain'])));
  }
  const operationApplied = await tx.update(juicefsVolumeOperations).set({
    state: input.outcome === 'succeeded' ? 'succeeded' : 'failed',
    error: input.outcome === 'succeeded' ? null : failure,
    completedAt: new Date(), updatedAt: new Date(),
  }).where(and(eq(juicefsVolumeOperations.id, input.operation.id), eq(juicefsVolumeOperations.kind, 'checkpoint'),
    eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId))).returning({ id: juicefsVolumeOperations.id });
  if (operationApplied.length !== 1) throw new Error('checkpoint final publication no longer matches parent fence');
}

/** Dispatch one safe checkpoint stage. A lost response cannot cause a blind
 * thaw or clone: every host-side stage has its own durable child operation. */
export async function dispatchPendingJuicefsCheckpoints(limit = 20): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return 0;
  const candidates = await db.select({ operation: juicefsVolumeOperations, volume: volumes, snapshot: volumeSnapshots })
    .from(juicefsVolumeOperations)
    .innerJoin(volumes, eq(volumes.id, juicefsVolumeOperations.volumeId))
    .innerJoin(volumeSnapshots, eq(volumeSnapshots.id, juicefsVolumeOperations.snapshotId))
    .where(and(eq(juicefsVolumeOperations.kind, 'checkpoint'), eq(juicefsVolumeOperations.state, 'pending'),
      eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt), eq(volumes.writeLocked, true),
      eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'creating')))
    .orderBy(juicefsVolumeOperations.createdAt).limit(Math.min(Math.max(limit, 0), 50));

  let dispatched = 0;
  for (const candidate of candidates) {
    const hostId = await db.transaction(async (tx) => {
      await lockJuicefsVolumeOrgInTransaction(tx, candidate.volume.orgId);
      // Canonical lock order: org -> volume -> snapshot -> attachment -> op.
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, candidate.volume.id)).limit(1).for('update');
      const [snapshot] = await tx.select().from(volumeSnapshots).where(eq(volumeSnapshots.id, candidate.snapshot.id)).limit(1).for('update');
      if (!volume || !snapshot || volume.driver !== 'juicefs' || volume.deletedAt || volume.storageConfigFingerprint !== fingerprint
        || !volume.writeLocked || volume.snapshotOperation !== 'create' || volume.snapshotOperationId !== snapshot.id
        || volume.snapshotOperationRunId !== candidate.operation.id || snapshot.driver !== 'juicefs' || snapshot.state !== 'creating'
        || snapshot.sourceGeneration !== volume.generation || !volume.inodeQuota) return null;
      const leasedAttachments = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, volume.id),
        eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'), or(
          and(isNull(volumeAttachments.detachedAt), inArray(volumeAttachments.state, ['pending', 'attached', 'detaching'])),
          eq(volumeAttachments.checkpointLeaseId, candidate.operation.id),
        ))).for('update');
      const active = leasedAttachments.filter(attachment => !attachment.detachedAt
        && ['pending', 'attached', 'detaching'].includes(attachment.state));
      const [operation] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, candidate.operation.id)).limit(1).for('update');
      if (!operation || operation.kind !== 'checkpoint' || operation.state !== 'pending' || operation.commandId) return null;
      const cancelling = checkpointField(operation.result, 'checkpointCancellationRequested') === true;
      // A checkpoint can lease an already-admitted desired attach/detach.
      // Its host command is not one of our checkpoint children. If it later
      // becomes terminal/manual while the attachment still says pending or
      // detaching, cloning would either race an unknown writer or wait
      // forever. Join the exact command under the same attachment locks and
      // propagate a visible parent fence instead.
      const lifecycleCommandIds = active
        .filter((attachment) => (attachment.state === 'pending' || attachment.state === 'detaching') && attachment.operationCommandId)
        .map((attachment) => attachment.operationCommandId!);
      const lifecycleChildren = lifecycleCommandIds.length
        ? await tx.select({
          commandId: juicefsVolumeOperations.commandId,
          attachmentId: juicefsVolumeOperations.attachmentId,
          volumeId: juicefsVolumeOperations.volumeId,
          state: juicefsVolumeOperations.state,
          manualRequiredAt: juicefsVolumeOperations.manualRequiredAt,
          manualResolution: juicefsVolumeOperations.manualResolution,
        }).from(juicefsVolumeOperations).where(and(
          inArray(juicefsVolumeOperations.commandId, lifecycleCommandIds),
          eq(juicefsVolumeOperations.volumeId, volume.id),
        )).for('update')
        : [];
      const externalLifecycleFailure = active.find((attachment) => {
        if ((attachment.state !== 'pending' && attachment.state !== 'detaching') || !attachment.operationCommandId) return false;
        const child = lifecycleChildren.find((entry) => entry.commandId === attachment.operationCommandId
          && entry.attachmentId === attachment.id && entry.volumeId === volume.id);
        return !child || child.state === 'failed' || child.state === 'cancelled'
          || child.state === 'uncertain' || Boolean(child.manualRequiredAt)
          || child.state === 'succeeded';
      });
      if (externalLifecycleFailure && !cancelling) {
        const child = lifecycleChildren.find((entry) => entry.commandId === externalLifecycleFailure.operationCommandId
          && entry.attachmentId === externalLifecycleFailure.id && entry.volumeId === volume.id);
        const applied = await tx.update(juicefsVolumeOperations).set({
          state: 'uncertain', error: 'checkpoint attachment lifecycle barrier is no longer live',
          manualRequiredAt: child?.manualRequiredAt ?? new Date(),
          manualResolution: child?.manualResolution ?? 'attachment_transport', updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId)))
          .returning({ id: juicefsVolumeOperations.id });
        if (applied.length !== 1) throw new Error('checkpoint external attachment barrier no longer matches parent fence');
        return null;
      }
      const children = await tx.select({ id: juicefsVolumeOperations.id, attachmentId: juicefsVolumeOperations.attachmentId,
        hostId: juicefsVolumeOperations.hostId,
        state: juicefsVolumeOperations.state, expected: juicefsVolumeOperations.expected, result: juicefsVolumeOperations.result,
        manualRequiredAt: juicefsVolumeOperations.manualRequiredAt, manualResolution: juicefsVolumeOperations.manualResolution })
        .from(juicefsVolumeOperations).where(and(eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.volumeId, volume.id),
          sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${operation.id}`)).for('update');
      const childFor = (attachmentId: string, stage: 'quiesce' | 'resume') => children.find((child) => child.attachmentId === attachmentId
        && checkpointChildStage(child.expected) === stage) ?? null;
      // Cancellation adopts a resume already issued by the normal workflow.
      // A host that has begun reopening this lease persists ResumeOperationID;
      // a second logical resume may not take ownership of its partial effects.
      const manualChild = children.find((child) => child.state === 'uncertain' && child.manualRequiredAt
        && (!cancelling || checkpointChildStage(child.expected) === 'resume'));
      if (manualChild) {
        const applied = await tx.update(juicefsVolumeOperations).set({ state: 'uncertain',
          error: 'checkpoint writer barrier requires manual recovery', manualRequiredAt: manualChild.manualRequiredAt,
          manualResolution: manualChild.manualResolution, updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId))).returning({ id: juicefsVolumeOperations.id });
        if (applied.length !== 1) throw new Error('checkpoint manual propagation no longer matches parent fence');
        return null;
      }
      let outcome = checkpointOutcome(operation.result);
      let outcomeOperation = operation;
      if (!outcome && children.some((child) => checkpointChildStage(child.expected) === 'quiesce' && (child.state === 'failed' || child.state === 'cancelled'))) {
        await stageCheckpointOutcome(tx, { operationId: operation.id, failure: 'checkpoint_quiesce_failed' });
        outcome = 'failed';
        outcomeOperation = { ...operation, result: { checkpointCloneOutcome: 'failed', checkpointFailure: 'checkpoint_quiesce_failed' } };
      }
      // Older sandbox deletion paths projected these rows detached before the
      // checkpoint lease was unwound. The tombstone is NOT absence proof: keep
      // the exact historical lease/epoch as a cancellation target and require
      // a distinct host attachmentAbsent receipt, never resurrect the guest.
      const deletedCandidates = cancelling ? leasedAttachments.filter(attachment => attachment.state === 'detached'
        && attachment.detachedAt && attachment.checkpointLeaseId === operation.id) : [];
      const deletedSandboxes = deletedCandidates.length ? await tx.select({ id: sandboxes.id }).from(sandboxes)
        .where(and(inArray(sandboxes.id, deletedCandidates.map(attachment => attachment.sandboxId)),
          eq(sandboxes.orgId, volume.orgId), sql`${sandboxes.deletedAt} IS NOT NULL`)) : [];
      const deletedWriters = deletedCandidates.filter(attachment => {
        const child = childFor(attachment.id, 'quiesce');
        return child && child.hostId === attachment.hostId
          && checkpointField(child.expected, 'volumeGeneration') === volume.generation
          && checkpointField(child.expected, 'attachEpoch') === attachment.attachEpoch
          && deletedSandboxes.some(sandbox => sandbox.id === attachment.sandboxId);
      });
      const writerTargets = [...active, ...deletedWriters];
      const frozen = writerTargets.filter((attachment) => {
        const child = childFor(attachment.id, 'quiesce');
        // Failure/cancellation must also unwind a quiesce whose response was
        // lost or failed after its first effect. Host resume proves no-effect
        // or restores the exact lease, and fences a delayed quiesce command.
        return (attachment.state === 'attached' || deletedWriters.includes(attachment)) && Boolean(child)
          && (outcome === 'failed' || (child?.state === 'succeeded' && checkpointResultFlag(child.result, 'quiesced')
            && checkpointField(child.result, 'checkpointProtocolVersion') === 2
            && validJuicefsCheckpointDrain(checkpointField(child.result, 'checkpointDrain'), operation.id)));
      });

      if (outcome) {
        const unproven = children.find((child) => checkpointChildStage(child.expected) === 'quiesce'
          && !writerTargets.some((attachment) => attachment.id === child.attachmentId
            && (attachment.state === 'attached' || deletedWriters.includes(attachment))
            && attachment.checkpointLeaseId === operation.id && attachment.attachEpoch === Number(checkpointField(child.expected, 'attachEpoch'))));
        if (unproven) {
          await tx.update(juicefsVolumeOperations).set({ state: 'uncertain', manualRequiredAt: new Date(),
            manualResolution: 'attachment_transport', error: 'checkpoint cancellation lost an exact writer attachment fence', updatedAt: new Date() })
            .where(eq(juicefsVolumeOperations.id, operation.id));
          return null;
        }
        const resumed = frozen.filter((attachment) => {
          const child = childFor(attachment.id, 'resume');
          return child?.state === 'succeeded' && checkpointResultFlag(child.result, 'resumed')
            && (!attachment.detachedAt || checkpointField(child.result, 'attachmentAbsent') === true);
        });
        const failedResume = frozen.find((attachment) => {
          const child = childFor(attachment.id, 'resume');
          return child?.state === 'failed' || child?.state === 'cancelled';
        });
        if (failedResume) {
          const applied = await tx.update(juicefsVolumeOperations).set({ state: 'uncertain',
            error: 'checkpoint writer thaw failed and remains fenced', manualRequiredAt: new Date(),
            manualResolution: 'attachment_transport', updatedAt: new Date() })
            .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId))).returning({ id: juicefsVolumeOperations.id });
          if (applied.length !== 1) throw new Error('checkpoint resume failure no longer matches parent fence');
          return null;
        }
        const next = frozen.find((attachment) => !resumed.some((entry) => entry.id === attachment.id));
        if (next) {
          const existing = childFor(next.id, 'resume');
          if (existing?.state === 'succeeded' && next.detachedAt && checkpointField(existing.result, 'attachmentAbsent') !== true) {
            await tx.update(juicefsVolumeOperations).set({ state: 'uncertain', manualRequiredAt: new Date(),
              manualResolution: 'attachment_transport', error: 'checkpoint deleted writer requires current host absence evidence', updatedAt: new Date() })
              .where(eq(juicefsVolumeOperations.id, operation.id));
            return null;
          }
          if (existing || !next.hostId) return null;
          const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, next.hostId), eq(hosts.state, 'ready'),
            sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsRecoveryHostSqlGate(fingerprint))).limit(1).for('update');
          if (!host) return null;
          const request = { attachmentId: next.id, volumeId: volume.id, sandboxId: next.sandboxId, mountPath: next.mountPath,
            subpath: next.subpath, mode: 'rw', quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
            volumeGeneration: volume.generation, attachEpoch: next.attachEpoch, checkpointLeaseId: operation.id,
            quiesceOperationId: childFor(next.id, 'quiesce')!.id,
            ...(checkpointField(childFor(next.id, 'quiesce')!.expected, 'checkpointProtocolVersion') === 2
              ? { checkpointProtocolVersion: 2 } : {}) };
          const child = await getOrCreateJuicefsOperation(tx, { orgId: volume.orgId, kind: 'quiesce',
            idempotencyKey: cancelling ? `checkpoint-cancel-resume:${operation.id}:${next.id}:${next.attachEpoch}` : `checkpoint-resume:${operation.id}:${next.id}:${next.attachEpoch}`, request,
            expected: { ...request, checkpointStage: 'resume', checkpointCancellation: cancelling,
              ...(next.detachedAt ? { checkpointDeletedAttachment: true } : {}) }, volumeId: volume.id, attachmentId: next.id, hostId: host.id });
          if (!child.created) return null;
          const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: next.detachedAt ? null : next.sandboxId, op: 'volume.juicefs_checkpoint_resume',
            payload: { ...request, organizationId: volume.orgId, namespaceFingerprint: fingerprint, operationId: child.row.id } }, tx);
          const command = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
            .where(and(eq(juicefsVolumeOperations.id, child.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning({ id: juicefsVolumeOperations.id });
          const attachment = await tx.update(volumeAttachments).set({ operationCommandId: commandId, error: null, updatedAt: new Date() })
            .where(and(eq(volumeAttachments.id, next.id), eq(volumeAttachments.state, next.detachedAt ? 'detached' : 'attached'), eq(volumeAttachments.checkpointLeaseId, operation.id),
              eq(volumeAttachments.attachEpoch, next.attachEpoch), next.detachedAt ? sql`${volumeAttachments.detachedAt} IS NOT NULL` : isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
          if (command.length !== 1 || attachment.length !== 1) throw new Error('checkpoint resume child no longer matches exact fences');
          return host.id;
        }
        await finalizeCheckpointAfterResume(tx, { operation: outcomeOperation, volume, snapshot, outcome });
        return null;
      }

      const inFlight = active.some((attachment) => attachment.state === 'detaching' || (attachment.state === 'pending' && Boolean(attachment.operationCommandId)));
      const unexpectedPending = active.some((attachment) => attachment.state === 'pending' && !attachment.operationCommandId && attachment.checkpointLeaseId !== operation.id);
      if (inFlight || unexpectedPending) return null;
      // Check the whole writer fleet before freezing the first writer. A
      // single v2 clone host does not upgrade older writer clients.
      const writerHostIds = [...new Set(active.filter(a => a.state === 'attached').map(a => a.hostId))];
      if (writerHostIds.some(id => !id)) return null;
      const writerHosts = writerHostIds.length ? await tx.select().from(hosts).where(and(
        inArray(hosts.id, writerHostIds as string[]), eq(hosts.state, 'ready'),
        sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(fingerprint))) : [];
      if (writerHosts.length !== writerHostIds.length) return null;
      if (children.some(child => checkpointChildStage(child.expected) === 'quiesce'
        && checkpointField(child.expected, 'checkpointProtocolVersion') !== 2)) {
        await stageCheckpointOutcome(tx, { operationId: operation.id, failure: 'checkpoint_legacy_barrier_requires_cancellation' });
        return null;
      }
      const next = active.find((attachment) => attachment.state === 'attached' && !frozen.some((entry) => entry.id === attachment.id));
      if (next) {
        const existing = childFor(next.id, 'quiesce');
        if (existing || !next.hostId || (next.checkpointLeaseId && next.checkpointLeaseId !== operation.id)) return null;
        const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, next.hostId), eq(hosts.state, 'ready'),
          sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(fingerprint))).limit(1).for('update');
        if (!host || !hostSupportsJuicefs(host, fingerprint)) return null;
        const request = { attachmentId: next.id, volumeId: volume.id, sandboxId: next.sandboxId, mountPath: next.mountPath,
          subpath: next.subpath, mode: 'rw', quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
          volumeGeneration: volume.generation, attachEpoch: next.attachEpoch, checkpointLeaseId: operation.id, checkpointProtocolVersion: 2 };
        const child = await getOrCreateJuicefsOperation(tx, { orgId: volume.orgId, kind: 'quiesce',
          idempotencyKey: `checkpoint-quiesce:${operation.id}:${next.id}:${next.attachEpoch}`, request,
          expected: { ...request, namespaceFingerprint: fingerprint, checkpointStage: 'quiesce' }, volumeId: volume.id, attachmentId: next.id, hostId: host.id });
        if (!child.created) return null;
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: next.sandboxId, op: 'volume.juicefs_checkpoint_quiesce',
          payload: { ...request, organizationId: volume.orgId, namespaceFingerprint: fingerprint, operationId: child.row.id } }, tx);
        const command = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, child.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning({ id: juicefsVolumeOperations.id });
        const attachment = await tx.update(volumeAttachments).set({ checkpointLeaseId: operation.id, operationCommandId: commandId, error: null, updatedAt: new Date() })
          .where(and(eq(volumeAttachments.id, next.id), eq(volumeAttachments.state, 'attached'), eq(volumeAttachments.attachEpoch, next.attachEpoch), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (command.length !== 1 || attachment.length !== 1) throw new Error('checkpoint quiesce child no longer matches exact fences');
        return host.id;
      }

      // Pending desired rows with no command never reached the host. All RW
      // rows that did are frozen/RO, and host snapshot independently verifies
      // the same lease barrier before cloning.
      const [host] = await tx.select().from(hosts).where(and(eq(hosts.state, 'ready'),
        sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(fingerprint)))
        .orderBy(sql`${hosts.lastHeartbeat} DESC`).limit(1).for('update');
      if (!host || !hostSupportsJuicefsSnapshots(host, fingerprint)) return null;
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_snapshot', payload: {
        volumeId: volume.id, organizationId: volume.orgId, quotaBytes: volume.sizeGb * 1024 ** 3, inodeQuota: volume.inodeQuota,
        volumeGeneration: volume.generation, namespaceFingerprint: fingerprint, snapshotId: snapshot.id,
        sourceGeneration: snapshot.sourceGeneration, checkpointLeaseId: operation.id, operationId: operation.id, checkpointProtocolVersion: 2,
      } }, tx);
      const command = await tx.update(juicefsVolumeOperations).set({ hostId: host.id, commandId, state: 'dispatched', attempt: operation.attempt + 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending'), isNull(juicefsVolumeOperations.commandId))).returning({ id: juicefsVolumeOperations.id });
      return command.length === 1 ? host.id : null;
    });
    if (hostId) { dispatched++; wakeHost(hostId); }
  }
  return dispatched;
}
