import { juicefsNamespace } from './juicefsEnvironment';
import { and, eq, or, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemRecoveryEpochs, juicefsVolumeOperations, volumeAttachments, volumeSnapshots, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { juicefsRecoveryHostSqlGate, readyJuicefsConfigFingerprint } from './juicefsHostCapability';
import { JuicefsOperationRecoveryError } from './juicefsOperationRecovery';
import { lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';

export type UnmaterializedCreateRecovery = { incidentId: string; sourceHostId: string; leaseId: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Any history of customer attachment or another lifecycle is outside the
 * no-materialization protocol, including already-tombstoned dependencies. */
export async function hasUnmaterializedCreateDependencies(tx: Tx, operationId: string, volumeId: string): Promise<boolean> {
  const [attachment] = await tx.select({ id: volumeAttachments.id }).from(volumeAttachments)
    .where(eq(volumeAttachments.volumeId, volumeId)).limit(1).for('update');
  const [snapshot] = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots)
    .where(eq(volumeSnapshots.volumeId, volumeId)).limit(1).for('update');
  const [other] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
    sql`${juicefsVolumeOperations.id} <> ${operationId}`,
    or(eq(juicefsVolumeOperations.volumeId, volumeId), eq(juicefsVolumeOperations.targetVolumeId, volumeId)),
  )).limit(1).for('update');
  return Boolean(attachment || snapshot || other);
}

/** Cancel only an original failed create, without deleting filesystem data.
 * The host owns an exclusive original-operation tombstone plus current
 * directory/quota/transport absence proof. Neither a failed CP projection nor
 * a root-loss incident on its own proves that the create had no effects. */
