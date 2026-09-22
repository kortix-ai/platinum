import { juicefsNamespace } from './juicefsEnvironment';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsHostEnrollments,
  juicefsRecoveryHandoffs, juicefsVolumeOperations, volumeAttachments, volumes } from './db/schema';
import { canonicalJson, sha256hex } from './idempotency';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { JUICEFS_GIB, lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { getOrCreateJuicefsOperation } from './juicefsVolumeOperations';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Journal = typeof juicefsRecoveryHandoffs.$inferSelect;
type Volume = typeof volumes.$inferSelect;
type Attachment = typeof volumeAttachments.$inferSelect;
type Operation = typeof juicefsVolumeOperations.$inferSelect;
type Command = typeof hostCommands.$inferSelect;
type Epoch = typeof juicefsFilesystemRecoveryEpochs.$inferSelect;
type Participant = { attachmentId: string; sandboxId: string; hostId: string; attachEpoch: number; mountPath: string };
type Identity = Record<string, unknown> & {
  organizationId: string; volumeId: string; volumeGeneration: number; namespaceFingerprint: string; quotaBytes: number; inodeQuota: number;
  previousIncidentId: string; previousQuotaRepairLeaseId: string; previousRecoveryOperationId: string; previousSourceHostId: string;
  nextIncidentId: string; nextQuotaRepairLeaseId: string; nextSourceHostId: string;
  nextPreviousRootGeneration: string; nextRootGeneration: string; nextAgentGeneration: string;
  attachments: Participant[]; hostIds: string[];
};
const HANDOFF = 'volume.juicefs_quota_recovery_handoff', STATUS = 'volume.juicefs_status';
const MAX_STATUS = 6;
const QUOTA_STAGES = ['volume.juicefs_root_recovery_conservative_init', 'volume.juicefs_quota_repair', 'volume.juicefs_quota_repair_ack',
  'volume.juicefs_git_project_quota_repair', 'volume.juicefs_git_project_quota_repair_ack', 'volume.juicefs_root_recovery_incident_ack'];
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const matches = (expected: Record<string, unknown>, actual: Record<string, unknown>) => Object.entries(expected).every(([key, value]) => actual[key] === value);
function fail(code: string): never { throw new JuicefsRecoveryHandoffError(code); }

export class JuicefsRecoveryHandoffError extends Error {
  constructor(readonly code: string) { super(code); }
}

function participant(attachment: Attachment): Participant {
  return { attachmentId: attachment.id, sandboxId: attachment.sandboxId, hostId: attachment.hostId!,
    attachEpoch: attachment.attachEpoch, mountPath: attachment.mountPath };
}

/** A CP 'detached' projection is not sufficient. Keep the authenticated,
 * exact old quiesce operation/command as the provenance of each inherited
 * absence proof; never synthesize a succeeded child under the new lease. */
export function exactQuotaQuiesceProof(volume: Volume, attachment: Attachment, operation: Operation, lease: string, epoch: number): boolean {
  const expected = object(operation.expected), result = object(operation.result);
  return operation.kind === 'quiesce' && operation.state === 'succeeded' && !operation.manualRequiredAt && !!operation.commandId
    && operation.orgId === volume.orgId && operation.volumeId === volume.id && operation.attachmentId === attachment.id
    && operation.hostId === attachment.hostId && expected.volumeId === volume.id && expected.attachmentId === attachment.id
    && expected.sandboxId === attachment.sandboxId && expected.mountPath === attachment.mountPath
    && expected.volumeGeneration === volume.generation && expected.attachEpoch === epoch
    && expected.quotaRepairLeaseId === lease && expected.namespaceFingerprint === volume.storageConfigFingerprint
    && expected.quotaBytes === volume.sizeGb * JUICEFS_GIB && expected.inodeQuota === volume.inodeQuota
    && result.volumeId === volume.id && result.attachmentId === attachment.id && result.attachEpoch === epoch
    && result.detached === true && result.quiesced === true;
}

/** Call under epoch -> org -> root -> attachment locks. Adoption is immutable;
 * the old receipt remains valid only for the captured participant and exact
 * successor parent. It is not a generic permission to reuse older detach. */
export async function inheritedQuotaQuiesceProof(tx: Tx, volume: Volume, attachment: Attachment, priorEpoch = attachment.attachEpoch): Promise<Operation | null> {
  const parentExpected = volume.juicefsQuotaRecoveryOperationId ? (await tx.select({ expected: juicefsVolumeOperations.expected })
    .from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId)).limit(1))[0]?.expected : null;
  const handoffId = object(parentExpected).recoveryHandoffId;
  if (typeof handoffId !== 'string') return null;
  const [journal] = await tx.select().from(juicefsRecoveryHandoffs).where(and(eq(juicefsRecoveryHandoffs.id, handoffId),
    eq(juicefsRecoveryHandoffs.state, 'adopted'), eq(juicefsRecoveryHandoffs.successorOperationId, volume.juicefsQuotaRecoveryOperationId!))).limit(1);
  if (!journal || journal.volumeId !== volume.id || journal.orgId !== volume.orgId || journal.nextLeaseId !== volume.juicefsQuotaRecoveryLeaseId) return null;
  const identity = journal.identity as Identity;
  if (!matches({ volumeGeneration: volume.generation, namespaceFingerprint: volume.storageConfigFingerprint,
    quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, nextIncidentId: volume.juicefsQuotaRecoveryIncidentId,
    nextSourceHostId: volume.juicefsQuotaRecoveryHostId }, identity)) return null;
  const captured = journal.drainProofs?.find(proof => proof.attachmentId === attachment.id && proof.attachEpoch === priorEpoch
    && proof.hostId === attachment.hostId && proof.sandboxId === attachment.sandboxId && proof.mountPath === attachment.mountPath);
  if (!captured || typeof captured.operationId !== 'string') return null;
  const [proof] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, captured.operationId)).limit(1);
  return proof && proof.commandId === captured.commandId && exactQuotaQuiesceProof(volume, attachment, proof, identity.previousQuotaRepairLeaseId, priorEpoch)
    ? proof : null;
}

