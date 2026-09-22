// Retiring a false-alarm JuiceFS root-recovery incident.
//
// A root-recovery incident fences every JuiceFS volume in every organization,
// and a `namespace_mutation` epoch (two hosts, two incidents) has no automatic
// exit: resume refuses it and the ordinary finalizer needs repaired children
// plus a transport closure that only a REAL root-client loss can produce. When
// the root client never moved -- the loss was a probe artifact -- the only
// exit used to be hand-editing Postgres and each host's durable incident file.
//
// This is the supported exit, one participant incident at a time:
//
//   1. Admission proves the claim from immutable and authenticated evidence:
//      the participant's recorded incident has previous == current root
//      generation == the operator's expected generation; its host is fresh and
//      its heartbeat still reports exactly that incident; no participant of the
//      epoch recorded a generation change; no other fresh host reports an
//      incident the epoch never captured; no recovery host work is in flight.
//      It then sends the host a retire command. The host re-proves the claim
//      locally (current mountinfo tuple, runtime health, every child fence
//      pinned to the same unchanged client) before it acknowledges anything.
//   2. Completion runs only once EVERY participant's host has acknowledged
//      its own retire. In one transaction it cancels the recovery parents,
//      clears the per-volume and per-project fences, releases quota-repair
//      attachment leases and completes the epoch as `false_alarm_retired`.
//
// Nothing here can clear a real generation change: the CP refuses on the
// recorded tuple, and the host refuses on its live kernel mount identity.

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemRecoveryEpochs, juicefsFilesystemRecoveryParticipants, juicefsGitProjects, juicefsVolumeOperations, volumeAttachments, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { juicefsNamespace } from './juicefsEnvironment';
import { lockAllFilesystemRecoveryOrgs, releaseQuotaRecoveryAttachmentLeases, validFilesystemIncident, type JuicefsFilesystemRecoveryIncident } from './juicefsQuotaRecovery';

export const JUICEFS_FALSE_ALARM_RETIRE_OP = 'volume.juicefs_root_recovery_false_alarm_retire';
export const JUICEFS_FALSE_ALARM_RETIRED = 'false_alarm_retired';
const RETIRE_REF = 'falseAlarmRetire';
const FRESH_MS = 60_000;
const RECOVERY_KINDS = ['quota_repair', 'git_project_quota_repair', 'root_recovery_ack'];

export class JuicefsFalseAlarmRetireError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: 404 | 409 = 409) { super(message); }
}

type Participant = typeof juicefsFilesystemRecoveryParticipants.$inferSelect;
type Command = { id: string; status: string; result: unknown };

export type JuicefsFalseAlarmRetireResult = {
  state: 'retiring' | 'completed';
  incident_id: string;
  lease_id: string;
  participants: Array<{ host_id: string; incident_id: string; retire: 'not_requested' | 'pending' | 'acknowledged' | 'refused'; command_id: string | null }>;
};

/** The host still reports this participant's incident with the same identity
 * and the same quota/Git child manifests the retire command will bind. The
 * manifest-completeness flags are deliberately not compared: a required
 * envelope may later downgrade its transport flag to incomplete, and the host
 * refuses the retire itself if any transport record is outstanding. */
function reportsSameIncident(participant: Participant, reported: JuicefsFilesystemRecoveryIncident): boolean {
  return reported.incidentId === participant.localIncidentId
    && reported.previousRootGeneration === participant.localPreviousRootGeneration
    && reported.rootGeneration === participant.localRootGeneration
    && reported.agentGeneration === participant.originalAgentGeneration
    && reported.quotaRecoveryCount === participant.quotaRecoveryCount
    && reported.quotaRecoveryDigest === participant.quotaRecoveryDigest
    && reported.gitQuotaRecoveryCount === participant.gitQuotaRecoveryCount
    && reported.gitQuotaRecoveryDigest === participant.gitQuotaRecoveryDigest;
}

function retireOperationId(leaseId: string, participant: Participant): string {
  return `${leaseId}-false-alarm-${participant.id}`;
}

function commandRef(participant: Participant): string | null {
  const ref = (participant.commandRefs ?? {})[RETIRE_REF];
  return typeof ref === 'string' && ref ? ref : null;
}

/** The host acknowledged exactly this participant's incident. */
function acknowledged(participant: Participant, command: Command | undefined): boolean {
  const result = (command?.result ?? null) as Record<string, unknown> | null;
  return command?.status === 'done' && !!result && result.retired === true && result.acknowledged === true
    && result.incidentId === participant.localIncidentId
    && result.previousRootGeneration === participant.localPreviousRootGeneration
    && result.rootGeneration === participant.localRootGeneration;
}

