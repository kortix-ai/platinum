import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { wakeHost } from './commandWake';
import { db } from './db/client';
import {
  hostCommands, juicefsFilesystemRecoveryEpochs, juicefsFilesystemRecoveryEvidenceAttempts,
  juicefsFilesystemRecoveryEvidenceSubmissions, juicefsFilesystemRecoveryMaintenanceMembers,
  juicefsFilesystemRecoveryParticipants, juicefsFilesystemRecoveryResourceObligations,
  juicefsFilesystemRecoveryRoundObservations, juicefsFilesystemRecoveryRounds, juicefsHostEnrollments,
} from './db/schema';
import { JUICEFS_RECOVERY_ABSENCE_COMMAND_OP, parseJuicefsRecoveryAbsenceEvidence, type JuicefsRecoveryAbsenceRequest } from './juicefsRecoveryAbsenceEvidence';

export const JUICEFS_RECOVERY_ABSENCE_MAX_SUBMISSIONS = 8;
export const JUICEFS_RECOVERY_ABSENCE_MAX_REQUEST_BYTES = 16 * 1024;
export const JUICEFS_RECOVERY_ABSENCE_MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
const GENERATION = /^(?:0|[1-9][0-9]{0,18})$/;
const hex = (value: string) => createHash('sha256').update(value).digest('hex');
const utf8 = (value: string) => new TextEncoder().encode(value).byteLength;

/** Bounded, key-sorted JSON: JSONB may reorder keys, so JSON.stringify is not
 * a durable request or snapshot identity. */
function stableJson(value: unknown, limit: number): string | null {
  const seen = new Set<object>(); const chunks: string[] = [];
  let bytes = 0, nodes = 0;
  const append = (part: string) => { const size = utf8(part); if (bytes + size > limit) throw new Error('limit'); bytes += size; chunks.push(part); };
  const encode = (current: unknown, depth: number): void => {
    if (++nodes > 32_768 || depth > 64) throw new Error('limit');
    if (current === null || typeof current === 'boolean' || typeof current === 'number' || typeof current === 'string') {
      if (typeof current === 'number' && !Number.isFinite(current)) throw new Error('invalid');
      if (typeof current === 'string' && current.length > limit - bytes) throw new Error('limit');
      const encoded = JSON.stringify(current); if (encoded === undefined) throw new Error('invalid'); append(encoded); return;
    }
    if (!current || typeof current !== 'object' || seen.has(current)) throw new Error('invalid');
    seen.add(current);
    if (Array.isArray(current)) { append('['); for (let i = 0; i < current.length; i++) { if (i) append(','); encode(current[i], depth + 1); } append(']'); seen.delete(current); return; }
    append('{'); let first = true;
    for (const key of Object.keys(current as Record<string, unknown>).sort()) {
      const item = (current as Record<string, unknown>)[key]; if (item === undefined) continue;
      if (!first) append(','); first = false; encode(key, depth + 1); append(':'); encode(item, depth + 1);
    }
    append('}'); seen.delete(current);
  };
  try { encode(value, 0); return chunks.join(''); } catch { return null; }
}
const stableHash = (value: unknown, limit: number) => { const encoded = stableJson(value, limit); return encoded === null ? null : hex(encoded); };
const sameIds = (left: string[], right: string[]) => left.length === right.length && left.every((value, index) => value === right[index]);
const validExpected = (request: unknown): request is JuicefsRecoveryAbsenceRequest => {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const value = request as Record<string, unknown>;
  const ids = ['operationId', 'attempt', 'roundId', 'globalIncidentId', 'localIncidentId', 'sourceHostId', 'recoveryLeaseId', 'executingHostId', 'filesystemUuid'];
  const hashes = ['fleetDigest', 'participantDigest', 'obligationDigest', 'namespaceFingerprint'];
  const generations = ['previousRootGeneration', 'rootGeneration', 'agentGeneration'];
  const allowed = new Set(['action', ...ids, ...hashes, ...generations, 'frozenAggregateDigest']);
  return Object.keys(value).every(key => allowed.has(key)) && value.action === 'prove' && (value.frozenAggregateDigest === undefined || value.frozenAggregateDigest === '')
    && ids.every(field => typeof value[field] === 'string' && ID.test(value[field] as string))
    && hashes.every(field => typeof value[field] === 'string' && HASH.test(value[field] as string))
    && generations.every(field => typeof value[field] === 'string' && GENERATION.test(value[field] as string))
    && stableJson(value, JUICEFS_RECOVERY_ABSENCE_MAX_REQUEST_BYTES) !== null;
};
const hashItems = (prefix: 'missing' | 'conflict' | 'unsupported', items: readonly string[]) => items.slice(0, 1024).map(item => `${prefix}:${hex(item)}`);
const safeEvidence = (evidence: ReturnType<typeof parseJuicefsRecoveryAbsenceEvidence>) => evidence.envelopeValid && evidence.receipt ? {
  operationId: evidence.receipt.operationId, attempt: evidence.receipt.attempt, roundId: evidence.receipt.roundId,
  inventoryDigest: evidence.computedInventoryDigest, perHostProofDigest: evidence.computedPerHostProofDigest,
  inventoryCounts: evidence.inventoryCounts, inventoryEntries: evidence.inventoryEntries, completeRecoveryCoverage: false,
} : null;