/** A delayed v0 source can repeat the old quota child list after the immutable
 * handoff has adopted its successor. Ignore only that fully authenticated old
 * report; it must not be able to reopen the singleton or turn a new root-loss
 * envelope into a harmless duplicate. This is called for quota children only,
 * never for the mandatory root envelope. */
export async function isSupersededAdoptedQuotaSignal(tx: Tx, input: {
  hostId: string; volumeId: string; organizationId: string; incidentId: string;
  volumeGeneration: string; quotaBytes: number; inodeQuota: number;
  previousRootGeneration: string; rootGeneration: string; agentGeneration: string;
}): Promise<boolean> {
  // This helper runs while the caller holds the singleton epoch row. These are
  // deliberately plain reads: taking a volume lock here before the epoch lock
  // would invert the recovery-wide epoch -> org -> volume lock order.
  const [volume] = await tx.select().from(volumes).where(and(eq(volumes.id, input.volumeId), eq(volumes.orgId, input.organizationId))).limit(1);
  if (!volume || volume.juicefsQuotaRecoveryOperationId === null) return false;
  const [successor] = await tx.select({ expected: juicefsVolumeOperations.expected }).from(juicefsVolumeOperations)
    .where(eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId)).limit(1);
  const handoffId = object(successor?.expected).recoveryHandoffId;
  if (typeof handoffId !== 'string') return false;
  const [journal] = await tx.select().from(juicefsRecoveryHandoffs).where(and(eq(juicefsRecoveryHandoffs.id, handoffId),
    eq(juicefsRecoveryHandoffs.state, 'adopted'), eq(juicefsRecoveryHandoffs.successorOperationId, volume.juicefsQuotaRecoveryOperationId))).limit(1);
  if (!journal) return false;
  const identity = journal.identity as Identity;
  if (!matches({ volumeId: input.volumeId, organizationId: input.organizationId, previousSourceHostId: input.hostId,
    previousIncidentId: input.incidentId, volumeGeneration: Number(input.volumeGeneration), quotaBytes: input.quotaBytes,
    inodeQuota: input.inodeQuota }, identity)) return false;
  const [previous] = await tx.select({ expected: juicefsVolumeOperations.expected }).from(juicefsVolumeOperations)
    .where(eq(juicefsVolumeOperations.id, journal.previousOperationId)).limit(1);
  return matches({ previousRootGeneration: input.previousRootGeneration, rootGeneration: input.rootGeneration,
    agentGeneration: input.agentGeneration, sourceHostId: input.hostId, quotaRepairIncidentId: input.incidentId,
    volumeGeneration: Number(input.volumeGeneration), quotaBytes: input.quotaBytes, inodeQuota: input.inodeQuota }, object(previous?.expected));
}