export async function cancelUnmaterializedJuicefsCreate(operationId: string, input: UnmaterializedCreateRecovery) {
  const refuse = (code: string, message: string): never => { throw new JuicefsOperationRecoveryError(code, message); };
  const [candidate] = await db.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, operationId)).limit(1);
  if (!candidate || candidate.kind !== 'create' || !candidate.volumeId || !candidate.hostId) {
    return refuse('juicefs_create_cleanup_unsupported', 'only an original failed volume create has this recovery protocol');
  }
  const fingerprint = await readyJuicefsConfigFingerprint();
  if (!fingerprint) return refuse('juicefs_storage_mismatch', 'JuiceFS storage configuration is unavailable');
  return db.transaction(async tx => {
    // The coordinator also takes epoch -> org -> resource -> operation. Its
    // root snapshot must not race a proof-carrying failed-create retirement.
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    if (!epoch || epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId) {
      return refuse('juicefs_recovery_identity_changed', 'read and supply the exact current filesystem recovery tuple');
    }
    await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
    const [volume] = await tx.select().from(volumes).where(eq(volumes.id, candidate.volumeId!)).limit(1).for('update');
    const dependencies = await hasUnmaterializedCreateDependencies(tx, candidate.id, candidate.volumeId!);
    const [operation] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, candidate.id)).limit(1).for('update');
    const [command] = operation?.commandId ? await tx.select().from(hostCommands).where(eq(hostCommands.id, operation.commandId)).limit(1) : [];
    const payload = (command?.payload ?? {}) as Record<string, unknown>;
    const expected = (operation?.expected ?? {}) as Record<string, unknown>;
    const priorCancellation = payload.cancelUnmaterialized === true
      && payload.operationId === operation?.id && payload.organizationId === candidate.orgId && payload.volumeId === candidate.volumeId
      && payload.filesystemRecoveryIncidentId === epoch.incidentId && payload.filesystemRecoveryLeaseId === epoch.leaseId
      && payload.filesystemRecoverySourceHostId === epoch.sourceHostId;
    if (operation && priorCancellation && ['dispatched', 'cancelled'].includes(operation.state)) {
      return { operation, hostId: candidate.hostId!, replayed: true };
    }
    if (epoch.rootsFencedAt || !['manual_required', 'quiescing'].includes(epoch.state)) {
      return refuse('juicefs_create_cleanup_phase_changed', 'failed-create absence must be resolved before recovery captures canonical roots');
    }
    if (!volume || volume.orgId !== candidate.orgId || volume.driver !== 'juicefs' || volume.state !== 'failed'
      || volume.deletedAt || volume.deletionStartedAt || volume.snapshottingAt || volume.juicefsQuotaRecoveryIncidentId
      || volume.storageConfigFingerprint !== fingerprint || expected.volumeGeneration !== volume.generation
      || !operation || operation.kind !== 'create' || operation.volumeId !== volume.id || operation.hostId !== candidate.hostId
      || !['failed', 'uncertain'].includes(operation.state) || !command || command.hostId !== candidate.hostId
      || payload.operationId !== operation.id) {
      return refuse('juicefs_create_cleanup_fence_changed', 'the original failed create or volume generation no longer matches');
    }
    if (dependencies) return refuse('juicefs_create_cleanup_has_dependencies', 'volume has attachment, snapshot, or other lifecycle history; no-effect cancellation cannot prove it empty');
    const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(eq(hosts.id, candidate.hostId!), eq(hosts.state, 'ready'),
      sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`, juicefsRecoveryHostSqlGate(fingerprint))).limit(1);
    if (!host) return refuse('juicefs_host_incompatible', 'the original create host must be fresh and enrolled');
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_status', payload: {
      operationId: operation.id, kind: 'create', cancelUnmaterialized: true, organizationId: operation.orgId,
      volumeId: volume.id, volumeGeneration: volume.generation, namespaceFingerprint: fingerprint,
      filesystemRecoveryIncidentId: epoch.incidentId, filesystemRecoveryLeaseId: epoch.leaseId,
      filesystemRecoverySourceHostId: epoch.sourceHostId,
    } }, tx);
    const [updated] = await tx.update(juicefsVolumeOperations).set({ state: 'dispatched', commandId, completedAt: null,
      manualRequiredAt: null, manualResolution: null, error: null, attempt: operation.attempt + 1, updatedAt: new Date() })
      .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, operation.state))).returning();
    if (!updated) return refuse('juicefs_create_cleanup_fence_changed', 'create changed during cancellation admission');
    await tx.update(volumes).set({ writeLocked: true }).where(eq(volumes.id, volume.id));
    return { operation: updated, hostId: host.id, replayed: false };
  });
}

export function safeUnmaterializedCreateResult(row: {
  id?: string; org_id?: string; volume_id: string | null; expected?: Record<string, unknown> | null;
  payload?: Record<string, unknown> | null; result: Record<string, unknown> | null;
}): Record<string, unknown> | null {
  const result = row.result ?? {}, payload = row.payload ?? {}, expected = row.expected ?? {};
  if (!Number.isSafeInteger(expected.volumeGeneration) || Number(expected.volumeGeneration) <= 0
    || payload.cancelUnmaterialized !== true || result.unmaterialized !== true || result.cancelled !== true
    || result.originalOperationId !== payload.operationId || (row.id !== undefined && result.originalOperationId !== row.id)
    || result.organizationId !== row.org_id || result.volumeId !== row.volume_id
    || String(result.volumeGeneration) !== String(expected.volumeGeneration)
    || result.namespaceFingerprint !== payload.namespaceFingerprint
    || typeof result.namespaceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(result.namespaceFingerprint)
    || typeof payload.filesystemRecoveryIncidentId !== 'string' || !payload.filesystemRecoveryIncidentId
    || typeof payload.filesystemRecoveryLeaseId !== 'string' || !payload.filesystemRecoveryLeaseId
    || result.filesystemRecoveryIncidentId !== payload.filesystemRecoveryIncidentId
    || result.filesystemRecoveryLeaseId !== payload.filesystemRecoveryLeaseId) return null;
  return { unmaterialized: true, cancelled: true, originalOperationId: result.originalOperationId,
    organizationId: result.organizationId, volumeId: result.volumeId, volumeGeneration: result.volumeGeneration,
    namespaceFingerprint: result.namespaceFingerprint, filesystemRecoveryIncidentId: result.filesystemRecoveryIncidentId,
    filesystemRecoveryLeaseId: result.filesystemRecoveryLeaseId };
}