function certifiedParticipant(observation: unknown, participant: typeof juicefsFilesystemRecoveryParticipants.$inferSelect): boolean {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) return false;
  const value = observation as Record<string, unknown>;
  return value.incidentId === participant.localIncidentId && value.previousRootGeneration === participant.localPreviousRootGeneration
    && value.rootGeneration === participant.localRootGeneration && value.agentGeneration === participant.originalAgentGeneration
    && value.quotaRecoveryManifestComplete === participant.quotaRecoveryManifestComplete && value.rootTransportRecoveryManifestComplete === participant.rootTransportRecoveryManifestComplete
    && value.gitQuotaRecoveryManifestComplete === participant.gitQuotaRecoveryManifestComplete && value.quotaRecoveryCount === participant.quotaRecoveryCount
    && value.rootTransportRecoveryCount === participant.rootTransportRecoveryCount && value.gitQuotaRecoveryCount === participant.gitQuotaRecoveryCount
    && value.quotaRecoveryDigest === participant.quotaRecoveryDigest && value.rootTransportRecoveryDigest === participant.rootTransportRecoveryDigest && value.gitQuotaRecoveryDigest === participant.gitQuotaRecoveryDigest;
}

export type JuicefsRecoveryAbsenceProveIssueInput = { roundId: string; hostId: string; operationId: string; attempt: string; expectedRequest: JuicefsRecoveryAbsenceRequest; };
export type JuicefsRecoveryAbsenceProveIssueResult = { commandId: string; attemptId: string; replay: boolean };
export type JuicefsRecoveryAbsenceCompletionResult = { handled: boolean; acknowledgement: string; outcome?: 'accepted' | 'rejected'; duplicate?: boolean; };

/** Issues a prove command only against CP-certified sealed evidence. It never
 * changes round, maintenance, freeze, repair, ACK, or release state. */