function assertEpoch(epoch: Epoch | undefined, input: { incidentId: string; sourceHostId: string; leaseId: string }): asserts epoch is Epoch {
  if (!epoch || epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId) fail('juicefs_handoff_epoch_changed');
  if (epoch.state !== 'repairing' || !epoch.rootsFencedAt || epoch.incidentAckCommandId || epoch.incidentAcknowledgedAt
    || ![epoch.previousRootGeneration, epoch.rootGeneration, epoch.agentGeneration].every(value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value))) {
    fail('juicefs_handoff_requires_pre_repair_epoch');
  }
}

/** The retry request carries the public authority tuple.  Root generations
 * are intentionally read from the current singleton and compared to the
 * journal too: a restarted root with a reused incident/lease is not the same
 * recovery authority. Unlike assertEpoch this also permits an already-adopted
 * successor whose epoch has moved on to normal quiescing. */
function assertJournalEpoch(identity: Identity, epoch: Epoch | undefined, input: { incidentId: string; sourceHostId: string; leaseId: string }) {
  if (!epoch || epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId
    || !matches({ nextIncidentId: epoch.incidentId, nextSourceHostId: epoch.sourceHostId, nextQuotaRepairLeaseId: epoch.leaseId,
      nextPreviousRootGeneration: epoch.previousRootGeneration, nextRootGeneration: epoch.rootGeneration,
      nextAgentGeneration: epoch.agentGeneration }, identity)) fail('juicefs_handoff_epoch_changed');
}

async function assertNoQuotaStages(tx: Tx, identity: Identity): Promise<void> {
  // Parent attempt=0 proves it never issued a stage even if queue retention
  // removed historical commands. The queue query also catches orphan/legacy
  // stage commands not represented by the parent's current command pointer.
  const issued = await tx.select({ id: hostCommands.id }).from(hostCommands).where(and(inArray(hostCommands.op, QUOTA_STAGES), or(
    sql`${hostCommands.payload}->>'quotaRepairLeaseId' = ${identity.nextQuotaRepairLeaseId}`,
    sql`${hostCommands.payload}->>'incidentId' = ${identity.nextIncidentId}`,
    and(sql`${hostCommands.payload}->>'volumeId' = ${identity.volumeId}`, or(
      sql`${hostCommands.payload}->>'quotaRepairLeaseId' = ${identity.previousQuotaRepairLeaseId}`,
      sql`${hostCommands.payload}->>'operationId' IN (${identity.previousRecoveryOperationId}, ${`${identity.previousRecoveryOperationId}-conservative-init`}, ${`${identity.previousRecoveryOperationId}-repair`}, ${`${identity.previousRecoveryOperationId}-ack`})`,
    )),
  ))).limit(1);
  const started = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
    inArray(juicefsVolumeOperations.kind, ['quota_repair', 'git_project_quota_repair']),
    sql`${juicefsVolumeOperations.expected}->>'quotaRepairLeaseId' = ${identity.nextQuotaRepairLeaseId}`,
    sql`(${juicefsVolumeOperations.attempt} > 0 OR ${juicefsVolumeOperations.commandId} IS NOT NULL OR ${juicefsVolumeOperations.result} IS NOT NULL)`,
  )).limit(1);
  if (issued.length || started.length) fail('juicefs_handoff_quota_stage_already_issued');
}