function retireStatus(participant: Participant, command: Command | undefined): JuicefsFalseAlarmRetireResult['participants'][number]['retire'] {
  if (!commandRef(participant)) return 'not_requested';
  if (acknowledged(participant, command)) return 'acknowledged';
  if (command && ['failed', 'retryable', 'cancelled'].includes(command.status)) return 'refused';
  return 'pending';
}

async function commandsFor(tx: any, participants: Participant[]): Promise<Map<string, Command>> {
  const ids = participants.map(commandRef).filter((id): id is string => !!id);
  if (!ids.length) return new Map();
  const rows: Command[] = await tx.select({ id: hostCommands.id, status: hostCommands.status, result: hostCommands.result })
    .from(hostCommands).where(inArray(hostCommands.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

function summary(epoch: { incidentId: string; leaseId: string }, state: JuicefsFalseAlarmRetireResult['state'], participants: Participant[], commands: Map<string, Command>): JuicefsFalseAlarmRetireResult {
  return {
    state, incident_id: epoch.incidentId, lease_id: epoch.leaseId,
    participants: participants.map((participant) => {
      const id = commandRef(participant);
      return { host_id: participant.hostId, incident_id: participant.localIncidentId, retire: retireStatus(participant, id ? commands.get(id) : undefined), command_id: id };
    }),
  };
}

function fresh(at: Date | string | null | undefined): boolean {
  const ms = at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(ms) && ms > Date.now() - FRESH_MS && ms <= Date.now() + 5_000;
}

async function participantsOf(tx: any, epoch: { incidentId: string; leaseId: string }): Promise<Participant[]> {
  return tx.select().from(juicefsFilesystemRecoveryParticipants).where(and(
    eq(juicefsFilesystemRecoveryParticipants.namespace, juicefsNamespace()),
    eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, epoch.leaseId),
  )).orderBy(juicefsFilesystemRecoveryParticipants.createdAt, juicefsFilesystemRecoveryParticipants.id).for('update');
}

/** Phase 1: prove one participant incident is a false alarm and send its host
 * the retire command. Idempotent: a participant whose retire is pending or
 * acknowledged is not re-sent. */
async function admitRetire(input: { incidentId: string; hostId: string; expectedRootGeneration: string }): Promise<{ commandId: string | null; hostId: string } | { completed: JuicefsFalseAlarmRetireResult }> {
  return db.transaction(async (tx) => {
    const refuse = (code: string, message: string, status: 404 | 409 = 409): never => { throw new JuicefsFalseAlarmRetireError(code, message, status); };
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    if (!epoch) return refuse('juicefs_recovery_not_found', 'no filesystem recovery exists', 404);
    const participants = await participantsOf(tx, epoch);
    const target = participants.find((row) => row.hostId === input.hostId && row.localIncidentId === input.incidentId);
    if (epoch.state === 'completed') {
      if (epoch.manualResolution === JUICEFS_FALSE_ALARM_RETIRED && target) {
        return { completed: summary(epoch, 'completed', participants, await commandsFor(tx, participants)) };
      }
      return refuse('juicefs_recovery_not_active', 'the filesystem recovery is not active');
    }
    if (!target) return refuse('juicefs_recovery_incident_not_found', 'no participant of the current recovery holds this incident on this host', 404);
    // A live coordinator owns quiescing/repairing/reattaching; retiring under
    // it would race its own fence transitions.
    if (epoch.state !== 'manual_required') return refuse('juicefs_recovery_not_manual', 'only a recovery waiting for an operator can be retired');
    if (epoch.incidentAckCommandId || epoch.transportClosureId) {
      return refuse('juicefs_recovery_ack_in_progress', 'the ordinary acknowledgement path already owns this recovery');
    }
    // Recorded evidence first: every captured incident must claim the loss of
    // a generation it simultaneously recorded as current.
    if (target.localPreviousRootGeneration !== target.localRootGeneration) {
      return refuse('juicefs_recovery_generation_changed', 'this incident recorded a real root generation change');
    }
    if (target.localPreviousRootGeneration !== input.expectedRootGeneration) {
      return refuse('juicefs_recovery_generation_mismatch', 'the recorded root generation does not match expected_root_generation');
    }
    if ((epoch.previousRootGeneration || epoch.rootGeneration) && epoch.previousRootGeneration !== epoch.rootGeneration) {
      return refuse('juicefs_recovery_peer_incident', 'the recovery source recorded a real root generation change');
    }
    const peerReal = participants.find((row) => row.localPreviousRootGeneration !== row.localRootGeneration);
    if (peerReal) return refuse('juicefs_recovery_peer_incident', `participant ${peerReal.hostId} recorded a real root generation change`);
    const [inFlight] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
      inArray(juicefsVolumeOperations.kind, RECOVERY_KINDS), eq(juicefsVolumeOperations.state, 'dispatched'),
      sql`(${juicefsVolumeOperations.expected}->>'quotaRepairIncidentId' = ${epoch.incidentId} OR ${juicefsVolumeOperations.expected}->>'incidentId' = ${epoch.incidentId})`,
    )).limit(1);
    if (inFlight) return refuse('juicefs_recovery_work_in_flight', 'recovery host work is in flight; wait for it to settle');

    // Authenticated heartbeat evidence.
    const fleet = await tx.select().from(hosts).orderBy(hosts.id).for('share');
    const participantKeys = new Set(participants.map((row) => `${row.hostId}\u0000${row.localIncidentId}`));
    for (const member of fleet) {
      if (!fresh(member.lastHeartbeat)) continue;
      const observation = (member.metadata as Record<string, any> | null)?.juicefsRootRecoveryObservation;
      const reported = observation?.incident as JuicefsFilesystemRecoveryIncident | null | undefined;
      if (!fresh(observation?.observedAt) || !reported) continue;
      if (!participantKeys.has(`${member.id}\u0000${reported.incidentId}`)) {
        return refuse('juicefs_recovery_peer_incident', `host ${member.id} reports an incident this recovery never captured`);
      }
    }
    const commands = await commandsFor(tx, participants);
    const existing = commandRef(target);
    const status = retireStatus(target, existing ? commands.get(existing) : undefined);
    if (status === 'pending' || status === 'acknowledged') return { commandId: null, hostId: target.hostId };

    const host = fleet.find((row) => row.id === target.hostId);
    const observation = (host?.metadata as Record<string, any> | null)?.juicefsRootRecoveryObservation;
    const reported = observation?.incident as JuicefsFilesystemRecoveryIncident | null | undefined;
    if (!host || host.state !== 'ready' || !fresh(host.lastHeartbeat) || observation?.reported !== true || !fresh(observation?.observedAt)) {
      return refuse('juicefs_recovery_host_stale', 'the incident host has no fresh authenticated heartbeat');
    }
    if (!reported || !validFilesystemIncident(reported) || !reportsSameIncident(target, reported)) {
      return refuse('juicefs_recovery_incident_changed', 'the host no longer reports exactly this incident');
    }
    const commandId = await enqueueHostCommand({ hostId: target.hostId, sandboxId: null, op: JUICEFS_FALSE_ALARM_RETIRE_OP, payload: {
      operationId: retireOperationId(epoch.leaseId, target), incidentId: target.localIncidentId,
      previousRootGeneration: target.localPreviousRootGeneration, rootGeneration: target.localRootGeneration,
      agentGeneration: target.originalAgentGeneration,
      quotaRecoveryCount: target.quotaRecoveryCount, gitQuotaRecoveryCount: target.gitQuotaRecoveryCount,
      quotaRecoveryDigest: target.quotaRecoveryDigest, gitQuotaRecoveryDigest: target.gitQuotaRecoveryDigest,
    } }, tx);
    await tx.update(juicefsFilesystemRecoveryParticipants)
      .set({ commandRefs: sql`${juicefsFilesystemRecoveryParticipants.commandRefs} || ${JSON.stringify({ [RETIRE_REF]: commandId })}::jsonb` })
      .where(eq(juicefsFilesystemRecoveryParticipants.id, target.id));
    return { commandId, hostId: target.hostId };
  });
}