export async function issueJuicefsRecoveryAbsenceProve(input: JuicefsRecoveryAbsenceProveIssueInput): Promise<JuicefsRecoveryAbsenceProveIssueResult> {
  const expected = input.expectedRequest;
  if (!validExpected(expected) || expected.roundId !== input.roundId || expected.executingHostId !== input.hostId || expected.operationId !== input.operationId || expected.attempt !== input.attempt) throw new Error('juicefs_recovery_absence_request_invalid');
  const expectedHash = stableHash(expected, JUICEFS_RECOVERY_ABSENCE_MAX_REQUEST_BYTES);
  if (!expectedHash) throw new Error('juicefs_recovery_absence_request_invalid');
  const issued = await db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, 'development')).limit(1).for('update');
    await tx.execute(sql`LOCK TABLE ${juicefsHostEnrollments} IN SHARE ROW EXCLUSIVE MODE`);
    await tx.execute(sql`LOCK TABLE ${juicefsFilesystemRecoveryMaintenanceMembers} IN SHARE ROW EXCLUSIVE MODE`);
    const [round] = await tx.select().from(juicefsFilesystemRecoveryRounds).where(eq(juicefsFilesystemRecoveryRounds.id, input.roundId)).limit(1).for('update');
    if (!epoch || !round || round.state !== 'sealed' || epoch.state === 'completed' || round.globalIncidentId !== epoch.incidentId || round.recoveryLeaseId !== epoch.leaseId) throw new Error('juicefs_recovery_absence_round_inactive');
    const observations = await tx.select().from(juicefsFilesystemRecoveryRoundObservations).where(eq(juicefsFilesystemRecoveryRoundObservations.roundId, round.id)).orderBy(juicefsFilesystemRecoveryRoundObservations.hostId).for('update');
    const enrolled = await tx.select().from(juicefsHostEnrollments).where(and(eq(juicefsHostEnrollments.namespace, 'development'), eq(juicefsHostEnrollments.state, 'succeeded'))).orderBy(juicefsHostEnrollments.hostId).for('update');
    if (!sameIds(observations.map(row => row.hostId), enrolled.map(row => row.hostId))) throw new Error('juicefs_recovery_absence_members_changed');
    const observation = observations.find(row => row.hostId === input.hostId);
    const [participant] = await tx.select().from(juicefsFilesystemRecoveryParticipants).where(and(eq(juicefsFilesystemRecoveryParticipants.namespace, 'development'), eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, epoch.incidentId), eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryParticipants.hostId, input.hostId), eq(juicefsFilesystemRecoveryParticipants.localIncidentId, expected.localIncidentId))).limit(1).for('update');
    const [member] = await tx.select().from(juicefsFilesystemRecoveryMaintenanceMembers).where(and(eq(juicefsFilesystemRecoveryMaintenanceMembers.roundId, round.id), eq(juicefsFilesystemRecoveryMaintenanceMembers.hostId, input.hostId), eq(juicefsFilesystemRecoveryMaintenanceMembers.state, 'active'))).limit(1).for('update');
    if (!participant || !member || !observation || !certifiedParticipant(observation.incident, participant)
      || expected.globalIncidentId !== epoch.incidentId || expected.recoveryLeaseId !== epoch.leaseId || expected.sourceHostId !== epoch.sourceHostId
      || expected.fleetDigest !== round.enrolledFleetDigest || expected.participantDigest !== round.participantSetDigest || expected.obligationDigest !== round.obligationSetDigest
      || expected.previousRootGeneration !== participant.localPreviousRootGeneration || expected.rootGeneration !== participant.localRootGeneration || expected.agentGeneration !== participant.originalAgentGeneration
      || expected.namespaceFingerprint !== participant.configFingerprint || expected.filesystemUuid !== participant.filesystemUuid) throw new Error('juicefs_recovery_absence_member_inactive');
    const obligations = await tx.select().from(juicefsFilesystemRecoveryResourceObligations).where(and(eq(juicefsFilesystemRecoveryResourceObligations.namespace, 'development'), eq(juicefsFilesystemRecoveryResourceObligations.globalIncidentId, epoch.incidentId), eq(juicefsFilesystemRecoveryResourceObligations.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryResourceObligations.participantHostId, input.hostId), eq(juicefsFilesystemRecoveryResourceObligations.participantLocalIncidentId, expected.localIncidentId))).orderBy(juicefsFilesystemRecoveryResourceObligations.id).for('update');
    if (obligations.length > 1024) throw new Error('juicefs_recovery_absence_obligation_limit');
    const inputs = obligations.map(row => ({ id: row.id, resourceKind: row.resourceKind, resourceId: row.resourceId, organizationId: row.organizationId, participantHostId: row.participantHostId, participantLocalIncidentId: row.participantLocalIncidentId, canonicalDeclaration: row.canonicalDeclaration, localTuple: row.localTuple }));
    const snapshot = { quota: inputs.filter(row => row.resourceKind === 'volume_quota'), git: inputs.filter(row => row.resourceKind === 'git_project_quota'), root: inputs.filter(row => row.resourceKind === 'root_transport') };
    const snapshotHash = stableHash(snapshot, JUICEFS_RECOVERY_ABSENCE_MAX_SNAPSHOT_BYTES);
    if (!snapshotHash) throw new Error('juicefs_recovery_absence_obligation_limit');
    const [existing] = await tx.select().from(juicefsFilesystemRecoveryEvidenceAttempts).where(and(eq(juicefsFilesystemRecoveryEvidenceAttempts.roundId, round.id), eq(juicefsFilesystemRecoveryEvidenceAttempts.hostId, input.hostId), eq(juicefsFilesystemRecoveryEvidenceAttempts.operationId, input.operationId), eq(juicefsFilesystemRecoveryEvidenceAttempts.attempt, input.attempt))).limit(1).for('update');
    if (existing) {
      if (existing.requestHash !== expectedHash || existing.obligationSnapshotHash !== snapshotHash || existing.commandOp !== JUICEFS_RECOVERY_ABSENCE_COMMAND_OP) throw new Error('juicefs_recovery_absence_registration_conflict');
      return { result: { commandId: existing.commandId, attemptId: existing.id, replay: true }, wake: false };
    }
    const commandId = `cmd_${ulid()}`, attemptId = `jffrea_${ulid()}`;
    await tx.insert(hostCommands).values({ id: commandId, hostId: input.hostId, sandboxId: null, op: JUICEFS_RECOVERY_ABSENCE_COMMAND_OP, payload: expected, status: 'pending', visibilityTimeoutS: 1800, maxAttempts: 1 });
    await tx.insert(juicefsFilesystemRecoveryEvidenceAttempts).values({ id: attemptId, namespace: 'development', roundId: round.id, hostId: input.hostId, participantId: participant.id, maintenanceMemberId: member.id, commandId, operationId: input.operationId, attempt: input.attempt, expectedRequest: expected, requestHash: expectedHash, obligationSnapshot: snapshot, obligationSnapshotHash: snapshotHash });
    return { result: { commandId, attemptId, replay: false }, wake: true };
  });
  if (issued.wake) wakeHost(input.hostId);
  return issued.result;
}