async function fleet(tx: Tx, identity: Pick<Identity, 'namespaceFingerprint' | 'previousSourceHostId' | 'nextSourceHostId' | 'attachments'>): Promise<string[]> {
  const [bootstrap] = await tx.select().from(juicefsFilesystemBootstraps).where(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace())).limit(1);
  if (!bootstrap || bootstrap.state !== 'ready' || bootstrap.configFingerprint !== identity.namespaceFingerprint) fail('juicefs_handoff_namespace_changed');
  const enrollments = await tx.select().from(juicefsHostEnrollments).where(eq(juicefsHostEnrollments.namespace, juicefsNamespace())).orderBy(juicefsHostEnrollments.hostId);
  if (!enrollments.length || enrollments.length > 100 || enrollments.some(enrollment => enrollment.state !== 'succeeded')) fail('juicefs_handoff_fleet_unproven');
  const hostIds = enrollments.map(enrollment => enrollment.hostId).sort();
  if ([identity.previousSourceHostId, identity.nextSourceHostId, ...identity.attachments.map(a => a.hostId)].some(id => !hostIds.includes(id))) fail('juicefs_handoff_fleet_unproven');
  // Host rows are deliberately acquired last; command dispatch/admission
  // takes org/root before host too. A v0 source must retain proven enrollment
  // and the exact currently configured bootstrap carrier.
  const members = await tx.select().from(hosts).where(inArray(hosts.id, hostIds)).orderBy(hosts.id).for('share');
  if (members.length !== hostIds.length || members.some(host => host.state !== 'ready' || !host.lastHeartbeat || host.lastHeartbeat < new Date(Date.now() - 60_000)
    || object(host.metadata).juicefsQuotaHandoffV !== 1
    || !((host.juicefsVolumeV >= 3 && host.juicefsConfigFingerprint === identity.namespaceFingerprint)
      || (host.juicefsBootstrapV >= 1 && host.juicefsBootstrapConfigFingerprint === bootstrap.bootstrapConfigFingerprint)))) fail('juicefs_handoff_host_unavailable');
  return hostIds;
}

async function lockRoot(tx: Tx, volumeId: string) {
  const [candidate] = await tx.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  if (!candidate) fail('juicefs_handoff_volume_missing');
  await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId);
  const [volume] = await tx.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1).for('update');
  if (!volume || volume.driver !== 'juicefs' || volume.deletedAt || volume.deletionStartedAt || !volume.writeLocked
    || !volume.inodeQuota || !volume.storageConfigFingerprint || !/^[a-f0-9]{64}$/.test(volume.storageConfigFingerprint)) fail('juicefs_handoff_volume_changed');
  const attachments = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, volume.id),
    eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
    or(isNull(volumeAttachments.detachedAt), sql`${volumeAttachments.quotaRepairLeaseId} IS NOT NULL`),
  )).orderBy(volumeAttachments.id).for('update');
  const operations = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.volumeId, volume.id)).orderBy(juicefsVolumeOperations.id).for('update');
  return { volume, attachments, operations };
}

function assertOldRoot(identity: Identity, root: Awaited<ReturnType<typeof lockRoot>>) {
  const { volume, attachments, operations } = root;
  if (!matches({ organizationId: volume.orgId, volumeId: volume.id, volumeGeneration: volume.generation,
    namespaceFingerprint: volume.storageConfigFingerprint, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
    previousIncidentId: volume.juicefsQuotaRecoveryIncidentId, previousQuotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId,
    previousSourceHostId: volume.juicefsQuotaRecoveryHostId, previousRecoveryOperationId: volume.juicefsQuotaRecoveryOperationId }, identity)
    || volume.juicefsQuotaRecoveryState !== 'manual_required') fail('juicefs_handoff_volume_changed');
  const parent = operations.find(operation => operation.id === identity.previousRecoveryOperationId);
  if (!parent || parent.kind !== 'quota_repair' || parent.orgId !== volume.orgId || parent.hostId !== identity.previousSourceHostId
    || parent.state !== 'failed' || parent.commandId || parent.attempt !== 0 || parent.result !== null
    || !matches({ volumeId: volume.id, organizationId: volume.orgId, volumeGeneration: volume.generation,
      quotaBytes: identity.quotaBytes, inodeQuota: identity.inodeQuota, namespaceFingerprint: identity.namespaceFingerprint,
      sourceHostId: identity.previousSourceHostId, quotaRepairIncidentId: identity.previousIncidentId, quotaRepairLeaseId: identity.previousQuotaRepairLeaseId }, object(parent.expected))) {
    fail('juicefs_handoff_original_parent_unproven');
  }
  if (attachments.length > 100 || attachments.some(a => !a.hostId || a.checkpointLeaseId || a.quotaRepairLeaseId !== identity.previousQuotaRepairLeaseId)
    || canonicalJson(attachments.map(participant)) !== canonicalJson(identity.attachments)) fail('juicefs_handoff_participants_changed');
  if (operations.some(operation => ['pending', 'dispatched', 'uncertain'].includes(operation.state)
    && !(operation.kind === 'quiesce' && object(operation.expected).quotaRepairLeaseId === identity.previousQuotaRepairLeaseId
      && attachments.some(a => a.id === operation.attachmentId && a.hostId === operation.hostId && a.attachEpoch === object(operation.expected).attachEpoch)))) fail('juicefs_handoff_writer_unresolved');
}

