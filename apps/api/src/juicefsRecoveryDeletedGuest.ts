import { and, eq, inArray, sql } from 'drizzle-orm';
import type { db } from './db/client';
import { juicefsVolumeOperations, sandboxes, volumeAttachments, volumes } from './db/schema';
import { inheritedQuotaQuiesceProof } from './juicefsQuotaRecoveryHandoff';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Called only under epoch -> org -> volume/attachment recovery locks.
 * An inactive guest is never a reason to forget a possible export. It may
 * retire its desired reattach only after the exact quota-quiesce receipt
 * proves the previous export detached, and no new export was dispatched.
 * Running/provisioning guests deliberately remain fenced: their desired RW
 * export must still make the full recovery round-trip. */
export async function retireDeletedQuotaRecoveryAttachmentIntents(tx: Tx, input: { volumeId: string; quotaRepairLeaseId: string }): Promise<void> {
  const [volume] = await tx.select().from(volumes).where(eq(volumes.id, input.volumeId)).limit(1);
  if (!volume || volume.driver !== 'juicefs' || !volume.writeLocked
    || volume.juicefsQuotaRecoveryLeaseId !== input.quotaRepairLeaseId
    || volume.juicefsQuotaRecoveryState !== 'reattaching') return;
  const attachments = await tx.select().from(volumeAttachments).where(and(
    eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
    eq(volumeAttachments.quotaRepairLeaseId, input.quotaRepairLeaseId), inArray(volumeAttachments.state, ['detached', 'pending']),
  )).orderBy(volumeAttachments.id).for('update');
  for (const attachment of attachments) {
    const [guest] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(
      eq(sandboxes.id, attachment.sandboxId), eq(sandboxes.orgId, volume.orgId), sql`${sandboxes.deletedAt} IS NOT NULL`,
    )).limit(1);
    // A stopped or failed-start sandbox has no live writer either, but remains
    // a real desired sandbox. Do not delete it or discard its pending desired
    // attachment; only retire this one recovery-owned reattach when the exact
    // old receipt proves absence and the new epoch has not been issued.
    const [inactiveGuest] = guest ? [guest] : await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(
      eq(sandboxes.id, attachment.sandboxId), eq(sandboxes.orgId, volume.orgId),
      inArray(sandboxes.state, ['stopped', 'failed-start']),
    )).limit(1);
    if (!inactiveGuest) continue;
    const detached = attachment.state === 'detached' && !!attachment.detachedAt;
    const unissuedReattach = attachment.state === 'pending' && !attachment.detachedAt && !attachment.operationCommandId;
    if (!detached && !unissuedReattach) continue;
    const operations = await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.attachmentId, attachment.id),
    )).orderBy(juicefsVolumeOperations.id).for('update');
    const priorEpoch = detached ? attachment.attachEpoch : attachment.attachEpoch - 1;
    const proof = operations.find(operation => {
      const expected = (operation.expected ?? {}) as Record<string, unknown>, result = (operation.result ?? {}) as Record<string, unknown>;
      return operation.kind === 'quiesce' && operation.state === 'succeeded' && !operation.manualRequiredAt
        && operation.orgId === volume.orgId && operation.hostId === attachment.hostId && !!operation.commandId
        && expected.volumeGeneration === volume.generation && expected.attachEpoch === priorEpoch
        && expected.quotaRepairLeaseId === input.quotaRepairLeaseId && expected.namespaceFingerprint === volume.storageConfigFingerprint
        && result.volumeId === volume.id && result.attachmentId === attachment.id && result.attachEpoch === priorEpoch
        && result.detached === true && result.quiesced === true
        && (!detached || operation.commandId === attachment.operationCommandId);
    });
    // An adopted handoff intentionally carries an immutable old-lease proof
    // into the successor. It is valid only for the captured participant and
    // only before any successor attach was issued.
    const adoptedProof = !proof && unissuedReattach
      ? await inheritedQuotaQuiesceProof(tx, volume, attachment, priorEpoch)
      : null;
    if (!proof && !adoptedProof) continue;
    // After rearm, even a now-terminal command at the new epoch would defeat
    // the old absence proof. Never turn an issued reattach into a CP-only
    // cancellation merely because sandbox.delete won the public row race.
    if (unissuedReattach && operations.some(operation => operation.commandId
      && (operation.expected as Record<string, unknown> | null)?.attachEpoch === attachment.attachEpoch)) continue;
    const synthetic = (operation: typeof juicefsVolumeOperations.$inferSelect) => operation.kind === 'detach' && !operation.commandId
      && operation.orgId === volume.orgId && operation.hostId === attachment.hostId
      && (operation.expected as Record<string, unknown> | null)?.reason === 'sandbox_deleted_without_detach'
      && (operation.expected as Record<string, unknown> | null)?.volumeGeneration === volume.generation
      && (operation.expected as Record<string, unknown> | null)?.attachEpoch === attachment.attachEpoch;
    if (operations.some(operation => ['pending', 'dispatched', 'uncertain'].includes(operation.state) && !synthetic(operation))) continue;
    const now = new Date();
    // Tombstoned guests are terminal: exact old-export proof only permits
    // retiring the new desired attachment as detached. Non-deleted inactive
    // guests retain a pending desired mount, so their next start dispatches a
    // normal attach instead of being stranded in detached state.
    const terminalDeletedGuest = !!guest;
    await tx.update(volumeAttachments).set({ state: terminalDeletedGuest ? 'detached' : 'pending',
      detachedAt: terminalDeletedGuest ? now : null, attachedAt: null,
      attachEpoch: terminalDeletedGuest ? attachment.attachEpoch : (detached ? attachment.attachEpoch + 1 : attachment.attachEpoch),
      quotaRepairLeaseId: null, operationCommandId: null, error: null, updatedAt: now }).where(and(
      eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.attachEpoch, attachment.attachEpoch),
      eq(volumeAttachments.quotaRepairLeaseId, input.quotaRepairLeaseId),
    ));
    // Sandbox-delete completion may have generated a never-issued duplicate
    // cleanup intent while the exact recovery quiesce was already complete.
    // Retire only that duplicate; no host-owned receipt is rewritten.
    const duplicates = operations.filter(operation => synthetic(operation) && ['pending', 'uncertain'].includes(operation.state));
    if (duplicates.length) await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', manualRequiredAt: null,
      manualResolution: null, error: 'cleanup_superseded_by_verified_quota_quiesce', completedAt: now, updatedAt: now })
      .where(inArray(juicefsVolumeOperations.id, duplicates.map(operation => operation.id)));
  }
}