/** Phase 2: complete the epoch once every participant host acknowledged its
 * own retire. Returns the current per-participant state either way. */
async function completeIfAllRetired(): Promise<JuicefsFalseAlarmRetireResult> {
  return db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    if (!epoch) throw new JuicefsFalseAlarmRetireError('juicefs_recovery_not_found', 'no filesystem recovery exists', 404);
    const participants = await participantsOf(tx, epoch);
    const commands = await commandsFor(tx, participants);
    const done = participants.length > 0 && participants.every((row) => {
      const id = commandRef(row);
      return acknowledged(row, id ? commands.get(id) : undefined);
    });
    if (epoch.state === 'completed') return summary(epoch, 'completed', participants, commands);
    if (epoch.state !== 'manual_required' || !done) return summary(epoch, 'retiring', participants, commands);

    // Global singleton -> every org advisory -> resource rows, the order every
    // recovery dispatcher uses.
    await lockAllFilesystemRecoveryOrgs(tx);
    const fenced = await tx.select().from(volumes).where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId))
      .orderBy(volumes.orgId, volumes.id).for('update');
    const projects = await tx.select().from(juicefsGitProjects).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId))
      .orderBy(juicefsGitProjects.orgId, juicefsGitProjects.id).for('update');
    for (const volume of fenced) {
      if (volume.juicefsQuotaRecoveryLeaseId) {
        await releaseQuotaRecoveryAttachmentLeases(tx, { volumeId: volume.id, quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId });
        await tx.update(volumeAttachments).set({ quotaRepairLeaseId: null, updatedAt: new Date() }).where(and(
          eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.quotaRepairLeaseId, volume.juicefsQuotaRecoveryLeaseId),
        ));
      }
      if (volume.juicefsQuotaRecoveryOperationId) {
        await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', error: 'root recovery retired as a false alarm', completedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId), eq(juicefsVolumeOperations.state, 'pending')));
      }
      await tx.update(volumes).set({
        writeLocked: false, juicefsQuotaRecoveryIncidentId: null, juicefsQuotaRecoveryHostId: null,
        juicefsQuotaRecoveryLeaseId: null, juicefsQuotaRecoveryOperationId: null,
        juicefsQuotaRecoveryState: null, juicefsQuotaRecoveryStartedAt: null,
      }).where(and(eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId)));
    }
    for (const project of projects) {
      if (project.quotaRepairOperationId) {
        await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', error: 'root recovery retired as a false alarm', completedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, project.quotaRepairOperationId), eq(juicefsVolumeOperations.state, 'pending')));
      }
    }
    if (projects.length) {
      await tx.update(juicefsGitProjects).set({
        quotaRepairIncidentId: null, quotaRepairHostId: null, quotaRepairLeaseId: null, quotaRepairOperationId: null,
        quotaRepairState: null, quotaRepairStartedAt: null, updatedAt: new Date(),
      }).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId));
    }
    // Any other recovery parent of this incident that never reached a host.
    await tx.update(juicefsVolumeOperations).set({ state: 'cancelled', error: 'root recovery retired as a false alarm', completedAt: new Date(), updatedAt: new Date() })
      .where(and(inArray(juicefsVolumeOperations.kind, RECOVERY_KINDS), eq(juicefsVolumeOperations.state, 'pending'),
        sql`(${juicefsVolumeOperations.expected}->>'quotaRepairIncidentId' = ${epoch.incidentId} OR ${juicefsVolumeOperations.expected}->>'incidentId' = ${epoch.incidentId})`));
    const [completed] = await tx.update(juicefsFilesystemRecoveryEpochs).set({
      state: 'completed', completedAt: new Date(), incidentAcknowledgedAt: new Date(),
      manualResolution: JUICEFS_FALSE_ALARM_RETIRED, updatedAt: new Date(),
    }).where(and(
      eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()),
      eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
      eq(juicefsFilesystemRecoveryEpochs.leaseId, epoch.leaseId),
      eq(juicefsFilesystemRecoveryEpochs.state, 'manual_required'),
      isNull(juicefsFilesystemRecoveryEpochs.incidentAckCommandId),
    )).returning();
    if (!completed) throw new Error('filesystem recovery changed while retiring a false alarm');
    return summary(completed, 'completed', participants, commands);
  });
}

export type JuicefsFalseAlarmRetireOptions = { waitMs?: number; pollMs?: number };

/** Retire one participant incident, wait (bounded) for its host to answer, and
 * complete the epoch if that was the last one. Safe to call again. */
export async function retireJuicefsFalseAlarmIncident(
  input: { incidentId: string; hostId: string; expectedRootGeneration: string },
  options: JuicefsFalseAlarmRetireOptions = {},
): Promise<JuicefsFalseAlarmRetireResult & { command_id: string | null }> {
  const admitted = await admitRetire(input);
  if ('completed' in admitted) return { ...admitted.completed, command_id: null };
  if (admitted.commandId) wakeHost(admitted.hostId);
  const waitMs = options.waitMs ?? 30_000;
  const pollMs = options.pollMs ?? 500;
  const deadline = Date.now() + waitMs;
  let current = await completeIfAllRetired();
  const mine = () => current.participants.find((row) => row.host_id === input.hostId && row.incident_id === input.incidentId);
  while (current.state !== 'completed' && mine()?.retire === 'pending' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    current = await completeIfAllRetired();
  }
  return { ...current, command_id: admitted.commandId ?? mine()?.command_id ?? null };
}