export async function requestJuicefsQuotaRecoveryHandoff(input: { volumeId: string; previousOperationId: string; incidentId: string; sourceHostId: string; leaseId: string }) {
  return db.transaction(async tx => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    const [existing] = await tx.select().from(juicefsRecoveryHandoffs).where(eq(juicefsRecoveryHandoffs.previousOperationId, input.previousOperationId)).limit(1).for('update');
    if (existing) {
      const identity = existing.identity as Identity;
      if (existing.volumeId !== input.volumeId || existing.nextLeaseId !== input.leaseId
        || !matches({ nextIncidentId: input.incidentId, nextSourceHostId: input.sourceHostId,
          previousRecoveryOperationId: input.previousOperationId }, identity)) fail('juicefs_handoff_authority_changed');
      assertJournalEpoch(identity, epoch, input);
      // A completed adoption has replaced the old lock/parent on purpose.
      // Its idempotent replay proves the immutable journal, not a lock that
      // no longer belongs to the old failed operation.
      if (existing.state === 'adopted') return { id: existing.id, state: existing.state };
    }
    if (!epoch || epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId) fail('juicefs_handoff_epoch_changed');
    const root = await lockRoot(tx, input.volumeId);
    assertEpoch(epoch, input);
    const { volume, attachments } = root;
    if (!volume.juicefsQuotaRecoveryIncidentId || !volume.juicefsQuotaRecoveryLeaseId || !volume.juicefsQuotaRecoveryHostId
      || volume.juicefsQuotaRecoveryIncidentId === epoch.incidentId
      || volume.juicefsQuotaRecoveryLeaseId === epoch.leaseId || volume.juicefsQuotaRecoveryOperationId !== input.previousOperationId) fail('juicefs_handoff_not_applicable');
    const identity: Identity = existing?.identity as Identity ?? {
      organizationId: volume.orgId, volumeId: volume.id, volumeGeneration: volume.generation,
      namespaceFingerprint: volume.storageConfigFingerprint!, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota!,
      previousIncidentId: volume.juicefsQuotaRecoveryIncidentId, previousQuotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId,
      previousRecoveryOperationId: input.previousOperationId, previousSourceHostId: volume.juicefsQuotaRecoveryHostId,
      nextIncidentId: epoch.incidentId, nextQuotaRepairLeaseId: epoch.leaseId, nextSourceHostId: epoch.sourceHostId,
      nextPreviousRootGeneration: epoch.previousRootGeneration!, nextRootGeneration: epoch.rootGeneration!, nextAgentGeneration: epoch.agentGeneration!,
      attachments: attachments.map(participant), hostIds: [],
    };
    if (existing) assertJournalEpoch(identity, epoch, input);
    assertOldRoot(identity, root);
    await assertNoQuotaStages(tx, identity);
    const hostIds = await fleet(tx, identity);
    if (existing && canonicalJson(hostIds) !== canonicalJson(identity.hostIds)) fail('juicefs_handoff_fleet_changed');
    if (existing) {
      if (existing.state === 'manual_required') {
        // Re-enter the same host operation only via explicit exact-identity
        // status. Retrying the endpoint never invents another retirement ID.
        const commands = { ...existing.commands };
        if (existing.drainProofs) for (const hostId of hostIds) {
          const [command] = await tx.select().from(hostCommands).where(eq(hostCommands.id, commands[hostId] ?? '')).limit(1).for('update');
          if (!command || verifiedHandoffResult(existing, hostId, command) || ['pending', 'in_progress'].includes(command.status)) continue;
          if (!handoffCommandMatches(existing, hostId, command)) fail('juicefs_handoff_command_changed');
          commands[hostId] = await enqueueStatus(tx, existing, hostId, command, true);
        }
        await tx.update(juicefsRecoveryHandoffs).set({ state: existing.drainProofs ? 'retiring' : 'draining', commands,
          error: null, updatedAt: new Date() }).where(eq(juicefsRecoveryHandoffs.id, existing.id));
      }
      return { id: existing.id, state: existing.drainProofs ? 'retiring' : 'draining' };
    }
    identity.hostIds = hostIds;
    const id = `jfh_${ulid()}`;
    await tx.insert(juicefsRecoveryHandoffs).values({ id, orgId: volume.orgId, volumeId: volume.id,
      previousOperationId: input.previousOperationId, nextLeaseId: epoch.leaseId, identity });
    return { id, state: 'draining' };
  });
}

