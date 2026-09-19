import { juicefsNamespace } from './juicefsEnvironment';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemRecoveryEpochs } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';

type Epoch = typeof juicefsFilesystemRecoveryEpochs.$inferSelect;
type Command = typeof hostCommands.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const JUICEFS_INCIDENT_ACK_RECEIPT_FENCE = 'incident_ack_receipt';
const MAX_AUTOMATIC_STATUS_ATTEMPTS = 6;
const ACK = 'volume.juicefs_root_recovery_incident_ack';
const STATUS = 'volume.juicefs_status';
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : null;

/** The already-captured epoch is the only source of ACK authority. Status
 * carries exactly that tuple, never a freshly sampled or smaller manifest. */
function ackPayload(epoch: Epoch): Record<string, unknown> | null {
  if (!epoch.rootsFencedAt || !epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration
    || ![epoch.previousRootGeneration, epoch.rootGeneration, epoch.agentGeneration].every(value => /^(0|[1-9][0-9]*)$/.test(value))
    || ![epoch.quotaRecoveryManifestComplete, epoch.rootTransportRecoveryManifestComplete, epoch.gitQuotaRecoveryManifestComplete].every(value => typeof value === 'boolean')
    || ![epoch.quotaRecoveryCount, epoch.rootTransportRecoveryCount, epoch.gitQuotaRecoveryCount].every(value => Number.isSafeInteger(value) && Number(value) >= 0)
    || ![epoch.quotaRecoveryDigest, epoch.rootTransportRecoveryDigest, epoch.gitQuotaRecoveryDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return null;
  return { operationId: `${epoch.leaseId}-incident-ack`, incidentId: epoch.incidentId,
    previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration, agentGeneration: epoch.agentGeneration,
    quotaRecoveryManifestComplete: epoch.quotaRecoveryManifestComplete, rootTransportRecoveryManifestComplete: epoch.rootTransportRecoveryManifestComplete,
    gitQuotaRecoveryManifestComplete: epoch.gitQuotaRecoveryManifestComplete, quotaRecoveryCount: epoch.quotaRecoveryCount,
    rootTransportRecoveryCount: epoch.rootTransportRecoveryCount, gitQuotaRecoveryCount: epoch.gitQuotaRecoveryCount,
    quotaRecoveryDigest: epoch.quotaRecoveryDigest, rootTransportRecoveryDigest: epoch.rootTransportRecoveryDigest,
    gitQuotaRecoveryDigest: epoch.gitQuotaRecoveryDigest,
    ...(epoch.transportClosureId && epoch.transportClosureFleetDigest && epoch.transportClosureProofDigest
      ? { closureId: epoch.transportClosureId, fleetDigest: epoch.transportClosureFleetDigest, closureProofDigest: epoch.transportClosureProofDigest } : {}) };
}

export function juicefsFilesystemAckCommandMatches(epoch: Epoch, command: Command): boolean {
  const expected = ackPayload(epoch), payload = object(command.payload);
  return !!expected && !!payload && command.id === epoch.incidentAckCommandId && command.hostId === epoch.sourceHostId
    && (command.op === ACK || (command.op === STATUS && payload.kind === 'root_recovery_incident_ack'))
    && Object.entries(expected).every(([key, value]) => payload[key] === value);
}

export function verifiedJuicefsFilesystemAckResult(epoch: Epoch, command: Command): Record<string, unknown> | null {
  if (command.status !== 'done' || !juicefsFilesystemAckCommandMatches(epoch, command)) return null;
  const expected = ackPayload(epoch)!;
  let result = object(command.result);
  if (command.op === STATUS) {
    const receipt = result;
    if (!receipt || receipt.operationId !== expected.operationId || receipt.kind !== 'root_recovery_incident_ack'
      || receipt.commandOp !== ACK || receipt.state !== 'succeeded'
      || receipt.volumeId !== '' || receipt.organizationId !== '' || String(receipt.volumeGeneration) !== '0'
      || ['attachmentId', 'snapshotId', 'targetVolumeId', 'workspaceId', 'projectId', 'checkpointId', 'namespaceFingerprint']
        .some(key => receipt[key] !== undefined && receipt[key] !== '')) return null;
    result = object(receipt.result);
  }
  if (!result || result.acknowledged !== true
    || Object.entries(expected).some(([key, value]) => key !== 'operationId' && result![key] !== value)) return null;
  const { operationId: ignored, ...safe } = expected;
  return { ...safe, acknowledged: true };
}

/** No mutation ACK is reissued. A bounded automatic lookup handles response
 * loss; only an explicit request may retry a durable manual receipt lookup. */
export async function queueJuicefsFilesystemAckStatus(tx: Tx, epoch: Epoch, command: Command, explicit = false): Promise<'queued' | 'wait' | 'manual'> {
  if (!juicefsFilesystemAckCommandMatches(epoch, command)) return 'manual';
  if (['pending', 'in_progress'].includes(command.status)) return 'wait';
  const payload = object(command.payload)!;
  const attempt = command.op === STATUS && Number.isSafeInteger(payload.incidentAckStatusAttempt)
    ? Number(payload.incidentAckStatusAttempt) : 0;
  const receipt = object(command.result);
  if (!explicit && (attempt >= MAX_AUTOMATIC_STATUS_ATTEMPTS
    || (command.op === STATUS && receipt?.state === 'manual_required'))) return 'manual';
  if (!explicit && command.op === STATUS && command.finishedAt && command.finishedAt > new Date(Date.now() - 15_000)) return 'wait';
  const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(
    eq(hosts.id, epoch.sourceHostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`,
  )).limit(1);
  if (!host) return 'wait';
  const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: STATUS, payload: {
    ...ackPayload(epoch)!, kind: 'root_recovery_incident_ack', incidentAckStatusAttempt: Math.min(attempt + 1, MAX_AUTOMATIC_STATUS_ATTEMPTS),
    ...(explicit ? { resumeManual: true } : {}),
  } }, tx);
  const applied = await tx.update(juicefsFilesystemRecoveryEpochs).set({ incidentAckCommandId: commandId, updatedAt: new Date() }).where(and(
    eq(juicefsFilesystemRecoveryEpochs.namespace, epoch.namespace), eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryEpochs.sourceHostId, epoch.sourceHostId), eq(juicefsFilesystemRecoveryEpochs.leaseId, epoch.leaseId),
    eq(juicefsFilesystemRecoveryEpochs.incidentAckCommandId, command.id), eq(juicefsFilesystemRecoveryEpochs.state, epoch.state),
  )).returning({ namespace: juicefsFilesystemRecoveryEpochs.namespace });
  if (applied.length !== 1) throw new Error('filesystem ACK status lost its exact command fence');
  return 'queued';
}

export class JuicefsFilesystemAckRecoveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export async function verifyJuicefsFilesystemRecoveryAck(input: { incidentId: string; sourceHostId: string; leaseId: string }) {
  const result = await db.transaction(async tx => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    if (!epoch || epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId) {
      throw new JuicefsFilesystemAckRecoveryError('juicefs_recovery_identity_changed', 'read and supply the exact current recovery tuple');
    }
    if (!epoch.rootsFencedAt || !epoch.incidentAckCommandId || (epoch.state !== 'reattaching' && epoch.state !== 'completed'
      && !(epoch.state === 'manual_required' && epoch.manualResolution === JUICEFS_INCIDENT_ACK_RECEIPT_FENCE))) {
      throw new JuicefsFilesystemAckRecoveryError('juicefs_ack_verification_not_applicable', 'only the retained final ACK receipt fence can use this verification path');
    }
    const [command] = await tx.select().from(hostCommands).where(eq(hostCommands.id, epoch.incidentAckCommandId)).limit(1).for('update');
    if (!command || !juicefsFilesystemAckCommandMatches(epoch, command)) {
      throw new JuicefsFilesystemAckRecoveryError('juicefs_ack_identity_changed', 'original ACK command and captured manifest no longer match');
    }
    if (verifiedJuicefsFilesystemAckResult(epoch, command)) return { queued: false, verified: true, hostId: epoch.sourceHostId };
    const queued = await queueJuicefsFilesystemAckStatus(tx, epoch, command, true);
    if (queued === 'manual') throw new JuicefsFilesystemAckRecoveryError('juicefs_ack_identity_changed', 'ACK lookup cannot change its original authority');
    return { queued: queued === 'queued', verified: false, hostId: epoch.sourceHostId };
  });
  if (result.queued) wakeHost(result.hostId);
  return { queued: result.queued, verified: result.verified };
}