/** Records a bounded immutable receipt. rawResponseHash is a route-level,
 * byte-bounded SHA-256 fallback when parser canonicalization overflows. */
export async function collectJuicefsRecoveryAbsenceCompletion(input: { authenticatedHostId: string; commandId: string; status: 'done' | 'failed' | 'retryable'; result: unknown; rawResponseHash?: string }): Promise<JuicefsRecoveryAbsenceCompletionResult> {
  const [located] = await db.select({ id: juicefsFilesystemRecoveryEvidenceAttempts.id, roundId: juicefsFilesystemRecoveryEvidenceAttempts.roundId, hostId: juicefsFilesystemRecoveryEvidenceAttempts.hostId, maintenanceMemberId: juicefsFilesystemRecoveryEvidenceAttempts.maintenanceMemberId }).from(juicefsFilesystemRecoveryEvidenceAttempts).where(eq(juicefsFilesystemRecoveryEvidenceAttempts.commandId, input.commandId)).limit(1);
  if (!located || located.hostId !== input.authenticatedHostId) return { handled: false, acknowledgement: 'unregistered_attempt' };
  return db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, 'development')).limit(1).for('update');
    const [round] = await tx.select().from(juicefsFilesystemRecoveryRounds).where(eq(juicefsFilesystemRecoveryRounds.id, located.roundId)).limit(1).for('update');
    const [observation] = await tx.select().from(juicefsFilesystemRecoveryRoundObservations).where(and(eq(juicefsFilesystemRecoveryRoundObservations.roundId, located.roundId), eq(juicefsFilesystemRecoveryRoundObservations.hostId, input.authenticatedHostId))).limit(1).for('update');
    const [member] = await tx.select().from(juicefsFilesystemRecoveryMaintenanceMembers).where(and(eq(juicefsFilesystemRecoveryMaintenanceMembers.id, located.maintenanceMemberId), eq(juicefsFilesystemRecoveryMaintenanceMembers.roundId, located.roundId), eq(juicefsFilesystemRecoveryMaintenanceMembers.hostId, input.authenticatedHostId))).limit(1).for('update');
    const [attempt] = await tx.select().from(juicefsFilesystemRecoveryEvidenceAttempts).where(eq(juicefsFilesystemRecoveryEvidenceAttempts.id, located.id)).limit(1).for('update');
    if (!attempt) return { handled: false, acknowledgement: 'unregistered_attempt' };
    const [participant] = await tx.select().from(juicefsFilesystemRecoveryParticipants).where(eq(juicefsFilesystemRecoveryParticipants.id, attempt.participantId)).limit(1).for('update');
    const [command] = await tx.select().from(hostCommands).where(and(eq(hostCommands.id, input.commandId), eq(hostCommands.hostId, input.authenticatedHostId))).limit(1).for('update');
    if (!command || command.op !== JUICEFS_RECOVERY_ABSENCE_COMMAND_OP || command.id !== attempt.commandId || command.hostId !== attempt.hostId) return { handled: false, acknowledgement: 'unregistered_attempt' };
    const snapshot = attempt.obligationSnapshot as { quota?: unknown[]; git?: unknown[]; root?: unknown[] };
    const expected = attempt.expectedRequest as JuicefsRecoveryAbsenceRequest;
    const payloadUnchanged = stableHash(command.payload, JUICEFS_RECOVERY_ABSENCE_MAX_REQUEST_BYTES) === attempt.requestHash;
    const parentCurrent = !!epoch && !!round && !!participant && !!observation && !!member && member.id === attempt.maintenanceMemberId && round.state === 'sealed' && epoch.state !== 'completed' && round.globalIncidentId === epoch.incidentId && round.recoveryLeaseId === epoch.leaseId && member.state === 'active' && certifiedParticipant(observation.incident, participant) && participant.id === attempt.participantId && expected.globalIncidentId === epoch.incidentId && expected.recoveryLeaseId === epoch.leaseId && expected.executingHostId === attempt.hostId && expected.namespaceFingerprint === participant.configFingerprint && expected.filesystemUuid === participant.filesystemUuid;
    // Canonical receipt identity is independent from whether the command is
    // still eligible to be accepted. A finished/stale replay must find its
    // original submission rather than becoming a raw-byte "alteration".
    const evidence = input.status === 'done' && validExpected(expected)
      ? parseJuicefsRecoveryAbsenceEvidence(input.result, { expectedRequest: expected, authenticatedDestination: { hostId: command.hostId, operationId: attempt.operationId, commandOp: command.op }, quotaObligations: snapshot.quota ?? [], gitQuotaObligations: snapshot.git ?? [], rootTransportObligations: snapshot.root ?? [] }) : null;
    const component = evidence?.responseHash ?? (typeof input.rawResponseHash === 'string' && HASH.test(input.rawResponseHash) ? input.rawResponseHash : null);
    if (!component) return { handled: true, acknowledgement: 'raw_response_hash_required' };
    const responseHash = hex(`v1\0${input.status}\0${component}`);
    const [prior] = await tx.select().from(juicefsFilesystemRecoveryEvidenceSubmissions).where(and(eq(juicefsFilesystemRecoveryEvidenceSubmissions.attemptId, attempt.id), eq(juicefsFilesystemRecoveryEvidenceSubmissions.responseHash, responseHash))).limit(1);
    if (prior) return { handled: true, acknowledgement: 'duplicate', outcome: prior.outcome as 'accepted' | 'rejected', duplicate: true };
    const submissions = await tx.select({ ordinal: juicefsFilesystemRecoveryEvidenceSubmissions.ordinal }).from(juicefsFilesystemRecoveryEvidenceSubmissions).where(eq(juicefsFilesystemRecoveryEvidenceSubmissions.attemptId, attempt.id)).orderBy(juicefsFilesystemRecoveryEvidenceSubmissions.ordinal).for('update');
    if (submissions.length >= JUICEFS_RECOVERY_ABSENCE_MAX_SUBMISSIONS) return { handled: true, acknowledgement: 'submission_limit_reached' };
    const first = attempt.firstDisposition === null, accepted = !!evidence?.accepted && first && parentCurrent && payloadUnchanged && command.finishedAt === null, outcome = accepted ? 'accepted' : 'rejected';
    const diagnostics = !parentCurrent ? ['recovery_epoch_or_member_inactive'] : !payloadUnchanged ? ['command_payload_mutated'] : input.status !== 'done' ? ['completion_not_done'] : command.finishedAt !== null ? ['command_already_finished'] : evidence?.diagnostics ?? ['receipt_not_canonical'];
    const id = `jffres_${ulid()}`;
    await tx.insert(juicefsFilesystemRecoveryEvidenceSubmissions).values({ id, attemptId: attempt.id, ordinal: submissions.length + 1, responseHash, parserResponseHash: evidence?.responseHash ?? null, completionStatus: input.status, outcome, isFirst: first, claimedInventoryDigest: evidence?.claimedInventoryDigest ?? null, claimedPerHostProofDigest: evidence?.claimedPerHostProofDigest ?? null, computedInventoryDigest: evidence?.computedInventoryDigest ?? null, computedPerHostProofDigest: evidence?.computedPerHostProofDigest ?? null, envelopeValid: evidence?.envelopeValid ?? false, semanticAccepted: evidence?.semanticAccepted ?? false, completeRecoveryCoverage: false, safeEvidence: evidence ? safeEvidence(evidence) : null, diagnostics, missing: hashItems('missing', evidence?.missing ?? []), conflicts: hashItems('conflict', evidence?.conflicts ?? []), unsupported: hashItems('unsupported', evidence?.unsupported ?? []) });
    if (first) {
      await tx.update(juicefsFilesystemRecoveryEvidenceAttempts).set({ firstDisposition: outcome, firstResponseHash: responseHash, firstSubmissionId: id, completedAt: new Date() }).where(eq(juicefsFilesystemRecoveryEvidenceAttempts.id, attempt.id));
      await tx.update(hostCommands).set({ status: input.status === 'done' ? 'done' : 'failed', finishedAt: new Date(), result: { recoveryEvidence: { outcome, completeRecoveryCoverage: false } }, errorMessage: outcome === 'accepted' ? null : 'juicefs_recovery_absence_rejected' }).where(and(eq(hostCommands.id, command.id), sql`${hostCommands.finishedAt} IS NULL`));
    }
    return { handled: true, acknowledgement: first ? 'recorded' : 'attempt_disposition_frozen', outcome };
  });
}