function handoffPayload(journal: Journal, hostId: string): Record<string, unknown> {
  const identity = journal.identity as Identity;
  const { previousSourceHostId: ignoredSource, attachments: ignoredAttachments, hostIds: ignoredHosts, ...payload } = identity;
  return { ...payload, operationId: `${journal.id}-${sha256hex(hostId).slice(0, 24)}`, attachmentManifestDigest: journal.attachmentManifestDigest };
}

function handoffCommandMatches(journal: Journal, hostId: string, command: Command): boolean {
  return journal.commands[hostId] === command.id && command.hostId === hostId && !command.sandboxId
    && (command.op === HANDOFF || (command.op === STATUS && object(command.payload).kind === 'quota_recovery_handoff'))
    && matches(handoffPayload(journal, hostId), object(command.payload));
}

function verifiedHandoffResult(journal: Journal, hostId: string, command: Command): boolean {
  if (command.status !== 'done' || !handoffCommandMatches(journal, hostId, command)) return false;
  const expected = handoffPayload(journal, hostId);
  let result = object(command.result);
  if (command.op === STATUS) {
    if (!matches({ operationId: expected.operationId, kind: 'quota_recovery_handoff', commandOp: HANDOFF, state: 'succeeded',
      organizationId: expected.organizationId, volumeId: expected.volumeId, namespaceFingerprint: expected.namespaceFingerprint }, result)
      || String(result.volumeGeneration) !== String(expected.volumeGeneration)
      || ['attachmentId', 'snapshotId', 'workspaceId', 'targetVolumeId', 'checkpointId', 'projectId'].some(key => result[key] !== undefined && result[key] !== '')) return false;
    result = object(result.result);
  }
  return matches({ ...expected, volumeGeneration: String(expected.volumeGeneration) }, { ...result, volumeGeneration: String(result.volumeGeneration) })
    && result.previousLeaseRetired === true && result.noWriters === true && result.handoffComplete === true;
}

async function enqueueStatus(tx: Tx, journal: Journal, hostId: string, command: Command, explicit = false): Promise<string> {
  const attempt = Number(object(command.payload).handoffStatusAttempt) || 0;
  return enqueueHostCommand({ hostId, sandboxId: null, op: STATUS, payload: { ...handoffPayload(journal, hostId), kind: 'quota_recovery_handoff',
    handoffStatusAttempt: Math.min(attempt + 1, MAX_STATUS), ...(explicit ? { resumeManual: true } : {}) } }, tx);
}

/** Bounded worker; no host I/O while locks are held. A crash retains either
 * original drain commands, immutable host retirement commands, or the atomic
 * adopted successor -- never an unfenced gap between owners. */
export async function advanceJuicefsQuotaRecoveryHandoffs(limit = 20): Promise<number> {
  const candidates = await db.select().from(juicefsRecoveryHandoffs).where(inArray(juicefsRecoveryHandoffs.state, ['draining', 'retiring']))
    .orderBy(juicefsRecoveryHandoffs.createdAt).limit(Math.min(Math.max(limit, 0), 50));
  let advanced = 0;
  for (const candidate of candidates) {
    const wake: string[] = [];
    try {
      const changed = await db.transaction(async tx => {
        const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
        const root = await lockRoot(tx, candidate.volumeId);
        const [journal] = await tx.select().from(juicefsRecoveryHandoffs).where(eq(juicefsRecoveryHandoffs.id, candidate.id)).limit(1).for('update');
        if (!journal || !['draining', 'retiring'].includes(journal.state)) return false;
        const identity = journal.identity as Identity;
        assertEpoch(epoch, { incidentId: identity.nextIncidentId, sourceHostId: identity.nextSourceHostId, leaseId: identity.nextQuotaRepairLeaseId });
        if (!matches({ nextPreviousRootGeneration: epoch.previousRootGeneration, nextRootGeneration: epoch.rootGeneration, nextAgentGeneration: epoch.agentGeneration }, identity)) fail('juicefs_handoff_epoch_changed');
        assertOldRoot(identity, root);
        await assertNoQuotaStages(tx, identity);
        if (canonicalJson(await fleet(tx, identity)) !== canonicalJson(identity.hostIds)) fail('juicefs_handoff_fleet_changed');
        const { volume, attachments, operations } = root;
        const proofs: Record<string, unknown>[] = [];
        for (const attachment of attachments) {
          const proof = operations.find(operation => exactQuotaQuiesceProof(volume, attachment, operation, identity.previousQuotaRepairLeaseId, attachment.attachEpoch)
            && operation.commandId === attachment.operationCommandId);
          if (attachment.state === 'detached' && attachment.detachedAt && proof) {
            proofs.push({ ...participant(attachment), operationId: proof.id, commandId: proof.commandId });
            continue;
          }
          if (journal.state !== 'draining') fail('juicefs_handoff_drain_proof_changed');
          const children = operations.filter(operation => operation.kind === 'quiesce' && operation.attachmentId === attachment.id
            && object(operation.expected).quotaRepairLeaseId === identity.previousQuotaRepairLeaseId && object(operation.expected).attachEpoch === attachment.attachEpoch);
          if (children.some(operation => operation.state === 'uncertain' || operation.manualRequiredAt || ['failed', 'cancelled'].includes(operation.state))) fail('juicefs_handoff_quiesce_requires_resolution');
          if (children.length || attachment.state === 'detaching') return false;
          if (attachment.detachedAt || !(attachment.state === 'attached' || (attachment.state === 'pending' && !attachment.operationCommandId))) fail('juicefs_handoff_drain_unproven');
          const request = { attachmentId: attachment.id, volumeId: volume.id, sandboxId: attachment.sandboxId,
            volumeGeneration: volume.generation, attachEpoch: attachment.attachEpoch, quotaRepairLeaseId: identity.previousQuotaRepairLeaseId };
          const child = await getOrCreateJuicefsOperation(tx, { orgId: volume.orgId, kind: 'quiesce',
            idempotencyKey: `quota-repair-quiesce:${identity.previousRecoveryOperationId}:${attachment.id}:${attachment.attachEpoch}`,
            request, expected: { ...request, mountPath: attachment.mountPath, quotaBytes: identity.quotaBytes,
              inodeQuota: identity.inodeQuota, namespaceFingerprint: identity.namespaceFingerprint },
            volumeId: volume.id, attachmentId: attachment.id, hostId: attachment.hostId });
          if (!child.created) fail('juicefs_handoff_quiesce_requires_resolution');
          // A failed-start/deleted sandbox projection cannot cancel recovery
          // cleanup. The exact guest identity is in the payload, not envelope.
          const commandId = await enqueueHostCommand({ hostId: attachment.hostId!, sandboxId: null, op: 'volume.juicefs_quiesce', payload: {
            ...child.row.expected!, operationId: child.row.id, organizationId: volume.orgId } }, tx);
          await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, child.row.id));
          await tx.update(volumeAttachments).set({ state: 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() }).where(eq(volumeAttachments.id, attachment.id));
          wake.push(attachment.hostId!);
          return true;
        }
        if (journal.state === 'draining') {
          const digest = sha256hex(canonicalJson({ identity, proofs }));
          const bound = { ...journal, drainProofs: proofs, attachmentManifestDigest: digest };
          const commands: Record<string, string> = {};
          for (const hostId of identity.hostIds) {
            commands[hostId] = await enqueueHostCommand({ hostId, sandboxId: null, op: HANDOFF, payload: handoffPayload(bound, hostId) }, tx);
            wake.push(hostId);
          }
          await tx.update(juicefsRecoveryHandoffs).set({ state: 'retiring', drainProofs: proofs, attachmentManifestDigest: digest, commands, updatedAt: new Date() })
            .where(eq(juicefsRecoveryHandoffs.id, journal.id));
          return true;
        }
        if (canonicalJson(proofs) !== canonicalJson(journal.drainProofs) || sha256hex(canonicalJson({ identity, proofs })) !== journal.attachmentManifestDigest) fail('juicefs_handoff_drain_proof_changed');
        const commands = { ...journal.commands };
        let allVerified = true;
        for (const hostId of identity.hostIds) {
          const [command] = await tx.select().from(hostCommands).where(eq(hostCommands.id, commands[hostId] ?? '')).limit(1).for('update');
          if (!command || !handoffCommandMatches(journal, hostId, command)) fail('juicefs_handoff_command_changed');
          if (verifiedHandoffResult(journal, hostId, command)) continue;
          allVerified = false;
          if (['pending', 'in_progress'].includes(command.status)) continue;
          const receipt = object(command.result), attempt = Number(object(command.payload).handoffStatusAttempt) || 0;
          if (command.status === 'done' && command.op === HANDOFF) fail('juicefs_handoff_result_unproven');
          if (command.op === STATUS && (receipt.state === 'succeeded' || receipt.state === 'manual_required' || attempt >= MAX_STATUS)) fail('juicefs_handoff_result_unproven');
          if (command.op === STATUS && command.finishedAt && command.finishedAt > new Date(Date.now() - 15_000)) continue;
          commands[hostId] = await enqueueStatus(tx, journal, hostId, command);
          wake.push(hostId);
        }
        if (!allVerified) {
          if (wake.length) await tx.update(juicefsRecoveryHandoffs).set({ commands, updatedAt: new Date() }).where(eq(juicefsRecoveryHandoffs.id, journal.id));
          return wake.length > 0;
        }
        const request = { volumeId: volume.id, incidentId: identity.nextIncidentId, conservative: true };
        const successor = await getOrCreateJuicefsOperation(tx, { orgId: volume.orgId, kind: 'quota_repair',
          idempotencyKey: `quota-recovery:${identity.nextIncidentId}:${volume.id}`, request,
          expected: { ...request, organizationId: volume.orgId, volumeGeneration: volume.generation, quotaBytes: identity.quotaBytes,
            inodeQuota: identity.inodeQuota, namespaceFingerprint: identity.namespaceFingerprint, sourceHostId: identity.nextSourceHostId,
            quotaRepairIncidentId: identity.nextIncidentId, quotaRepairLeaseId: identity.nextQuotaRepairLeaseId,
            previousRootGeneration: identity.nextPreviousRootGeneration, rootGeneration: identity.nextRootGeneration, agentGeneration: identity.nextAgentGeneration,
            recoveryHandoffId: journal.id }, volumeId: volume.id, hostId: identity.nextSourceHostId });
        if (!successor.created) fail('juicefs_handoff_successor_already_exists');
        await tx.update(volumes).set({ juicefsQuotaRecoveryIncidentId: identity.nextIncidentId, juicefsQuotaRecoveryHostId: identity.nextSourceHostId,
          juicefsQuotaRecoveryLeaseId: identity.nextQuotaRepairLeaseId, juicefsQuotaRecoveryOperationId: successor.row.id,
          juicefsQuotaRecoveryState: 'quiescing', juicefsQuotaRecoveryStartedAt: new Date(), writeLocked: true }).where(eq(volumes.id, volume.id));
        if (attachments.length) await tx.update(volumeAttachments).set({ quotaRepairLeaseId: identity.nextQuotaRepairLeaseId, updatedAt: new Date() })
          .where(inArray(volumeAttachments.id, attachments.map(a => a.id)));
        await tx.update(juicefsRecoveryHandoffs).set({ state: 'adopted', successorOperationId: successor.row.id, completedAt: new Date(), updatedAt: new Date() })
          .where(eq(juicefsRecoveryHandoffs.id, journal.id));
        return true;
      });
      if (changed) advanced++;
      for (const hostId of wake) wakeHost(hostId);
    } catch (error) {
      if (!(error instanceof JuicefsRecoveryHandoffError)) throw error;
      // Availability is expected during a host restart, not evidence that the
      // immutable handoff is invalid. Every other mismatch stays inspectable.
      if (error.code === 'juicefs_handoff_host_unavailable') continue;
      await db.update(juicefsRecoveryHandoffs).set({ state: 'manual_required', error: error.code, updatedAt: new Date() })
        .where(and(eq(juicefsRecoveryHandoffs.id, candidate.id), inArray(juicefsRecoveryHandoffs.state, ['draining', 'retiring'])));
    }
  }
  return advanced;
}
