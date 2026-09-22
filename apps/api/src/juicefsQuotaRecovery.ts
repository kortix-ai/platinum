import { juicefsNamespace } from './juicefsEnvironment';
// Cross-host JuiceFS quota-recovery fence.
//
// A root client loss is not an attachment retry: directory quota counters can
// be stale and a partitioned peer may still have a writer. The reporting host
// withdraws its normal capability and publishes a bounded opaque incident.
// CP persists the incident before I/O, quiesces every exact RW export, runs
// `quota check --repair --strict` only on that source host, durably records
// the receipt, acknowledges it back to the host, and only then replays the
// desired exports at new attachment epochs. Every unknown/stale edge remains
// a manual fence; no DB lock is held while a host command executes.

import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsFilesystemRecoveryParticipants, juicefsFilesystemRecoveryResourceObligations, juicefsFilesystemRecoveryRoundObservations, juicefsFilesystemRecoveryRounds, juicefsGitProjects, juicefsHostEnrollments, juicefsVolumeOperations, sandboxes, volumeAttachments, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { getOrCreateJuicefsOperation, juicefsHostStageOperationId } from './juicefsVolumeOperations';
import {
  hostSupportsJuicefs,
  hostSupportsJuicefsBootstrap,
  juicefsBootstrapConfigFingerprint,
  readyJuicefsConfigFingerprint,
} from './juicefsHostCapability';
import { JUICEFS_GIB, lockJuicefsVolumeOrgInTransaction } from './juicefsVolumeQuota';
import { JUICEFS_INCIDENT_ACK_RECEIPT_FENCE, juicefsFilesystemAckCommandMatches, queueJuicefsFilesystemAckStatus, verifiedJuicefsFilesystemAckResult } from './juicefsFilesystemAckRecovery';
import { retireDeletedQuotaRecoveryAttachmentIntents } from './juicefsRecoveryDeletedGuest';
import { inheritedQuotaQuiesceProof, isSupersededAdoptedQuotaSignal } from './juicefsQuotaRecoveryHandoff';
import { releaseJuicefsTransportClosure, verifiedJuicefsTransportClosure } from './juicefsTransportClosure';
import { canonicalJson, sha256hex } from './idempotency';

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const GENERATION = /^(?:0|[1-9][0-9]{0,18})$/;
const RECOVERY_STATES = new Set(['required', 'repairing', 'ready', 'manual_required']);

export type JuicefsQuotaRecoverySignal = {
  volumeId: string;
  organizationId: string;
  volumeGeneration: string;
  quotaBytes: number;
  inodeQuota: number;
  incidentId: string;
  agentGeneration: string;
  previousRootGeneration: string;
  rootGeneration: string;
  state: 'required' | 'repairing' | 'ready' | 'manual_required';
};

/** RO transports are also torn down by a root-client recovery, but they do
 * not need quota repair. The host proves the exact old transport identity so
 * CP can mint a new desired attach epoch without inventing a write incident. */
export type JuicefsRootRecoverySignal = {
  incidentId: string;
  previousRootGeneration: string;
  rootGeneration: string;
  agentGeneration: string;
  attachmentId: string;
  volumeId: string;
  organizationId: string;
  volumeGeneration: string;
  attachEpoch: number;
  state: 'transport_required';
};

export type JuicefsGitQuotaRecoverySignal = {
  projectId: string;
  organizationId: string;
  projectQuotaBytes: number;
  projectInodeQuota: number;
  namespaceFingerprint: string;
  incidentId: string;
  agentGeneration: string;
  previousRootGeneration: string;
  rootGeneration: string;
  state: 'required' | 'repairing' | 'ready' | 'acknowledged' | 'manual_required';
};

/** Mandatory root-loss envelope. It is deliberately independent of the
 * bounded child inventories: an empty/unreadable manifest is uncertainty, not
 * evidence that the shared filesystem had no writers. */
export type JuicefsFilesystemRecoveryIncident = {
  incidentId: string;
  previousRootGeneration: string;
  rootGeneration: string;
  agentGeneration: string;
  quotaRecoveryManifestComplete: boolean;
  rootTransportRecoveryManifestComplete: boolean;
  gitQuotaRecoveryManifestComplete: boolean;
  quotaRecoveryCount: number;
  rootTransportRecoveryCount: number;
  gitQuotaRecoveryCount: number;
  quotaRecoveryDigest: string;
  rootTransportRecoveryDigest: string;
  gitQuotaRecoveryDigest: string;
};

function recoveryRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function validSignal(value: unknown): boolean {
  const record = recoveryRecord(value);
  if (!record) return false;
  const signal = record as JuicefsQuotaRecoverySignal;
  return ID.test(signal.volumeId) && ID.test(signal.organizationId) && ID.test(signal.incidentId)
    && GENERATION.test(signal.volumeGeneration) && GENERATION.test(signal.agentGeneration)
    && GENERATION.test(signal.previousRootGeneration) && GENERATION.test(signal.rootGeneration)
    && Number.isSafeInteger(signal.quotaBytes) && signal.quotaBytes >= JUICEFS_GIB && signal.quotaBytes % JUICEFS_GIB === 0
    && Number.isSafeInteger(signal.inodeQuota) && signal.inodeQuota > 0
    && RECOVERY_STATES.has(signal.state);
}

function validRootSignal(value: unknown): boolean {
  const record = recoveryRecord(value);
  if (!record) return false;
  const signal = record as JuicefsRootRecoverySignal;
  return ID.test(signal.incidentId) && ID.test(signal.attachmentId) && ID.test(signal.volumeId) && ID.test(signal.organizationId)
    && GENERATION.test(signal.previousRootGeneration) && GENERATION.test(signal.rootGeneration) && GENERATION.test(signal.agentGeneration)
    && GENERATION.test(signal.volumeGeneration) && Number.isSafeInteger(signal.attachEpoch) && signal.attachEpoch > 0
    && signal.state === 'transport_required';
}

function validGitSignal(value: unknown): boolean {
  const record = recoveryRecord(value);
  if (!record) return false;
  const signal = record as JuicefsGitQuotaRecoverySignal;
  return ID.test(signal.projectId) && ID.test(signal.organizationId) && ID.test(signal.incidentId)
    && /^[0-9a-f]{64}$/.test(signal.namespaceFingerprint)
    && GENERATION.test(signal.agentGeneration) && GENERATION.test(signal.previousRootGeneration) && GENERATION.test(signal.rootGeneration)
    && Number.isSafeInteger(signal.projectQuotaBytes) && signal.projectQuotaBytes > 0
    && Number.isSafeInteger(signal.projectInodeQuota) && signal.projectInodeQuota > 0
    && ['required', 'repairing', 'ready', 'acknowledged', 'manual_required'].includes(signal.state);
}

export function validFilesystemIncident(value: unknown): boolean {
  const record = recoveryRecord(value);
  if (!record) return false;
  const incident = record as JuicefsFilesystemRecoveryIncident;
  return ID.test(incident.incidentId)
    && GENERATION.test(incident.previousRootGeneration)
    && GENERATION.test(incident.rootGeneration)
    && GENERATION.test(incident.agentGeneration)
    && typeof incident.quotaRecoveryManifestComplete === 'boolean'
    && typeof incident.rootTransportRecoveryManifestComplete === 'boolean'
    && typeof incident.gitQuotaRecoveryManifestComplete === 'boolean'
    && [incident.quotaRecoveryCount, incident.rootTransportRecoveryCount, incident.gitQuotaRecoveryCount].every((count) => Number.isSafeInteger(count) && count >= 0)
    && [incident.quotaRecoveryDigest, incident.rootTransportRecoveryDigest, incident.gitQuotaRecoveryDigest].every((digest) => /^[0-9a-f]{64}$/.test(digest));
}

function requestFor(signal: JuicefsQuotaRecoverySignal) {
  return {
    volumeId: signal.volumeId,
    organizationId: signal.organizationId,
    volumeGeneration: Number(signal.volumeGeneration),
    quotaBytes: signal.quotaBytes,
    inodeQuota: signal.inodeQuota,
    quotaRepairIncidentId: signal.incidentId,
    agentGeneration: signal.agentGeneration,
    previousRootGeneration: signal.previousRootGeneration,
    rootGeneration: signal.rootGeneration,
  };
}

/** Create or read the single configured filesystem recovery epoch. The first
 * root-loss report chooses its opaque source/lease; a conflicting incident is
 * never allowed to replace it while writes may still be fenced by the first. */
async function ensureFilesystemRecoveryEpoch(tx: any, input: { incidentId: string; sourceHostId: string }) {
  const inserted = await tx.insert(juicefsFilesystemRecoveryEpochs).values({
    namespace: juicefsNamespace(), incidentId: input.incidentId, sourceHostId: input.sourceHostId,
    leaseId: `jffr_${ulid()}`, state: 'quiescing',
  }).onConflictDoNothing().returning();
  const [epoch] = inserted.length ? inserted : await tx.select().from(juicefsFilesystemRecoveryEpochs)
    .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
  if (!epoch) throw new Error('filesystem recovery epoch disappeared after conflict');
  // A completed epoch is historical, not a permanent single-use latch. The
  // singleton may be atomically re-bound only after its previous global
  // finalizer made it completed; an active/mismatched incident remains a
  // visible manual fence rather than replacing live recovery ownership.
  if (epoch.state === 'completed' && (epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId)) {
    const [restarted] = await tx.update(juicefsFilesystemRecoveryEpochs).set({
      incidentId: input.incidentId, sourceHostId: input.sourceHostId,
      leaseId: `jffr_${ulid()}`, state: 'quiescing', startedAt: new Date(),
      manualRequiredAt: null, manualResolution: null, completedAt: null,
      incidentAckCommandId: null, incidentAcknowledgedAt: null,
      transportClosureId: null, transportClosureFleetDigest: null, transportClosureProofDigest: null,
      previousRootGeneration: null, rootGeneration: null, agentGeneration: null,
      attachmentManifestComplete: null, gitManifestComplete: null, updatedAt: new Date(),
      quotaRecoveryCount: null, rootTransportRecoveryCount: null, gitQuotaRecoveryCount: null,
      quotaRecoveryDigest: null, rootTransportRecoveryDigest: null, gitQuotaRecoveryDigest: null,
      quotaRecoveryManifestComplete: null, rootTransportRecoveryManifestComplete: null, gitQuotaRecoveryManifestComplete: null,
      rootsFencedAt: null,
    }).where(and(
      eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()),
      eq(juicefsFilesystemRecoveryEpochs.state, 'completed'),
      eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
      eq(juicefsFilesystemRecoveryEpochs.sourceHostId, epoch.sourceHostId),
    )).returning();
    if (!restarted) throw new Error('completed filesystem recovery epoch could not be atomically re-bound');
    return { epoch: restarted, created: true };
  }
  if (epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId) {
    await tx.update(juicefsFilesystemRecoveryEpochs).set({
      state: 'manual_required', manualRequiredAt: new Date(), manualResolution: 'namespace_mutation', updatedAt: new Date(),
    }).where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId)));
  }
  return { epoch, created: inserted.length === 1 };
}

async function lockJuicefsRecoveryOrgs(tx: any, orgIds: Iterable<string>): Promise<void> {
  for (const orgId of [...new Set(orgIds)].sort()) await lockJuicefsVolumeOrgInTransaction(tx, orgId);
}

/** A filesystem epoch is global. Before checking its cross-org writer barrier,
 * take the complete (bounded Development) advisory set in stable order so a
 * public admission cannot hold one org/resource while recovery holds operation
 * rows and waits on another org. */
export async function lockAllFilesystemRecoveryOrgs(tx: any): Promise<void> {
  const volumeOrgs = await tx.select({ orgId: volumes.orgId }).from(volumes).where(and(
    eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
  ));
  const projectOrgs = await tx.select({ orgId: juicefsGitProjects.orgId }).from(juicefsGitProjects)
    .where(isNull(juicefsGitProjects.deletedAt));
  await lockJuicefsRecoveryOrgs(tx, [
    ...volumeOrgs.map((row: { orgId: string }) => row.orgId),
    ...projectOrgs.map((row: { orgId: string }) => row.orgId),
  ]);
}

// How long an epoch may sit in `quiescing` without sealing a round before it
// is escalated. Generous on purpose: a healthy drain behind live lifecycle
// work is normal, and escalating one of those would be a false alarm. What is
// never normal is staying here indefinitely.
const ROUND_SEAL_STALL_MS = 30 * 60_000;

async function markFilesystemEpochManual(tx: any, incidentId: string, resolution: 'attachment_transport' | 'namespace_mutation' | 'pre_fence_drain' | 'round_seal_stalled' = 'namespace_mutation'): Promise<void> {
  await tx.update(juicefsFilesystemRecoveryEpochs).set({
    state: 'manual_required', manualRequiredAt: new Date(), manualResolution: resolution, updatedAt: new Date(),
  }).where(and(
    eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()),
    eq(juicefsFilesystemRecoveryEpochs.incidentId, incidentId),
    inArray(juicefsFilesystemRecoveryEpochs.state, ['quiescing', 'repairing', 'reattaching']),
  ));
}

/** Conservative all-volume fallback for a missing/unreadable host writer
 * inventory. Each parent remains volume-scoped, so two same-org live volumes
 * cannot collide under one host root-loss incident. */
async function fenceAllVolumesForFilesystemRecovery(tx: any, input: {
  incidentId: string; sourceHostId: string; leaseId: string;
  previousRootGeneration: string; rootGeneration: string; agentGeneration: string;
}): Promise<void> {
  const candidates = await tx.select().from(volumes).where(and(
    eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
  )).orderBy(volumes.orgId, volumes.id).for('update');
  for (const volume of candidates) {
    if (volume.juicefsQuotaRecoveryIncidentId) {
      if (volume.juicefsQuotaRecoveryIncidentId !== input.incidentId || volume.juicefsQuotaRecoveryHostId !== input.sourceHostId) {
        await tx.update(volumes).set({ writeLocked: true, juicefsQuotaRecoveryState: 'manual_required' })
          .where(and(eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryIncidentId, volume.juicefsQuotaRecoveryIncidentId)));
      }
      continue;
    }
    const request = { volumeId: volume.id, incidentId: input.incidentId, conservative: true };
    const parent = await getOrCreateJuicefsOperation(tx, {
      orgId: volume.orgId, kind: 'quota_repair',
      idempotencyKey: `quota-recovery:${input.incidentId}:${volume.id}`,
      request,
      expected: {
        ...request, organizationId: volume.orgId, volumeGeneration: volume.generation,
        quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
        sourceHostId: input.sourceHostId, quotaRepairIncidentId: input.incidentId,
        quotaRepairLeaseId: input.leaseId, namespaceFingerprint: volume.storageConfigFingerprint,
        previousRootGeneration: input.previousRootGeneration, rootGeneration: input.rootGeneration,
        agentGeneration: input.agentGeneration,
      },
      volumeId: volume.id, hostId: input.sourceHostId,
    });
    if (!parent.created) continue;
    const fenced = await tx.update(volumes).set({
      writeLocked: true, juicefsQuotaRecoveryIncidentId: input.incidentId,
      juicefsQuotaRecoveryHostId: input.sourceHostId, juicefsQuotaRecoveryLeaseId: input.leaseId,
      juicefsQuotaRecoveryOperationId: parent.row.id, juicefsQuotaRecoveryState: 'quiescing',
      juicefsQuotaRecoveryStartedAt: new Date(),
    }).where(and(eq(volumes.id, volume.id), isNull(volumes.juicefsQuotaRecoveryIncidentId))).returning({ id: volumes.id });
    if (fenced.length !== 1) throw new Error('conservative filesystem recovery volume fence lost its exact identity');
    await tx.update(volumeAttachments).set({ quotaRepairLeaseId: input.leaseId, updatedAt: new Date() }).where(and(
      eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
      isNull(volumeAttachments.detachedAt),
    ));
  }
}

/** Host manifests are deliberately allowed to be incomplete during a root
 * loss. The conservative fallback is to fence every nondeleted canonical bare
 * project under the same global epoch; no host path is derived or persisted. */
async function fenceAllGitProjectsForFilesystemRecovery(tx: any, input: {
  incidentId: string; sourceHostId: string; leaseId: string; namespaceFingerprint: string | null;
  previousRootGeneration: string; rootGeneration: string; agentGeneration: string;
}): Promise<boolean> {
  const projects = await tx.select().from(juicefsGitProjects).where(isNull(juicefsGitProjects.deletedAt))
    .orderBy(juicefsGitProjects.id).for('update');
  if (!projects.length) return true;
  if (!input.namespaceFingerprint || !/^[0-9a-f]{64}$/.test(input.namespaceFingerprint)) return false;
  for (const project of projects) {
    const request = { projectId: project.id, incidentId: input.incidentId };
    const parent = await getOrCreateJuicefsOperation(tx, {
      orgId: project.orgId, kind: 'git_project_quota_repair',
      idempotencyKey: `quota-recovery:${input.incidentId}:${project.id}`,
      request,
      expected: {
        ...request, organizationId: project.orgId, projectQuotaBytes: project.quotaBytes,
        projectInodeQuota: project.inodeQuota, namespaceFingerprint: input.namespaceFingerprint,
        quotaRepairIncidentId: input.incidentId, quotaRepairLeaseId: input.leaseId,
        sourceHostId: input.sourceHostId,
        conservative: true,
        previousRootGeneration: input.previousRootGeneration, rootGeneration: input.rootGeneration,
        agentGeneration: input.agentGeneration,
      },
      hostId: input.sourceHostId, gitProjectId: project.id,
    });
    if (!parent.created) continue;
    const applied = await tx.update(juicefsGitProjects).set({
      quotaRepairIncidentId: input.incidentId, quotaRepairHostId: input.sourceHostId,
      quotaRepairLeaseId: input.leaseId, quotaRepairOperationId: parent.row.id,
      quotaRepairState: 'repairing', quotaRepairStartedAt: new Date(), updatedAt: new Date(),
    }).where(and(eq(juicefsGitProjects.id, project.id), isNull(juicefsGitProjects.deletedAt), isNull(juicefsGitProjects.quotaRepairIncidentId)))
      .returning({ id: juicefsGitProjects.id });
    if (!applied.length) throw new Error('Git project recovery fence lost its exact project identity');
  }
  return true;
}

/** A filesystem recovery incident write-locks every JuiceFS volume in every
 * organization, so the reporting host must actually belong to the JuiceFS
 * fleet. Current capability alone cannot be the test: a host reports this
 * incident precisely because its root client is gone, and the heartbeat has
 * already committed its v0 capability by the time the incident is read. The
 * durable enrollment row is the membership proof that survives that
 * retraction -- it exists only for a host that proved the root-only carrier
 * or a healthy mount at some point -- and a still-capable host is accepted
 * directly. Any other credential is refused before it can fence anything. */
export const FILESYSTEM_RECOVERY_INCIDENT_COOLDOWN_MS = 15 * 60_000;

async function hostMayFenceFilesystemRecovery(hostId: string): Promise<boolean> {
  const [host] = await db.select({
    id: hosts.id,
    juicefsVolumeV: hosts.juicefsVolumeV,
    juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
    juicefsBootstrapV: hosts.juicefsBootstrapV,
    juicefsBootstrapConfigFingerprint: hosts.juicefsBootstrapConfigFingerprint,
  }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  if (!host) return false;
  if (hostSupportsJuicefs(host, await readyJuicefsConfigFingerprint())) return true;
  // A host reports a root-recovery incident precisely BECAUSE its root client
  // is gone, so it is advertising v0 at that moment and the capability check
  // above can never pass for a genuine first incident. Requiring capability
  // alone deadlocks a legitimate host: fenced -> v0 -> incident refused ->
  // never acknowledged -> stays fenced forever, advertising v0 with a healthy
  // mount. Observed on a live host.
  //
  // A matching bootstrap carrier is the same membership proof the formatter
  // selection already trusts: the host must present the exact non-secret
  // bootstrap fingerprint this control plane expects, which a host outside the
  // Development filesystem cannot produce. That keeps the property this gate
  // exists for — one arbitrary host credential must not be able to write-lock
  // every organization's volumes — without stranding a real member.
  if (hostSupportsJuicefsBootstrap(host, juicefsBootstrapConfigFingerprint())) return true;
  const [enrolled] = await db.select({ hostId: juicefsHostEnrollments.hostId }).from(juicefsHostEnrollments).where(and(
    eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
    eq(juicefsHostEnrollments.hostId, hostId),
    eq(juicefsHostEnrollments.state, 'succeeded'),
  )).limit(1);
  return !!enrolled;
}

/** Every caller of `ensureFilesystemRecoveryEpoch` must pass this first. That
 * function inserts an epoch when none exists and escalates a live one to
 * `manual_required` on an incident/host mismatch, and any non-completed epoch
 * fences JuiceFS admissions for EVERY organization. So one heartbeat carrying
 * a syntactically valid signal is a filesystem-wide write lock, and it must be
 * reachable only from a host that belongs to this filesystem.
 *
 * A recovery epoch is also a fence ON a filesystem. Before one exists there is
 * nothing it can protect, and its only effect is to fence the bootstrap that
 * would create it — an absorbing state no operator or host can leave, since
 * `bootstrap` is not (and must not be) allowed to run during recovery. This is
 * reachable: an agent that has never observed a root client used to report an
 * incident on a host where the filesystem had never been formatted.
 * Check the bootstrap row's STATE, not readyJuicefsConfigFingerprint(): a
 * rotated bootstrap fingerprint must not make genuine incidents refusable. */
/** A second, different incident id escalates the singleton epoch to
 * `manual_required`, which needs an operator before any JuiceFS write can
 * resume anywhere. That is correct for two hosts losing their roots, but one
 * agent must not reach it by cycling ids: while this host's own epoch is still
 * young and live, a different id from the same host is dropped rather than
 * escalated. A genuinely persistent second incident still escalates once the
 * cooldown has passed.
 *
 * The root-incident recorder held this guard inline, but the three child
 * recorders reached `ensureFilesystemRecoveryEpoch` without it. An agent
 * restart re-derives its durable fences under a freshly minted incident, so a
 * single restart made a child signal escalate the epoch its own root incident
 * had just opened -- fencing every organization with no operator exit. Every
 * intake path takes the same guard. */
async function supersededByLiveEpochCooldown(tx: any, hostId: string, incidentId: string): Promise<boolean> {
  const [live] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
    .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
  return !!live && live.sourceHostId === hostId && live.incidentId !== incidentId
    && ['quiescing', 'repairing', 'reattaching'].includes(live.state)
    && Date.now() - live.startedAt.getTime() < FILESYSTEM_RECOVERY_INCIDENT_COOLDOWN_MS;
}

async function assertHostMayOpenFilesystemRecoveryEpoch(hostId: string): Promise<void> {
  const [bootstrapped] = await db.select({ namespace: juicefsFilesystemBootstraps.namespace })
    .from(juicefsFilesystemBootstraps).where(and(
      eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()),
      eq(juicefsFilesystemBootstraps.state, 'ready'),
    )).limit(1);
  if (!bootstrapped) throw new Error('no bootstrapped JuiceFS filesystem exists to recover');
  if (!(await hostMayFenceFilesystemRecovery(hostId))) {
    throw new Error('host is not a member of the Development JuiceFS filesystem');
  }
}

/** Capture each host's own root-loss evidence beneath the immutable global
 * epoch.  A second host must not be silently discarded merely because the
 * singleton correctly remains a manual fence; later recovery phases consume
 * this journal, not mutable heartbeat metadata. */
async function captureJuicefsFilesystemRecoveryParticipant(
  tx: any,
  epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect,
  hostId: string,
  incident: JuicefsFilesystemRecoveryIncident,
): Promise<'created' | 'duplicate' | 'conflict'> {
  const [bootstrap] = await tx.select({
    bootstrapConfigFingerprint: juicefsFilesystemBootstraps.bootstrapConfigFingerprint,
    configFingerprint: juicefsFilesystemBootstraps.configFingerprint,
    storageIdentityHash: juicefsFilesystemBootstraps.storageIdentityHash,
    filesystemUuid: juicefsFilesystemBootstraps.filesystemUuid,
  }).from(juicefsFilesystemBootstraps).where(and(
    eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()),
    eq(juicefsFilesystemBootstraps.state, 'ready'),
  )).limit(1).for('update');
  if (!bootstrap) throw new Error('ready Development bootstrap disappeared during participant intake');
  const observation = {
    namespace: juicefsNamespace(),
    globalIncidentId: epoch.incidentId,
    recoveryLeaseId: epoch.leaseId,
    hostId,
    localIncidentId: incident.incidentId,
    localPreviousRootGeneration: incident.previousRootGeneration,
    localRootGeneration: incident.rootGeneration,
    originalAgentGeneration: incident.agentGeneration,
    quotaRecoveryManifestComplete: incident.quotaRecoveryManifestComplete,
    rootTransportRecoveryManifestComplete: incident.rootTransportRecoveryManifestComplete,
    gitQuotaRecoveryManifestComplete: incident.gitQuotaRecoveryManifestComplete,
    quotaRecoveryCount: incident.quotaRecoveryCount,
    rootTransportRecoveryCount: incident.rootTransportRecoveryCount,
    gitQuotaRecoveryCount: incident.gitQuotaRecoveryCount,
    quotaRecoveryDigest: incident.quotaRecoveryDigest,
    rootTransportRecoveryDigest: incident.rootTransportRecoveryDigest,
    gitQuotaRecoveryDigest: incident.gitQuotaRecoveryDigest,
    bootstrapConfigFingerprint: bootstrap.bootstrapConfigFingerprint,
    configFingerprint: bootstrap.configFingerprint,
    storageIdentityHash: bootstrap.storageIdentityHash,
    filesystemUuid: bootstrap.filesystemUuid,
    commandRefs: {}, receiptRefs: {},
  };
  const inserted = await tx.insert(juicefsFilesystemRecoveryParticipants).values({
    id: `jffrp_${ulid()}`, ...observation,
  }).onConflictDoNothing().returning();
  if (inserted.length) return 'created';
  const [existing] = await tx.select().from(juicefsFilesystemRecoveryParticipants).where(and(
    eq(juicefsFilesystemRecoveryParticipants.namespace, observation.namespace),
    eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, observation.globalIncidentId),
    eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, observation.recoveryLeaseId),
    eq(juicefsFilesystemRecoveryParticipants.hostId, observation.hostId),
    eq(juicefsFilesystemRecoveryParticipants.localIncidentId, observation.localIncidentId),
  )).limit(1).for('update');
  if (!existing) throw new Error('filesystem recovery participant disappeared after duplicate intake');
  const exact = existing.localPreviousRootGeneration === observation.localPreviousRootGeneration
    && existing.localRootGeneration === observation.localRootGeneration
    && existing.originalAgentGeneration === observation.originalAgentGeneration
    && existing.quotaRecoveryManifestComplete === observation.quotaRecoveryManifestComplete
    && existing.rootTransportRecoveryManifestComplete === observation.rootTransportRecoveryManifestComplete
    && existing.gitQuotaRecoveryManifestComplete === observation.gitQuotaRecoveryManifestComplete
    && existing.quotaRecoveryCount === observation.quotaRecoveryCount
    && existing.rootTransportRecoveryCount === observation.rootTransportRecoveryCount
    && existing.gitQuotaRecoveryCount === observation.gitQuotaRecoveryCount
    && existing.quotaRecoveryDigest === observation.quotaRecoveryDigest
    && existing.rootTransportRecoveryDigest === observation.rootTransportRecoveryDigest
    && existing.gitQuotaRecoveryDigest === observation.gitQuotaRecoveryDigest
    && existing.bootstrapConfigFingerprint === observation.bootstrapConfigFingerprint
    && existing.configFingerprint === observation.configFingerprint
    && existing.storageIdentityHash === observation.storageIdentityHash
    && existing.filesystemUuid === observation.filesystemUuid;
  return exact ? 'duplicate' : 'conflict';
}

type ParticipantLocalTuple = { incidentId: string; previousRootGeneration: string; rootGeneration: string; agentGeneration: string };

/** Child inventories have no authority by themselves: they attach only to the
 * exact participant already captured from that host's root envelope.  In
 * particular, A's proof cannot be reused to satisfy B's child journal. */
async function participantForJuicefsRecoveryChild(
  tx: any,
  epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect,
  hostId: string,
  local: ParticipantLocalTuple,
) {
  const [participant] = await tx.select().from(juicefsFilesystemRecoveryParticipants).where(and(
    eq(juicefsFilesystemRecoveryParticipants.namespace, juicefsNamespace()),
    eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, epoch.leaseId),
    eq(juicefsFilesystemRecoveryParticipants.hostId, hostId),
    eq(juicefsFilesystemRecoveryParticipants.localIncidentId, local.incidentId),
  )).limit(1).for('update');
  if (!participant || participant.localPreviousRootGeneration !== local.previousRootGeneration
    || participant.localRootGeneration !== local.rootGeneration || participant.originalAgentGeneration !== local.agentGeneration) return null;
  return participant;
}

/** First observation wins.  A duplicate heartbeat must be byte-for-byte the
 * same declaration/local tuple; a changed parent manifest is a visible global
 * conflict, never a JSON overwrite that silently changes a round's evidence. */
async function captureJuicefsRecoveryResourceObligation(tx: any, input: {
  epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect;
  participant: typeof juicefsFilesystemRecoveryParticipants.$inferSelect;
  resourceKind: 'volume_quota' | 'root_transport' | 'git_project_quota';
  resourceId: string; organizationId: string;
  canonicalDeclaration: Record<string, unknown>; localTuple: Record<string, unknown>;
}): Promise<'created' | 'duplicate' | 'conflict'> {
  const row = {
    namespace: juicefsNamespace(),
    globalIncidentId: input.epoch.incidentId,
    recoveryLeaseId: input.epoch.leaseId,
    participantHostId: input.participant.hostId,
    participantLocalIncidentId: input.participant.localIncidentId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    organizationId: input.organizationId,
    canonicalDeclaration: input.canonicalDeclaration,
    localTuple: input.localTuple,
    commandRefs: {}, receiptRefs: {},
  };
  const inserted = await tx.insert(juicefsFilesystemRecoveryResourceObligations).values({ id: `jffro_${ulid()}`, ...row })
    .onConflictDoNothing().returning();
  if (inserted.length) return 'created';
  const [existing] = await tx.select().from(juicefsFilesystemRecoveryResourceObligations).where(and(
    eq(juicefsFilesystemRecoveryResourceObligations.namespace, row.namespace),
    eq(juicefsFilesystemRecoveryResourceObligations.globalIncidentId, row.globalIncidentId),
    eq(juicefsFilesystemRecoveryResourceObligations.recoveryLeaseId, row.recoveryLeaseId),
    eq(juicefsFilesystemRecoveryResourceObligations.participantHostId, row.participantHostId),
    eq(juicefsFilesystemRecoveryResourceObligations.participantLocalIncidentId, row.participantLocalIncidentId),
    eq(juicefsFilesystemRecoveryResourceObligations.resourceKind, row.resourceKind),
    eq(juicefsFilesystemRecoveryResourceObligations.resourceId, row.resourceId),
  )).limit(1).for('update');
  if (!existing) throw new Error('filesystem recovery obligation disappeared after duplicate intake');
  return existing.organizationId === row.organizationId
    && canonicalJson(existing.canonicalDeclaration) === canonicalJson(row.canonicalDeclaration)
    && canonicalJson(existing.localTuple) === canonicalJson(row.localTuple)
    ? 'duplicate' : 'conflict';
}

type RecoveryRoundSnapshot = {
  fleet: Array<{ hostId: string; observationDigest: string; observedAt: Date; incident: Record<string, unknown> | null }>;
  enrolledFleetDigest: string;
  participantSetDigest: string;
  obligationSetDigest: string;
};

function participantRoundIdentity(row: typeof juicefsFilesystemRecoveryParticipants.$inferSelect) {
  return {
    hostId: row.hostId, localIncidentId: row.localIncidentId,
    previousRootGeneration: row.localPreviousRootGeneration, rootGeneration: row.localRootGeneration,
    agentGeneration: row.originalAgentGeneration,
    quotaRecoveryManifestComplete: row.quotaRecoveryManifestComplete,
    rootTransportRecoveryManifestComplete: row.rootTransportRecoveryManifestComplete,
    gitQuotaRecoveryManifestComplete: row.gitQuotaRecoveryManifestComplete,
    quotaRecoveryCount: row.quotaRecoveryCount, rootTransportRecoveryCount: row.rootTransportRecoveryCount,
    gitQuotaRecoveryCount: row.gitQuotaRecoveryCount, quotaRecoveryDigest: row.quotaRecoveryDigest,
    rootTransportRecoveryDigest: row.rootTransportRecoveryDigest, gitQuotaRecoveryDigest: row.gitQuotaRecoveryDigest,
    bootstrapConfigFingerprint: row.bootstrapConfigFingerprint, configFingerprint: row.configFingerprint,
    storageIdentityHash: row.storageIdentityHash, filesystemUuid: row.filesystemUuid,
  };
}

export function participantMatchesIncident(row: typeof juicefsFilesystemRecoveryParticipants.$inferSelect, incident: JuicefsFilesystemRecoveryIncident): boolean {
  return row.localIncidentId === incident.incidentId
    && row.localPreviousRootGeneration === incident.previousRootGeneration
    && row.localRootGeneration === incident.rootGeneration
    && row.originalAgentGeneration === incident.agentGeneration
    && row.quotaRecoveryManifestComplete === incident.quotaRecoveryManifestComplete
    && row.rootTransportRecoveryManifestComplete === incident.rootTransportRecoveryManifestComplete
    && row.gitQuotaRecoveryManifestComplete === incident.gitQuotaRecoveryManifestComplete
    && row.quotaRecoveryCount === incident.quotaRecoveryCount
    && row.rootTransportRecoveryCount === incident.rootTransportRecoveryCount
    && row.gitQuotaRecoveryCount === incident.gitQuotaRecoveryCount
    && row.quotaRecoveryDigest === incident.quotaRecoveryDigest
    && row.rootTransportRecoveryDigest === incident.rootTransportRecoveryDigest
    && row.gitQuotaRecoveryDigest === incident.gitQuotaRecoveryDigest;
}

/** A heartbeat intake token names the exact root envelope and every bounded
 * child declaration that arrived with it.  It is intentionally independent of
 * the host's mutable metadata timestamps: an older handler may certify only
 * the token it observed, never a newer heartbeat it did not persist. */
export type JuicefsFilesystemRecoveryHeartbeatIntake = {
  // This distinguishes an explicit healthy `null` from an older agent that
  // omitted the envelope. Both decode to incident:null, but only the former
  // is a fresh authenticated recovery witness.
  rootIncidentReported: boolean;
  incident: JuicefsFilesystemRecoveryIncident | null;
  quotaSignals: JuicefsQuotaRecoverySignal[];
  rootSignals: JuicefsRootRecoverySignal[];
  gitSignals: JuicefsGitQuotaRecoverySignal[];
  gitManifestComplete: boolean;
};

export function juicefsFilesystemRecoveryHeartbeatIntakeToken(input: JuicefsFilesystemRecoveryHeartbeatIntake): string {
  return sha256hex(canonicalJson({
    rootIncidentReported: input.rootIncidentReported,
    incident: input.incident,
    quotaSignals: input.quotaSignals,
    rootSignals: input.rootSignals,
    gitSignals: input.gitSignals,
    gitManifestComplete: input.gitManifestComplete,
  }));
}

function obligationRoundIdentity(row: typeof juicefsFilesystemRecoveryResourceObligations.$inferSelect) {
  return {
    participantHostId: row.participantHostId, participantLocalIncidentId: row.participantLocalIncidentId,
    resourceKind: row.resourceKind, resourceId: row.resourceId, organizationId: row.organizationId,
    canonicalDeclaration: row.canonicalDeclaration, localTuple: row.localTuple,
  };
}

type ConservativeQuotaEcho = {
  participant: typeof juicefsFilesystemRecoveryParticipants.$inferSelect;
  epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect;
  organizationId: string;
  volumeId: string;
  canonicalDeclaration: Record<string, unknown>;
  localTuple: Record<string, unknown>;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// A complete empty source manifest is immutable physical evidence.  A later
// local quota journal can nevertheless be produced by CP's all-volume
// conservative initializer.  That journal is recovery progress, not a
// retroactive source declaration.  This proof deliberately binds it to the
// exact CP parent and receipt; anything less remains an obligation.
function conservativeQuotaEchoParentMatches(parent: typeof juicefsVolumeOperations.$inferSelect, input: ConservativeQuotaEcho): boolean {
  const expected = record(parent.expected);
  const result = record(parent.result);
  const canonical = input.canonicalDeclaration;
  const tuple = input.localTuple;
  return input.participant.hostId === input.epoch.sourceHostId && input.participant.localIncidentId === input.epoch.incidentId
    && input.participant.quotaRecoveryManifestComplete && input.participant.quotaRecoveryCount === 0
    && parent.kind === 'quota_repair' && parent.orgId === input.organizationId && parent.volumeId === input.volumeId
    && parent.hostId === input.epoch.sourceHostId
    && expected?.conservative === true && expected.volumeId === input.volumeId && expected.organizationId === input.organizationId
    && expected.quotaRepairIncidentId === input.epoch.incidentId && expected.quotaRepairLeaseId === input.epoch.leaseId
    && expected.sourceHostId === input.epoch.sourceHostId
    && expected.volumeGeneration === Number(canonical.volumeGeneration)
    && expected.quotaBytes === canonical.quotaBytes && expected.inodeQuota === canonical.inodeQuota
    && expected.namespaceFingerprint === canonical.namespaceFingerprint
    && expected.previousRootGeneration === input.epoch.previousRootGeneration && expected.rootGeneration === input.epoch.rootGeneration
    && expected.agentGeneration === input.epoch.agentGeneration
    && expected.previousRootGeneration === tuple.previousRootGeneration && expected.rootGeneration === tuple.rootGeneration
    && expected.agentGeneration === tuple.agentGeneration && tuple.incidentId === input.epoch.incidentId
    && tuple.agentGeneration === input.participant.originalAgentGeneration
    && tuple.previousRootGeneration === input.participant.localPreviousRootGeneration
    && tuple.rootGeneration === input.participant.localRootGeneration
    && tuple.reportedVolumeGeneration === canonical.volumeGeneration
    && tuple.reportedQuotaBytes === canonical.quotaBytes && tuple.reportedInodeQuota === canonical.inodeQuota
    && result?.conservativeInit === true && result.incidentId === input.epoch.incidentId
    && result.quotaRepairLeaseId === input.epoch.leaseId;
}

async function isPersistedConservativeQuotaEcho(tx: any, input: ConservativeQuotaEcho): Promise<boolean> {
  const parents = await tx.select().from(juicefsVolumeOperations).where(and(
    eq(juicefsVolumeOperations.kind, 'quota_repair'), eq(juicefsVolumeOperations.orgId, input.organizationId),
    eq(juicefsVolumeOperations.volumeId, input.volumeId),
  ));
  const matching = [];
  for (const parent of parents as Array<typeof juicefsVolumeOperations.$inferSelect>) {
    if (!conservativeQuotaEchoParentMatches(parent, input)) continue;
    const [volume] = await tx.select().from(volumes).where(and(
      eq(volumes.id, input.volumeId), eq(volumes.orgId, input.organizationId), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
    )).limit(1);
    if (!volume || !volume.writeLocked || volume.juicefsQuotaRecoveryIncidentId !== input.epoch.incidentId
      || volume.juicefsQuotaRecoveryLeaseId !== input.epoch.leaseId || volume.juicefsQuotaRecoveryHostId !== input.epoch.sourceHostId
      || volume.juicefsQuotaRecoveryOperationId !== parent.id
      || !['quiescing', 'repairing', 'acknowledged', 'reattaching', 'manual_required'].includes(volume.juicefsQuotaRecoveryState ?? '')
      || volume.generation !== Number(input.canonicalDeclaration.volumeGeneration)
      || volume.sizeGb * JUICEFS_GIB !== input.canonicalDeclaration.quotaBytes || volume.inodeQuota !== input.canonicalDeclaration.inodeQuota
      || volume.storageConfigFingerprint !== input.canonicalDeclaration.namespaceFingerprint) continue;
    matching.push(parent.id);
  }
  return matching.length === 1;
}

function quotaSignalTuple(signal: JuicefsQuotaRecoverySignal): Record<string, unknown> {
  return { incidentId: signal.incidentId, previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration,
    agentGeneration: signal.agentGeneration, reportedVolumeGeneration: signal.volumeGeneration,
    reportedQuotaBytes: signal.quotaBytes, reportedInodeQuota: signal.inodeQuota };
}

async function isCurrentConservativeQuotaEcho(tx: any, input: {
  epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect;
  participant: typeof juicefsFilesystemRecoveryParticipants.$inferSelect;
  volume: typeof volumes.$inferSelect;
  signal: JuicefsQuotaRecoverySignal;
}): Promise<boolean> {
  const { epoch, participant, volume, signal } = input;
  if (volume.driver !== 'juicefs' || volume.deletedAt || !volume.writeLocked || volume.juicefsQuotaRecoveryIncidentId !== epoch.incidentId
    || volume.juicefsQuotaRecoveryLeaseId !== epoch.leaseId || volume.juicefsQuotaRecoveryHostId !== epoch.sourceHostId
    || !volume.juicefsQuotaRecoveryOperationId
    || !['quiescing', 'repairing', 'acknowledged', 'reattaching', 'manual_required'].includes(volume.juicefsQuotaRecoveryState ?? '')) return false;
  const [parent] = await tx.select().from(juicefsVolumeOperations)
    .where(eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId)).limit(1);
  if (!parent) return false;
  return conservativeQuotaEchoParentMatches(parent, {
    epoch, participant, organizationId: volume.orgId, volumeId: volume.id,
    canonicalDeclaration: { volumeGeneration: String(volume.generation), quotaBytes: volume.sizeGb * JUICEFS_GIB,
      inodeQuota: volume.inodeQuota, namespaceFingerprint: volume.storageConfigFingerprint },
    localTuple: quotaSignalTuple(signal),
  });
}

async function effectiveRecoveryObligations(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect,
  participants: Array<typeof juicefsFilesystemRecoveryParticipants.$inferSelect>,
  obligations: Array<typeof juicefsFilesystemRecoveryResourceObligations.$inferSelect>) {
  const participantByKey = new Map(participants.map((participant) => [`${participant.hostId}\0${participant.localIncidentId}`, participant]));
  const effective: Array<typeof juicefsFilesystemRecoveryResourceObligations.$inferSelect> = [];
  for (const obligation of obligations) {
    const participant = participantByKey.get(`${obligation.participantHostId}\0${obligation.participantLocalIncidentId}`);
    if (obligation.resourceKind === 'volume_quota' && participant
      && await isPersistedConservativeQuotaEcho(tx, { epoch, participant, organizationId: obligation.organizationId,
        volumeId: obligation.resourceId, canonicalDeclaration: obligation.canonicalDeclaration as Record<string, unknown>,
        localTuple: obligation.localTuple as Record<string, unknown> })) continue;
    effective.push(obligation);
  }
  return effective;
}

/** Build a fresh, complete fleet answer.  Participant rows are immutable
 * historical facts and are deliberately insufficient by themselves: every
 * enrolled host must also provide a current authenticated heartbeat answer.
 * A peer's own captured incident is valid evidence; only unknown/mismatched
 * peer evidence blocks a seal. */
async function recoveryRoundSnapshot(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect): Promise<RecoveryRoundSnapshot | null> {
  // The source host is admitted on its enrollment row alone, not on
  // `succeeded`. Requiring the incident's own host to be a healthy member is
  // self-contradictory: an open incident fences it, a fenced host refuses the
  // retained join by design (juicefs_volumes.go validateWitness), and the join
  // is the only way to reach `succeeded`. An enrollment that was not already
  // `succeeded` when the incident opened could therefore never become one, so
  // the round never sealed, the epoch never left `quiescing`, its quota fences
  // stayed `required` and the host was withheld from scheduling for good --
  // with no operator exit, because `/resume` only admits `manual_required`.
  // Membership here is not taken on trust: the source still has to present a
  // participant record whose incident identity, generations and fingerprints
  // match this epoch exactly, plus a fresh authenticated heartbeat, below.
  const enrolled = await tx.select({ hostId: juicefsHostEnrollments.hostId }).from(juicefsHostEnrollments).where(and(
    eq(juicefsHostEnrollments.namespace, juicefsNamespace()),
    or(eq(juicefsHostEnrollments.state, 'succeeded'), eq(juicefsHostEnrollments.hostId, epoch.sourceHostId)),
  )).orderBy(juicefsHostEnrollments.hostId).for('update');
  if (!enrolled.length || !enrolled.some((row: { hostId: string }) => row.hostId === epoch.sourceHostId)) return null;
  const memberIds = enrolled.map((row: { hostId: string }) => row.hostId);
  const members = await tx.select({ id: hosts.id, state: hosts.state, lastHeartbeat: hosts.lastHeartbeat, metadata: hosts.metadata })
    .from(hosts).where(inArray(hosts.id, memberIds)).orderBy(hosts.id).for('update');
  if (members.length !== memberIds.length) return null;
  const participants = await tx.select().from(juicefsFilesystemRecoveryParticipants).where(and(
    eq(juicefsFilesystemRecoveryParticipants.namespace, juicefsNamespace()),
    eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, epoch.leaseId),
  )).orderBy(juicefsFilesystemRecoveryParticipants.hostId, juicefsFilesystemRecoveryParticipants.localIncidentId).for('update');
  const obligations = await tx.select().from(juicefsFilesystemRecoveryResourceObligations).where(and(
    eq(juicefsFilesystemRecoveryResourceObligations.namespace, juicefsNamespace()),
    eq(juicefsFilesystemRecoveryResourceObligations.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryResourceObligations.recoveryLeaseId, epoch.leaseId),
  )).orderBy(juicefsFilesystemRecoveryResourceObligations.participantHostId, juicefsFilesystemRecoveryResourceObligations.participantLocalIncidentId,
    juicefsFilesystemRecoveryResourceObligations.resourceKind, juicefsFilesystemRecoveryResourceObligations.resourceId).for('update');
  const effectiveObligations = await effectiveRecoveryObligations(tx, epoch, participants, obligations);
  const freshAfter = Date.now() - 60_000;
  const fleet: RecoveryRoundSnapshot['fleet'] = [];
  for (const member of members) {
    const observation = (member.metadata as Record<string, unknown> | null)?.juicefsRootRecoveryObservation as Record<string, unknown> | undefined;
    const observedAtText = typeof observation?.observedAt === 'string' ? observation.observedAt : '';
    const observedAt = new Date(observedAtText);
    const reported = observation?.reported;
    const incident = observation?.incident;
    if (member.state !== 'ready' || !member.lastHeartbeat || member.lastHeartbeat.getTime() <= freshAfter
      || !Number.isFinite(observedAt.getTime()) || observedAt.getTime() <= freshAfter || observedAt.getTime() > Date.now()
      || reported !== true || (incident !== null && !validFilesystemIncident(incident as JuicefsFilesystemRecoveryIncident))) return null;
    const semanticIncident = incident as Record<string, unknown> | null;
    if (incident !== null) {
      const local = incident as JuicefsFilesystemRecoveryIncident;
      const matching = participants.some((participant: typeof juicefsFilesystemRecoveryParticipants.$inferSelect) => participant.hostId === member.id
        && participantMatchesIncident(participant, local));
      if (!matching) return null;
      // The source's current incident is additionally the immutable epoch
      // identity. A peer may report its own independently captured incident.
      if (member.id === epoch.sourceHostId && (local.incidentId !== epoch.incidentId
        || local.previousRootGeneration !== epoch.previousRootGeneration || local.rootGeneration !== epoch.rootGeneration
        || local.agentGeneration !== epoch.agentGeneration)) return null;
    } else if (member.id === epoch.sourceHostId) return null;
    const intake = (member.metadata as Record<string, unknown> | null)?.juicefsRecoveryIntake as Record<string, unknown> | undefined;
    const intakeToken = typeof intake?.token === 'string' ? intake.token : '';
    const completedToken = typeof intake?.completedToken === 'string' ? intake.completedToken : '';
    if (!/^[0-9a-f]{64}$/.test(intakeToken) || intakeToken !== completedToken) return null;
    // The intake token covers the complete current delivery (including child
    // progress states) and is used only for its CAS. A sealed fleet observes
    // immutable root evidence; a normal required -> repairing transition or
    // an acknowledged child omitted by a later heartbeat must not rewrite the
    // fleet answer. The immutable participant/obligation set digests below
    // bind the original manifest and every durable declared child identity.
    const observationDigest = sha256hex(canonicalJson({ hostId: member.id, incident: semanticIncident }));
    fleet.push({ hostId: member.id, observationDigest, observedAt, incident: semanticIncident });
  }
  return {
    fleet,
    enrolledFleetDigest: sha256hex(canonicalJson(fleet.map(({ hostId, observationDigest }) => ({ hostId, observationDigest })))),
    participantSetDigest: sha256hex(canonicalJson(participants.map(participantRoundIdentity))),
    obligationSetDigest: sha256hex(canonicalJson(effectiveObligations.map(obligationRoundIdentity))),
  };
}

async function invalidateRecoveryRound(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect,
  reason: 'late_observation' | 'immutable_set_changed' | 'fleet_changed'): Promise<void> {
  await tx.update(juicefsFilesystemRecoveryRounds).set({ state: 'invalidated', invalidatedAt: new Date(), invalidationReason: reason })
    .where(and(eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryRounds.globalIncidentId, epoch.incidentId),
      eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryRounds.state, 'sealed')));
}

/** Seal once, then only accept the same set. A changed fleet or immutable
 * evidence invalidates the old round before any release gate can act. A
 * successor is allowed only before root work exists; after work is issued the
 * old receipts remain historical and a new global drain is required. */
async function sealedRecoveryRound(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect, create: boolean): Promise<boolean> {
  // Epochs created before 0076 have no participant journal to seal. Keep
  // their already-established conservative recovery path operable; every
  // current heartbeat-created epoch captures a participant before it can reach
  // this gate and is therefore subject to the round protocol below.
  const [anyParticipant] = await tx.select({ id: juicefsFilesystemRecoveryParticipants.id }).from(juicefsFilesystemRecoveryParticipants).where(and(
    eq(juicefsFilesystemRecoveryParticipants.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, epoch.leaseId),
  )).limit(1).for('update');
  if (!anyParticipant) return true;
  const snapshot = await recoveryRoundSnapshot(tx, epoch);
  const [active] = await tx.select().from(juicefsFilesystemRecoveryRounds).where(and(
    eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryRounds.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryRounds.state, 'sealed'),
  )).limit(1).for('update');
  if (active) {
    if (!snapshot) return false;
    const exact = active.enrolledFleetDigest === snapshot.enrolledFleetDigest
      && active.participantSetDigest === snapshot.participantSetDigest && active.obligationSetDigest === snapshot.obligationSetDigest;
    if (exact) return true;
    await invalidateRecoveryRound(tx, epoch, active.enrolledFleetDigest !== snapshot.enrolledFleetDigest ? 'fleet_changed' : 'immutable_set_changed');
    await markFilesystemEpochManual(tx, epoch.incidentId);
    return false;
  }
  if (!create || !snapshot) return false;
  const prior = await tx.select({ roundNumber: juicefsFilesystemRecoveryRounds.roundNumber })
    .from(juicefsFilesystemRecoveryRounds).where(and(eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()),
      eq(juicefsFilesystemRecoveryRounds.globalIncidentId, epoch.incidentId), eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, epoch.leaseId)))
    .orderBy(sql`${juicefsFilesystemRecoveryRounds.roundNumber} desc`).limit(1).for('update');
  // A retained root fence is historical work, not permission to create a
  // successor round.  It may adopt one first-ever sealed round so current
  // enrolled participants can make the old epoch observable, but once any
  // round exists (including an invalidated no-work round) a new global drain
  // is required.  Never reinterpret a legacy boolean as absence authority.
  if (prior[0]) return false;
  const roundId = `jffrr_${ulid()}`;
  const roundNumber = 1;
  await tx.insert(juicefsFilesystemRecoveryRounds).values({
    id: roundId, namespace: juicefsNamespace(), globalIncidentId: epoch.incidentId, recoveryLeaseId: epoch.leaseId,
    roundNumber, state: 'sealed', enrolledFleetDigest: snapshot.enrolledFleetDigest,
    participantSetDigest: snapshot.participantSetDigest, obligationSetDigest: snapshot.obligationSetDigest,
    // The first post-0078 seal of an already fenced epoch inherits the exact
    // original fence time.  That makes old work visibly issued without
    // changing the epoch, lease, command set, or any root evidence.
    workIssuedAt: epoch.rootsFencedAt ?? undefined,
  });
  await tx.insert(juicefsFilesystemRecoveryRoundObservations).values(snapshot.fleet.map((observation) => ({
    id: `jffrro_${ulid()}`, roundId, hostId: observation.hostId, observationDigest: observation.observationDigest,
    observedAt: observation.observedAt, incident: observation.incident,
  })));
  return true;
}

function matchingHeartbeatChildDeclarations(input: JuicefsFilesystemRecoveryHeartbeatIntake): boolean {
  if (!input.incident) return input.quotaSignals.length === 0 && input.rootSignals.length === 0 && input.gitSignals.length === 0;
  if (!validFilesystemIncident(input.incident)) return false;
  const sameTuple = (signal: { incidentId: string; previousRootGeneration: string; rootGeneration: string; agentGeneration: string }) => signal.incidentId === input.incident!.incidentId
    && signal.previousRootGeneration === input.incident!.previousRootGeneration && signal.rootGeneration === input.incident!.rootGeneration
    && signal.agentGeneration === input.incident!.agentGeneration;
  const unique = (values: string[]) => new Set(values).size === values.length;
  return input.quotaSignals.every((signal) => validSignal(signal) && sameTuple(signal))
    && input.rootSignals.every((signal) => validRootSignal(signal) && sameTuple(signal))
    && input.gitSignals.every((signal) => validGitSignal(signal) && sameTuple(signal))
    && unique(input.quotaSignals.map(signal => signal.volumeId))
    && unique(input.rootSignals.map(signal => signal.attachmentId))
    && unique(input.gitSignals.map(signal => signal.projectId));
}

/** Certify a heartbeat's root envelope and bounded children only after their
 * persistence has been positively read back.  The token CAS is the race
 * boundary: a slow earlier handler cannot mark a later heartbeat complete.
 * It proves declared CP rows, not an unreported physical inventory. */
export async function certifyJuicefsFilesystemRecoveryHeartbeatIntake(hostId: string, input: JuicefsFilesystemRecoveryHeartbeatIntake): Promise<boolean> {
  const token = juicefsFilesystemRecoveryHeartbeatIntakeToken(input);
  if (!input.rootIncidentReported || !matchingHeartbeatChildDeclarations(input)) return false;
  return db.transaction(async (tx) => {
    // Match sealing's global epoch -> enrolled host order.  Taking the host
    // first here used to form host -> epoch against seal's epoch -> host.
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    const [host] = await tx.select({ metadata: hosts.metadata }).from(hosts).where(eq(hosts.id, hostId)).limit(1).for('update');
    const metadata = (host?.metadata ?? {}) as Record<string, unknown>;
    const intake = metadata.juicefsRecoveryIntake as Record<string, unknown> | undefined;
    const observation = metadata.juicefsRootRecoveryObservation as Record<string, unknown> | undefined;
    if (intake?.token !== token || observation?.reported !== input.rootIncidentReported
      || canonicalJson(observation?.incident ?? null) !== canonicalJson(input.incident)) return false;
    if (input.incident) {
      if (!epoch) return false;
      const [participant] = await tx.select().from(juicefsFilesystemRecoveryParticipants).where(and(
        eq(juicefsFilesystemRecoveryParticipants.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryParticipants.globalIncidentId, epoch.incidentId),
        eq(juicefsFilesystemRecoveryParticipants.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryParticipants.hostId, hostId),
        eq(juicefsFilesystemRecoveryParticipants.localIncidentId, input.incident.incidentId),
      )).limit(1).for('update');
      if (!participant || !participantMatchesIncident(participant, input.incident)) return false;
      const obligations = await tx.select().from(juicefsFilesystemRecoveryResourceObligations).where(and(
        eq(juicefsFilesystemRecoveryResourceObligations.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryResourceObligations.globalIncidentId, epoch.incidentId),
        eq(juicefsFilesystemRecoveryResourceObligations.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryResourceObligations.participantHostId, hostId),
        eq(juicefsFilesystemRecoveryResourceObligations.participantLocalIncidentId, input.incident.incidentId),
      )).for('update');
      const exact = (resourceKind: string, resourceId: string, localTuple: Record<string, unknown>) => obligations.some((row: typeof juicefsFilesystemRecoveryResourceObligations.$inferSelect) => row.resourceKind === resourceKind
        && row.resourceId === resourceId && canonicalJson(row.localTuple) === canonicalJson(localTuple));
      const quotaTuple = quotaSignalTuple;
      const rootTuple = (signal: JuicefsRootRecoverySignal) => ({ incidentId: signal.incidentId, previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration, agentGeneration: signal.agentGeneration, volumeId: signal.volumeId, reportedVolumeGeneration: signal.volumeGeneration, attachmentId: signal.attachmentId, attachEpoch: signal.attachEpoch });
      const gitTuple = (signal: JuicefsGitQuotaRecoverySignal) => ({ incidentId: signal.incidentId, previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration, agentGeneration: signal.agentGeneration, projectId: signal.projectId, reportedProjectQuotaBytes: signal.projectQuotaBytes, reportedProjectInodeQuota: signal.projectInodeQuota, namespaceFingerprint: signal.namespaceFingerprint });
      const effectiveObligations = await effectiveRecoveryObligations(tx, epoch, [participant], obligations);
      let exactQuotaSignals = true;
      for (const signal of input.quotaSignals) {
        if (exact('volume_quota', signal.volumeId, quotaTuple(signal))) continue;
        const [volume] = await tx.select().from(volumes).where(and(
          eq(volumes.id, signal.volumeId), eq(volumes.orgId, signal.organizationId),
        )).limit(1);
        if (!volume || !(await isCurrentConservativeQuotaEcho(tx, { epoch, participant, volume, signal }))) {
          exactQuotaSignals = false;
          break;
        }
      }
      if (!exactQuotaSignals
        || !input.rootSignals.every((signal) => exact('root_transport', signal.attachmentId, rootTuple(signal)))
        || !input.gitSignals.every((signal) => exact('git_project_quota', signal.projectId, gitTuple(signal)))) return false;
      const declared = [
        ['volume_quota', participant.quotaRecoveryManifestComplete, participant.quotaRecoveryCount],
        ['root_transport', participant.rootTransportRecoveryManifestComplete, participant.rootTransportRecoveryCount],
        ['git_project_quota', participant.gitQuotaRecoveryManifestComplete, participant.gitQuotaRecoveryCount],
      ] as const;
      // A complete original manifest must have every declared child retained
      // durably, even if the host now omits terminal/acknowledged entries from
      // its current beat. An incomplete original manifest remains incomplete;
      // this certification never promotes it into physical-absence authority.
      if (declared.some(([kind, complete, count]) => complete && effectiveObligations.filter((row: typeof juicefsFilesystemRecoveryResourceObligations.$inferSelect) => row.resourceKind === kind).length !== count)) return false;
    }
    const updated = await tx.update(hosts).set({
      metadata: sql`jsonb_set(COALESCE(${hosts.metadata}, '{}'::jsonb), '{juicefsRecoveryIntake,completedToken}', to_jsonb(${token}::text), true)`,
    }).where(and(eq(hosts.id, hostId), sql`${hosts.metadata} -> 'juicefsRecoveryIntake' ->> 'token' = ${token}`)).returning({ id: hosts.id });
    return updated.length === 1;
  });
}

async function markRecoveryRoundWorkIssued(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect): Promise<void> {
  await tx.update(juicefsFilesystemRecoveryRounds).set({ workIssuedAt: new Date() }).where(and(
    eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryRounds.globalIncidentId, epoch.incidentId),
    eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryRounds.state, 'sealed'),
    isNull(juicefsFilesystemRecoveryRounds.workIssuedAt),
  ));
}

/** Shared admission gate for recovery-owned dispatch and the explicit runtime
 * abort endpoint. Legacy pre-participant epochs retain their prior fence; all
 * heartbeat-created epochs require the exact sealed current round. */
export async function juicefsRecoveryRoundAllowsWork(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect): Promise<boolean> {
  // Once the roots are fenced, permission to keep working is a question about
  // the journal, not about a live witness. Re-deriving the snapshot here made
  // the last phase unreachable: a source that has finished recovering
  // correctly reports no incident, which nulls the snapshot (and shifts the
  // fleet digest), so this returned false forever and
  // finalizeJuicefsFilesystemRecoveryEpoch could never complete the epoch --
  // leaving `reattaching` and its namespace-wide admission fence up for good.
  // Measured on the rig: both hosts healthy and v3, every field of the durable
  // ACK matching the epoch exactly, and the epoch still unable to finish.
  //
  // The sealed round already proved the fleet at the moment the fence went on,
  // and that proof is immutable. This is the same rule releaseJuicefsTransport
  // Closure states for closure release: after the ACK is durable, completion
  // is checked against the journal because released agents have legitimately
  // cleared their witness. Sealing a NEW round still re-derives the snapshot
  // and still refuses a changed fleet -- that path is untouched.
  if (epoch.rootsFencedAt) {
    const [sealed] = await tx.select({ id: juicefsFilesystemRecoveryRounds.id }).from(juicefsFilesystemRecoveryRounds).where(and(
      eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()),
      eq(juicefsFilesystemRecoveryRounds.globalIncidentId, epoch.incidentId),
      eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, epoch.leaseId),
      eq(juicefsFilesystemRecoveryRounds.state, 'sealed'),
      isNull(juicefsFilesystemRecoveryRounds.invalidatedAt),
    )).limit(1);
    if (sealed) return true;
  }
  return sealedRecoveryRound(tx, epoch, false);
}

/** Called after a heartbeat has persisted its root envelope and every bounded
 * child inventory. Keeping this after child intake prevents a root-only
 * transaction from sealing an empty obligation set while the same heartbeat's
 * quota/RO/Git declarations are still on their way to durable storage. */
export async function sealJuicefsFilesystemRecoveryRound(): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    return epoch ? sealedRecoveryRound(tx, epoch, true) : false;
  });
}

/** Start the filesystem-wide fence from the mandatory host incident, before
 * inspecting either bounded child manifest. A false completeness bit means
 * the only safe interpretation is "repair all canonical quota roots". */
export async function recordJuicefsFilesystemRecoveryIncident(
  hostId: string,
  incident: JuicefsFilesystemRecoveryIncident,
): Promise<void> {
  if (!validFilesystemIncident(incident)) return;
  await assertHostMayOpenFilesystemRecoveryEpoch(hostId);
  await db.transaction(async (tx) => {
    // Global singleton first, then every organization advisory, then resource
    // rows. Every signal/dispatcher follows this same total order.
    //
    // A second, different incident id escalates the singleton epoch to
    // `manual_required`, which needs an operator before any JuiceFS write can
    // resume. That escalation is correct for two hosts losing their roots, but
    // one flapping agent must not be able to reach it by cycling ids: while
    // this host's own epoch is still young and live, a different id from the
    // same host is dropped rather than escalated. A genuinely persistent
    // second incident still escalates once the cooldown has passed.
    if (await supersededByLiveEpochCooldown(tx, hostId, incident.incidentId)) {
      // Do not replace the young global owner, but never let that compatibility
      // cooldown hide a genuine second local root loss from a sealed round.
      const [live] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      if (live) {
        await captureJuicefsFilesystemRecoveryParticipant(tx, live, hostId, incident);
        const [sealed] = await tx.select({ id: juicefsFilesystemRecoveryRounds.id }).from(juicefsFilesystemRecoveryRounds).where(and(
          eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryRounds.globalIncidentId, live.incidentId),
          eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, live.leaseId), eq(juicefsFilesystemRecoveryRounds.state, 'sealed'),
        )).limit(1).for('update');
        // Preserve the old anti-flap behavior before a round exists, but a
        // sealed round turns the same local change into durable invalidating
        // evidence: it may not be silently hidden by the cooldown.
        if (sealed) {
          await invalidateRecoveryRound(tx, live, 'late_observation');
          await markFilesystemEpochManual(tx, live.incidentId);
        }
      }
      return;
    }
    const epochResult = await ensureFilesystemRecoveryEpoch(tx, { incidentId: incident.incidentId, sourceHostId: hostId });
    let epoch = epochResult.epoch;
    // Capture before respecting the singleton's conflict/manual early return:
    // B's local evidence belongs under A's original global incident and lease.
    // A forged rewrite of an existing (global, lease, host, local) key leaves
    // its first observation intact and preserves the existing manual fence.
    const [priorRound] = await tx.select({ id: juicefsFilesystemRecoveryRounds.id }).from(juicefsFilesystemRecoveryRounds).where(and(
      eq(juicefsFilesystemRecoveryRounds.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryRounds.globalIncidentId, epoch.incidentId),
      eq(juicefsFilesystemRecoveryRounds.recoveryLeaseId, epoch.leaseId), eq(juicefsFilesystemRecoveryRounds.state, 'sealed'),
    )).limit(1).for('update');
    const participant = await captureJuicefsFilesystemRecoveryParticipant(tx, epoch, hostId, incident);
    if (participant === 'conflict') {
      // A changed current heartbeat cannot rewrite its immutable participant
      // row. If that row was part of a sealed set, make the mismatch durable
      // immediately instead of waiting for a later release gate to notice it.
      await invalidateRecoveryRound(tx, epoch, 'late_observation');
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return;
    }
    if (participant === 'created' && (hostId !== epoch.sourceHostId || incident.incidentId !== epoch.incidentId) && priorRound) {
      await invalidateRecoveryRound(tx, epoch, 'late_observation');
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return;
    }
    if (participant === 'created' && (hostId !== epoch.sourceHostId || incident.incidentId !== epoch.incidentId)) {
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return;
    }
    if (epoch.incidentId !== incident.incidentId || epoch.sourceHostId !== hostId || epoch.state === 'manual_required') return;
    const [bound] = await tx.update(juicefsFilesystemRecoveryEpochs).set({
      previousRootGeneration: incident.previousRootGeneration, rootGeneration: incident.rootGeneration,
      agentGeneration: incident.agentGeneration,
      attachmentManifestComplete: incident.quotaRecoveryManifestComplete && incident.rootTransportRecoveryManifestComplete,
      gitManifestComplete: incident.gitQuotaRecoveryManifestComplete,
      quotaRecoveryCount: incident.quotaRecoveryCount, rootTransportRecoveryCount: incident.rootTransportRecoveryCount,
      gitQuotaRecoveryCount: incident.gitQuotaRecoveryCount, quotaRecoveryDigest: incident.quotaRecoveryDigest,
      rootTransportRecoveryDigest: incident.rootTransportRecoveryDigest, gitQuotaRecoveryDigest: incident.gitQuotaRecoveryDigest,
      quotaRecoveryManifestComplete: incident.quotaRecoveryManifestComplete,
      rootTransportRecoveryManifestComplete: incident.rootTransportRecoveryManifestComplete,
      gitQuotaRecoveryManifestComplete: incident.gitQuotaRecoveryManifestComplete,
      updatedAt: new Date(),
    }).where(and(
      eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()),
      eq(juicefsFilesystemRecoveryEpochs.incidentId, incident.incidentId),
      eq(juicefsFilesystemRecoveryEpochs.sourceHostId, hostId),
      inArray(juicefsFilesystemRecoveryEpochs.state, ['quiescing', 'repairing', 'reattaching']),
    )).returning();
    if (!bound) return;
    epoch = bound;
    // A checkpoint parent stays `pending` while its freeze/clone/thaw children
    // own the host commands. A root-generation loss can make every remaining
    // child impossible to prove: the source is v0, and a local host barrier
    // may have been lost or restarted. Do not leave phase two waiting forever
    // for that parent. Mark the public checkpoint manual under canonical
    // epoch -> all-org -> volume -> operation locks, retain every attachment
    // lease/write fence, and let the epoch expose the same fail-closed manual
    // recovery instead of pretending a later clone/thaw can be resumed.
    await fenceStagedCheckpointsForFilesystemRecovery(tx, epoch.incidentId);
    // Phase one is intentionally only the globally durable admission fence.
    // Do not capture quotas/generations while an already-admitted resize,
    // checkpoint, restore or delete can still change them. The bounded
    // advance pass waits those old writer operations out, then locks and
    // snapshots every canonical root in one post-drain transaction.
  });
}

/**
 * Checkpoint is a multi-stage operation: the public parent is deliberately
 * pending while its quiesce/resume children own commands.  A root-loss epoch
 * must not wait on that parent once source-root continuity is gone.  The
 * global incident itself is proof that a fresh stage cannot safely be started,
 * so conservatively fence every active checkpoint rather than attempting to
 * infer which host happened to be between fsfreeze, clone, or thaw.
 *
 * This does not release checkpoint leases, attachment command fences, or the
 * volume write lock.  `preFenceLifecycleDrain` subsequently turns the epoch
 * into its visible manual state, which preserves the global admission fence;
 * an operator must reconcile the host-side barrier before any clone or writer
 * is allowed to proceed.
 */
async function fenceStagedCheckpointsForFilesystemRecovery(tx: any, incidentId: string): Promise<void> {
  await lockAllFilesystemRecoveryOrgs(tx);
  const candidates = await tx.select({ id: juicefsVolumeOperations.id, volumeId: juicefsVolumeOperations.volumeId })
    .from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'checkpoint'),
      inArray(juicefsVolumeOperations.state, ['pending', 'dispatched']),
    )).orderBy(juicefsVolumeOperations.orgId, juicefsVolumeOperations.volumeId, juicefsVolumeOperations.id);
  for (const candidate of candidates) {
    if (!candidate.volumeId) continue;
    // Completion/admission uses this same resource-before-operation order. Do
    // not lock an operation first here: a same-key replay then forms a real
    // PostgreSQL cycle instead of a harmless lost race.
    const [volume] = await tx.select().from(volumes).where(and(
      eq(volumes.id, candidate.volumeId), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
    )).limit(1).for('update');
    if (!volume) continue;
    const [operation] = await tx.select().from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.id, candidate.id), eq(juicefsVolumeOperations.kind, 'checkpoint'),
      inArray(juicefsVolumeOperations.state, ['pending', 'dispatched']),
    )).limit(1).for('update');
    if (!operation || operation.volumeId !== volume.id) continue;
    const volumeApplied = await tx.update(volumes).set({ writeLocked: true }).where(and(
      eq(volumes.id, volume.id), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
    )).returning({ id: volumes.id });
    const parentApplied = await tx.update(juicefsVolumeOperations).set({
      state: 'uncertain',
      error: 'root-loss incident interrupted staged checkpoint; host barrier requires manual recovery',
      manualRequiredAt: new Date(), manualResolution: 'attachment_transport', updatedAt: new Date(),
    }).where(and(
      eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.kind, 'checkpoint'),
      inArray(juicefsVolumeOperations.state, ['pending', 'dispatched']),
    )).returning({ id: juicefsVolumeOperations.id });
    if (volumeApplied.length !== 1 || parentApplied.length !== 1) {
      throw new Error(`filesystem recovery checkpoint fence lost its exact lifecycle identity for ${incidentId}`);
    }
  }
}

/** Old lifecycle operations were admitted before the global incident existed.
 * The epoch blocks new mutations immediately, but immutable repair parents
 * must be created only after these pre-epoch writers have either completed or
 * become a visible manual fence.  In particular, snapshotting a volume before
 * an already-dispatched resize/checkpoint/restore/delete settles can capture
 * a generation/quota no host can later prove. */
async function preFenceLifecycleDrain(tx: any): Promise<'clear' | 'wait' | 'manual'> {
  const operations = await tx.select({ state: juicefsVolumeOperations.state })
    .from(juicefsVolumeOperations).where(and(
      inArray(juicefsVolumeOperations.kind, [...ROOT_RECOVERY_WRITER_KINDS]),
      inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
    )).for('update');
  if (operations.some((operation: { state: string }) => operation.state === 'uncertain')) return 'manual';
  return operations.length ? 'wait' : 'clear';
}

/** Phase two of a root-loss incident.  The first heartbeat transaction has
 * already committed the singleton epoch, so all ordinary new admissions are
 * fenced. Once the prior lifecycle drain is clear, lock the current canonical
 * roots and create their exact repair parents in this one transaction. */
export async function advanceJuicefsFilesystemRecoveryRootFencing(): Promise<number> {
  const fingerprint = await readyJuicefsConfigFingerprint();
  return db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(and(
      eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.state, 'quiescing'),
      isNull(juicefsFilesystemRecoveryEpochs.rootsFencedAt),
    )).limit(1).for('update');
    if (!epoch) return 0;
    if (!epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration) {
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return 0;
    }
    if (!(await sealedRecoveryRound(tx, epoch, true))) {
      // A round that cannot seal used to return 0 forever: no state change, no
      // escalation and no log line anywhere, so a permanently wedged namespace
      // was indistinguishable from one that was merely still draining. There
      // is no operator endpoint for `quiescing` either -- `/resume` admits only
      // `manual_required` -- so silence here meant no exit at all. Bound the
      // wait and escalate, which both names the stall and makes the existing
      // manual paths reachable.
      if (Date.now() - epoch.startedAt.getTime() > ROUND_SEAL_STALL_MS) {
        console.warn(`[juicefs-recovery] epoch ${epoch.incidentId} could not seal a round for `
          + `${Math.round((Date.now() - epoch.startedAt.getTime()) / 60_000)}m; escalating to manual_required`);
        await markFilesystemEpochManual(tx, epoch.incidentId, 'round_seal_stalled');
      }
      return 0;
    }
    // Epoch -> every org advisory -> resource roots -> operation rows. Hold
    // the canonical roots before inspecting lifecycle work so a pre-incident
    // writer either finishes first or waits behind this transaction; it cannot
    // change the quota/generation between our drain proof and parent capture.
    await lockAllFilesystemRecoveryOrgs(tx);
    await tx.select({ id: volumes.id }).from(volumes).where(and(
      eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
    )).orderBy(volumes.orgId, volumes.id).for('update');
    await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects).where(isNull(juicefsGitProjects.deletedAt))
      .orderBy(juicefsGitProjects.orgId, juicefsGitProjects.id).for('update');
    const drain = await preFenceLifecycleDrain(tx);
    if (drain === 'manual') {
      await markFilesystemEpochManual(tx, epoch.incidentId, 'pre_fence_drain');
      return 0;
    }
    if (drain !== 'clear') return 0;
    // A partially deployed older CP may already have written a child parent
    // before this post-drain protocol. Do not silently reuse an old immutable
    // quota/generation snapshot; require an operator rather than repairing a
    // different root from the one the parent claims.
    const [preexistingVolume] = await tx.select({ id: volumes.id }).from(volumes)
      .where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId)).limit(1).for('update');
    const [preexistingProject] = await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects)
      .where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId)).limit(1).for('update');
    if (preexistingVolume || preexistingProject) {
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return 0;
    }
    await fenceAllVolumesForFilesystemRecovery(tx, {
      incidentId: epoch.incidentId, sourceHostId: epoch.sourceHostId, leaseId: epoch.leaseId,
      previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration,
      agentGeneration: epoch.agentGeneration,
    });
    const projectsFenced = await fenceAllGitProjectsForFilesystemRecovery(tx, {
      incidentId: epoch.incidentId, sourceHostId: epoch.sourceHostId, leaseId: epoch.leaseId,
      namespaceFingerprint: fingerprint,
      previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration,
      agentGeneration: epoch.agentGeneration,
    });
    if (!projectsFenced) {
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return 0;
    }
    const [advanced] = await tx.update(juicefsFilesystemRecoveryEpochs).set({
      rootsFencedAt: new Date(), state: 'repairing', updatedAt: new Date(),
    }).where(and(
      eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
      eq(juicefsFilesystemRecoveryEpochs.state, 'quiescing'), isNull(juicefsFilesystemRecoveryEpochs.rootsFencedAt),
    )).returning({ namespace: juicefsFilesystemRecoveryEpochs.namespace });
    if (advanced) await markRecoveryRoundWorkIssued(tx, epoch);
    return advanced ? 1 : 0;
  });
}

export class JuicefsRecoveryResumeError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

/** Resume only the pre-repair coordinator, never clear its filesystem fence.
 * The exact incident/source/lease tuple prevents a delayed operator request
 * from changing a replacement incident. Repairing/reattaching failures need
 * their resource-specific proof and are deliberately not reset here. */
export async function resumeJuicefsFilesystemRecovery(input: {
  incidentId: string; sourceHostId: string; leaseId: string;
}) {
  const admission = await db.transaction(async tx => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    const refuse = (code: string, message: string): never => { throw new JuicefsRecoveryResumeError(code, message); };
    if (!epoch) return refuse('juicefs_recovery_not_found', 'no configured filesystem recovery exists');
    if (epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId) {
      return refuse('juicefs_recovery_identity_changed', 'recovery identity changed; read the current incident before retrying');
    }
    if (['quiescing', 'repairing', 'reattaching'].includes(epoch.state)) return { state: epoch.state, resumed: false, resumeAcknowledged: false };
    // A global namespace-mutation fence can only be lifted by the ordinary
    // all-ACK reattach transition below.  Do not reset the epoch here: the
    // transition re-locks every resource and proves the sealed round again.
    if (epoch.state === 'manual_required' && epoch.rootsFencedAt !== null && epoch.manualResolution === 'namespace_mutation') {
      return { state: epoch.state, resumed: false, resumeAcknowledged: true };
    }
    if (epoch.state !== 'manual_required' || epoch.rootsFencedAt !== null) {
      return refuse('juicefs_recovery_specific_resolution_required', 'this recovery requires resource-specific repair evidence');
    }
    // Older namespace_mutation reasons conflate a drain and a second incident.
    // They need the additional fresh all-member proof below, never just retry.
    const legacyDrain = epoch.manualResolution === 'namespace_mutation';
    // A stalled seal belongs here for the same reason a pre-fence drain does,
    // and on strictly weaker evidence: the branch above has already proved
    // rootsFencedAt is null, so this epoch never fenced a single root. Leaving
    // it out would make the escalation a dead end -- visible, named, and with
    // no way back -- which is only marginally better than the silent wedge it
    // replaced. Resuming re-enters quiescing and re-proves the sealed round
    // through the same fresh all-member evidence gate below.
    const stalledSeal = epoch.manualResolution === 'round_seal_stalled';
    if (epoch.manualResolution !== 'pre_fence_drain' && !legacyDrain && !stalledSeal) {
      return refuse('juicefs_recovery_specific_resolution_required', 'the incident is not a proven interrupted lifecycle drain');
    }
    if (!epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration) {
      return refuse('juicefs_recovery_evidence_incomplete', 'the incident has no complete root-generation identity');
    }
    const [bootstrap] = await tx.select().from(juicefsFilesystemBootstraps)
      .where(and(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()), eq(juicefsFilesystemBootstraps.state, 'ready'))).limit(1);
    // Dispatch holds org/resource/operation before host. Keep the same order
    // or a checkpoint dispatcher and this operator request can deadlock.
    await lockAllFilesystemRecoveryOrgs(tx);
    await tx.select({ id: volumes.id }).from(volumes).where(and(eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt)))
      .orderBy(volumes.orgId, volumes.id).for('update');
    await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects).where(isNull(juicefsGitProjects.deletedAt))
      .orderBy(juicefsGitProjects.orgId, juicefsGitProjects.id).for('update');
    const drain = await preFenceLifecycleDrain(tx);
    const fleet = await tx.select().from(hosts).orderBy(hosts.id).for('share');
    const source = fleet.find(host => host.id === input.sourceHostId && host.state === 'ready'
      && host.lastHeartbeat && host.lastHeartbeat.getTime() > Date.now() - 60_000);
    if (!bootstrap || !source) return refuse('juicefs_recovery_source_unavailable', 'the recovery source and bootstrapped filesystem must be available');
    // Membership for the source is its enrollment row plus the exact
    // bootstrap carrier checked below, not a `succeeded` state. An open
    // incident fences its own source, and a fenced host can reach neither
    // capability nor a completed join, so demanding `succeeded` here refused
    // exactly the host this resume exists to recover. The carrier fingerprint
    // is the real evidence -- a host outside this filesystem cannot produce it
    // -- and `hostMayFenceFilesystemRecovery` already accepts it alone, so
    // requiring a row as well keeps this gate the stricter of the two. Same
    // reasoning as recoveryRoundSnapshot.
    const [enrolled] = await tx.select({ hostId: juicefsHostEnrollments.hostId }).from(juicefsHostEnrollments).where(and(
      eq(juicefsHostEnrollments.namespace, juicefsNamespace()), eq(juicefsHostEnrollments.hostId, source.id),
    )).limit(1);
    if (!hostSupportsJuicefs(source, bootstrap.configFingerprint)
      && !(enrolled && hostSupportsJuicefsBootstrap(source, bootstrap.bootstrapConfigFingerprint))) {
      return refuse('juicefs_recovery_source_identity_changed', 'the source must prove current filesystem membership');
    }
    if (legacyDrain) {
      // Old CP versions conflated a failed lifecycle drain and a conflicting
      // host incident. Adopt neither from the reason alone: re-prove the exact
      // source and every enrolled/capable peer from authenticated heartbeats.
      const enrolledRows = await tx.select({ id: juicefsHostEnrollments.hostId }).from(juicefsHostEnrollments)
        .where(and(eq(juicefsHostEnrollments.namespace, juicefsNamespace()), eq(juicefsHostEnrollments.state, 'succeeded')));
      const memberIds = new Set(enrolledRows.map(row => row.id));
      const freshAfter = Date.now() - 60_000;
      for (const member of fleet) {
        if (member.id !== source.id && !memberIds.has(member.id)
          && !hostSupportsJuicefs(member, bootstrap.configFingerprint)
          && !hostSupportsJuicefsBootstrap(member, bootstrap.bootstrapConfigFingerprint)) continue;
        const observation = (member.metadata as Record<string, any> | null)?.juicefsRootRecoveryObservation;
        if (member.state !== 'ready' || !member.lastHeartbeat || member.lastHeartbeat.getTime() <= freshAfter
          || observation?.reported !== true || !Number.isFinite(Date.parse(observation.observedAt))
          || Date.parse(observation.observedAt) <= freshAfter || Date.parse(observation.observedAt) > Date.now()) {
          return refuse('juicefs_recovery_fleet_evidence_incomplete', 'every filesystem member must provide fresh explicit recovery evidence');
        }
        const reported = observation.incident as JuicefsFilesystemRecoveryIncident | null;
        if (member.id === source.id) {
          if (!reported || !validFilesystemIncident(reported) || reported.incidentId !== epoch.incidentId
            || reported.previousRootGeneration !== epoch.previousRootGeneration || reported.rootGeneration !== epoch.rootGeneration
            || reported.agentGeneration !== epoch.agentGeneration) {
            return refuse('juicefs_recovery_source_identity_changed', 'the current root incident no longer matches the recovery owner');
          }
        } else if (reported !== null || !hostSupportsJuicefs(member, bootstrap.configFingerprint)) {
          return refuse('juicefs_recovery_conflicting_incident', 'another filesystem member is not proven healthy and incident-free');
        }
      }
    }
    // A pre-incident uncertain writer must first be resolved through its own
    // host proof. Resetting this bit alone cannot make that writer harmless.
    if (drain === 'manual') {
      return refuse('juicefs_recovery_operations_unresolved', 'resolve uncertain lifecycle operations before resuming filesystem recovery');
    }
    const [volume] = await tx.select({ id: volumes.id }).from(volumes)
      .where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId)).limit(1);
    const [project] = await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects)
      .where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId)).limit(1);
    if (volume || project) return refuse('juicefs_recovery_specific_resolution_required', 'existing repair roots require their own recovery proof');
    await tx.update(juicefsFilesystemRecoveryEpochs).set({
      state: 'quiescing', manualRequiredAt: null, manualResolution: null, updatedAt: new Date(),
      // Root-fencing always captures ALL canonical roots. Keep the host's
      // manifest flags unchanged: they are immutable ACK receipt identity,
      // not a switch that asks the coordinator for conservative repair.
    }).where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, input.incidentId),
      eq(juicefsFilesystemRecoveryEpochs.leaseId, input.leaseId), eq(juicefsFilesystemRecoveryEpochs.state, 'manual_required')));
    return { state: 'quiescing', resumed: true, resumeAcknowledged: false };
  });
  // resumeAcknowledged is an internal handoff between admission and the
  // reattach transition below. It must never reach the caller: this value is
  // the admin resume route's response body.
  if (!admission.resumeAcknowledged) {
    const { resumeAcknowledged: _internal, ...result } = admission;
    return result;
  }
  const advanced = await advanceJuicefsFilesystemRecoveryReattach({ incidentId: input.incidentId, sourceHostId: input.sourceHostId, leaseId: input.leaseId });
  if (!advanced) throw new JuicefsRecoveryResumeError('juicefs_recovery_specific_resolution_required', 'every exact recovery child must be acknowledged before the global fence can resume');
  return { state: 'reattaching', resumed: true };
}

/** Record a host-root incident with no raw state map. The first compatible
 * incident wins the volume lock; a conflicting later incident cannot replace
 * it and instead escalates the existing barrier to manual recovery. */
export async function recordJuicefsQuotaRecoverySignals(hostId: string, signals: JuicefsQuotaRecoverySignal[]): Promise<void> {
  // A child signal opens or escalates the same filesystem-wide epoch as the
  // root incident does, so it carries the same membership requirement.
  await assertHostMayOpenFilesystemRecoveryEpoch(hostId);
  for (const signal of signals) {
    if (!validSignal(signal)) continue;
    await db.transaction(async (tx) => {
      // The global epoch is the first lock in every recovery path. Taking an
      // org advisory first here would deadlock a concurrent Git/project signal
      // which has to inspect the singleton before its sorted org set.
      await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      // A source which lost its old root may replay the old child inventory
      // after its lease was explicitly retired and a successor was adopted.
      // This narrow proof checks the immutable journal plus the old parent's
      // root/generation/quota declaration. It intentionally does not apply to
      // root envelopes: those remain a fresh global safety signal.
      if (await isSupersededAdoptedQuotaSignal(tx, { hostId, ...signal })) return;
      if (await supersededByLiveEpochCooldown(tx, hostId, signal.incidentId)) return;
      const epochResult = await ensureFilesystemRecoveryEpoch(tx, { incidentId: signal.incidentId, sourceHostId: hostId });
      const epoch = epochResult.epoch;
      const participant = await participantForJuicefsRecoveryChild(tx, epoch, hostId, signal);
      // A missing/different local root envelope makes the child inventory
      // non-authoritative. Never borrow another member's participant row.
      if (!participant) return;
      await lockJuicefsVolumeOrgInTransaction(tx, signal.organizationId);
      const [volume] = await tx.select().from(volumes).where(and(
        eq(volumes.id, signal.volumeId), eq(volumes.orgId, signal.organizationId),
      )).limit(1).for('update');
      if (!volume || volume.driver !== 'juicefs' || volume.deletedAt) return;

      const signalMatchesCurrentQuota = volume.generation === Number(signal.volumeGeneration)
        && volume.sizeGb * JUICEFS_GIB === signal.quotaBytes && volume.inodeQuota === signal.inodeQuota;
      if (!signalMatchesCurrentQuota || (participant.configFingerprint !== null && volume.storageConfigFingerprint !== participant.configFingerprint)) {
        await markFilesystemEpochManual(tx, epoch.incidentId);
        return;
      }
      // The host reports every durable local quota fence.  A fence created by
      // our own all-volume conservative initializer is progress under the
      // already-captured empty manifest, not a newly discovered physical
      // source child.  Require the exact CP parent+receipt before omitting it.
      if (await isCurrentConservativeQuotaEcho(tx, { epoch, participant, volume, signal })) return;
      const obligation = await captureJuicefsRecoveryResourceObligation(tx, {
        epoch, participant, resourceKind: 'volume_quota', resourceId: volume.id, organizationId: volume.orgId,
        canonicalDeclaration: { volumeGeneration: String(volume.generation), quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, namespaceFingerprint: volume.storageConfigFingerprint },
        // Progress is mutable telemetry, not the immutable child identity.
        // Hosts normally advance required -> repairing -> ready and may omit
        // a terminal child from later beats; retaining `state` here made that
        // normal progress look like a forged replacement declaration.
        localTuple: { incidentId: signal.incidentId, previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration, agentGeneration: signal.agentGeneration, reportedVolumeGeneration: signal.volumeGeneration, reportedQuotaBytes: signal.quotaBytes, reportedInodeQuota: signal.inodeQuota },
      });
      if (obligation === 'conflict') {
        await markFilesystemEpochManual(tx, epoch.incidentId);
        return;
      }
      // The root envelope is the durable admission fence. Capture the local
      // obligation above, but do not mint a parent before phase two fences the
      // canonical roots and the global epoch remains source-owned.
      if (!epoch.rootsFencedAt) return;
      const epochMatches = epoch.incidentId === signal.incidentId && epoch.sourceHostId === hostId && epoch.state !== 'manual_required';

      // Child signals never decide that an empty sibling manifest is safe.
      // The mandatory root envelope owns conservative all-resource fallback.
      if (volume.juicefsQuotaRecoveryIncidentId) {
        if (volume.juicefsQuotaRecoveryIncidentId !== signal.incidentId || volume.juicefsQuotaRecoveryHostId !== hostId) {
          await tx.update(volumes).set({
            writeLocked: true, juicefsQuotaRecoveryState: 'manual_required',
          }).where(and(eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryIncidentId, volume.juicefsQuotaRecoveryIncidentId)));
        }
        return;
      }

      const leaseId = epoch.leaseId;
      const request = requestFor(signal);
      const parent = await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId,
        kind: 'quota_repair',
        // One root incident intentionally covers every affected attachment.
        // Operation uniqueness is org/kind/key, so the volume must be part of
        // the durable key or a same-org multi-volume crash silently drops all
        // but the first writer fence.
        idempotencyKey: `quota-recovery:${signal.incidentId}:${volume.id}`,
        request,
        expected: {
          ...request,
          // The caller-visible incident is immutable, but all repair/receipt
          // comparisons use the CP-locked declaration. A stale host cache
          // therefore cannot overwrite authority or make a late repair look
          // valid for a resized volume.
          volumeGeneration: volume.generation,
          quotaBytes: volume.sizeGb * JUICEFS_GIB,
          inodeQuota: volume.inodeQuota,
          reportedVolumeGeneration: signal.volumeGeneration,
          reportedQuotaBytes: signal.quotaBytes,
          reportedInodeQuota: signal.inodeQuota,
          sourceHostId: hostId,
          quotaRepairLeaseId: leaseId,
          repairOperationId: null,
          ackOperationId: null,
          namespaceFingerprint: volume.storageConfigFingerprint,
        },
        volumeId: volume.id,
        hostId,
      });
      // A duplicated heartbeat is already represented by the volume fence;
      // do not mutate a durable operation owned by another transaction.
      if (!parent.created) return;

      const ambiguousWriter = await tx.select({ id: volumeAttachments.id }).from(volumeAttachments).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
        isNull(volumeAttachments.detachedAt),
        sql`(${volumeAttachments.state} IN ('detaching', 'failed') OR (${volumeAttachments.state} = 'pending' AND ${volumeAttachments.operationCommandId} IS NOT NULL))`,
      )).limit(1).for('update');
      // An old attachment can retain quota metadata across an online resize.
      // Never discard that crash signal: hold the current volume closed and
      // visibly require recovery. The host cannot safely repair against a
      // quota identity it did not prove current, so it must not receive a
      // repair lease until an explicit canonical reconciliation exists.
      // Even a stale quota identity must first stop every known writer. Once
      // quiesced, the repair host receives the CP-current limits and either
      // proves that canonical identity or returns a fenced/manual outcome; a
      // mismatch can never be silently ignored while peers keep writing.
      const state = epochMatches && signal.state === 'required' && !ambiguousWriter.length ? 'quiescing' : 'manual_required';
      await tx.update(volumes).set({
        writeLocked: true,
        juicefsQuotaRecoveryIncidentId: signal.incidentId,
        juicefsQuotaRecoveryHostId: hostId,
        juicefsQuotaRecoveryLeaseId: leaseId,
        juicefsQuotaRecoveryOperationId: parent.row.id,
        juicefsQuotaRecoveryState: state,
        juicefsQuotaRecoveryStartedAt: new Date(),
      }).where(and(eq(volumes.id, volume.id), isNull(volumes.juicefsQuotaRecoveryIncidentId)));
      // Freeze every active RW desired export before the dispatcher can issue
      // another attach. A pre-existing in-flight export was escalated above;
      // pending-without-command was never exported and safely remains pending.
      await tx.update(volumeAttachments).set({ quotaRepairLeaseId: leaseId, updatedAt: new Date() }).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
        isNull(volumeAttachments.detachedAt),
      ));
      if (state === 'manual_required') {
        await tx.update(juicefsVolumeOperations).set({
          state: 'uncertain', error: signalMatchesCurrentQuota
            ? 'quota recovery incident requires manual writer classification'
            : 'quota recovery incident quota or generation does not match the current volume declaration',
          manualRequiredAt: new Date(), manualResolution: 'attachment_transport', updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, parent.row.id), eq(juicefsVolumeOperations.state, 'pending')));
      }
    });
  }
}

export async function recordJuicefsRootRecoverySignals(hostId: string, signals: JuicefsRootRecoverySignal[]): Promise<void> {
  // A child signal opens or escalates the same filesystem-wide epoch as the
  // root incident does, so it carries the same membership requirement.
  await assertHostMayOpenFilesystemRecoveryEpoch(hostId);
  for (const signal of signals) {
    if (!validRootSignal(signal)) continue;
    await db.transaction(async (tx) => {
      if (await supersededByLiveEpochCooldown(tx, hostId, signal.incidentId)) return;
      const epochResult = await ensureFilesystemRecoveryEpoch(tx, { incidentId: signal.incidentId, sourceHostId: hostId });
      const epoch = epochResult.epoch;
      const participant = await participantForJuicefsRecoveryChild(tx, epoch, hostId, signal);
      if (!participant) return;
      await lockJuicefsVolumeOrgInTransaction(tx, signal.organizationId);
      const [volume] = await tx.select().from(volumes).where(and(
        eq(volumes.id, signal.volumeId), eq(volumes.orgId, signal.organizationId), eq(volumes.driver, 'juicefs'),
      )).limit(1).for('update');
      if (!volume || volume.deletedAt || volume.generation !== Number(signal.volumeGeneration)
        || (participant.configFingerprint !== null && volume.storageConfigFingerprint !== participant.configFingerprint)) return;
      const [attachment] = await tx.select().from(volumeAttachments).where(and(
        eq(volumeAttachments.id, signal.attachmentId), eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.hostId, hostId),
      )).limit(1).for('update');
      // The host sends this only after teardown. Convert exactly the previous
      // RO desired export to a new epoch; an RW attachment must use the quota
      // recovery path and cannot be smuggled through this inventory.
      if (!attachment || attachment.driver !== 'juicefs' || attachment.mode !== 'ro' || attachment.state !== 'attached'
        || attachment.detachedAt || attachment.attachEpoch !== signal.attachEpoch) return;
      const obligation = await captureJuicefsRecoveryResourceObligation(tx, {
        epoch, participant, resourceKind: 'root_transport', resourceId: attachment.id, organizationId: volume.orgId,
        canonicalDeclaration: { volumeId: volume.id, volumeGeneration: String(volume.generation), namespaceFingerprint: volume.storageConfigFingerprint, attachmentId: attachment.id, attachmentHostId: attachment.hostId, mode: attachment.mode, attachEpoch: attachment.attachEpoch },
        localTuple: { incidentId: signal.incidentId, previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration, agentGeneration: signal.agentGeneration, volumeId: signal.volumeId, reportedVolumeGeneration: signal.volumeGeneration, attachmentId: signal.attachmentId, attachEpoch: signal.attachEpoch },
      });
      if (obligation === 'conflict') {
        await markFilesystemEpochManual(tx, epoch.incidentId);
        return;
      }
      if (epoch.incidentId !== signal.incidentId || epoch.sourceHostId !== hostId || epoch.state === 'manual_required' || !epoch.rootsFencedAt) return;
      const newAttachEpoch = attachment.attachEpoch + 1;
      const transitioned = await tx.update(volumeAttachments).set({
        state: 'pending', operationCommandId: null, attachedAt: null, error: null,
        attachEpoch: newAttachEpoch, updatedAt: new Date(),
      }).where(and(eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.state, 'attached'),
        eq(volumeAttachments.attachEpoch, signal.attachEpoch), eq(volumeAttachments.hostId, hostId), isNull(volumeAttachments.detachedAt)))
        .returning({ id: volumeAttachments.id });
      if (!transitioned.length) return;
      // The durable acknowledgement is intentionally separate from normal
      // attach.  Host capability remains v0 until it sees this exact old->new
      // epoch proof, so an ordinary desired attach cannot accidentally clear a
      // root-client recovery inventory after a lost heartbeat response.
      await getOrCreateJuicefsOperation(tx, {
        orgId: volume.orgId,
        kind: 'root_recovery_ack',
        idempotencyKey: `root-recovery-ack:${signal.incidentId}:${attachment.id}:${signal.attachEpoch}`,
        request: {
          incidentId: signal.incidentId, attachmentId: attachment.id, volumeId: volume.id,
          oldAttachEpoch: signal.attachEpoch,
        },
        expected: {
          incidentId: signal.incidentId, attachmentId: attachment.id, volumeId: volume.id,
          organizationId: volume.orgId, volumeGeneration: volume.generation,
          oldAttachEpoch: signal.attachEpoch, newAttachEpoch,
          previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration,
          agentGeneration: signal.agentGeneration, namespaceFingerprint: volume.storageConfigFingerprint,
          sourceHostId: hostId,
        },
        volumeId: volume.id, attachmentId: attachment.id, hostId,
      });
    });
  }
}

/** Project recovery is reported independently because canonical bare repos
 * live outside every volume's /live quota. If the host cannot vouch for a
 * complete manifest, fence every nondeleted project under the epoch rather
 * than treating an unknown hidden writer as absent. */
export async function recordJuicefsGitQuotaRecoverySignals(
  hostId: string,
  signals: JuicefsGitQuotaRecoverySignal[],
  manifestComplete: boolean,
): Promise<void> {
  const valid = signals.filter(validGitSignal);
  const first = valid[0];
  if (!first) return;
  // A child signal opens or escalates the same filesystem-wide epoch as the
  // root incident does, so it carries the same membership requirement.
  await assertHostMayOpenFilesystemRecoveryEpoch(hostId);
  await db.transaction(async (tx) => {
    // Lock all reported organizations in a deterministic order before their
    // project rows. The incomplete-manifest fallback below adds every org, so
    // take a global epoch lock first and never reverse project/org ordering.
    if (await supersededByLiveEpochCooldown(tx, hostId, first.incidentId)) return;
    const epochResult = await ensureFilesystemRecoveryEpoch(tx, { incidentId: first.incidentId, sourceHostId: hostId });
    const epoch = epochResult.epoch;
    const participantSignals: Array<{ participant: typeof juicefsFilesystemRecoveryParticipants.$inferSelect; signal: JuicefsGitQuotaRecoverySignal }> = [];
    for (const signal of valid) {
      const participant = await participantForJuicefsRecoveryChild(tx, epoch, hostId, signal);
      if (!participant) return;
      participantSignals.push({ participant, signal });
    }
    const allProjectOrgs = await tx.select({ orgId: juicefsGitProjects.orgId }).from(juicefsGitProjects)
      .where(isNull(juicefsGitProjects.deletedAt));
    await lockJuicefsRecoveryOrgs(tx, [...valid.map((signal) => signal.organizationId), ...allProjectOrgs.map((row) => row.orgId)]);
    for (const { participant, signal } of participantSignals.sort((a, b) => a.signal.projectId.localeCompare(b.signal.projectId))) {
      const [project] = await tx.select().from(juicefsGitProjects).where(and(
        eq(juicefsGitProjects.id, signal.projectId), eq(juicefsGitProjects.orgId, signal.organizationId), isNull(juicefsGitProjects.deletedAt),
      )).limit(1).for('update');
      const identityMatches = participant.configFingerprint !== null && participant.configFingerprint === signal.namespaceFingerprint;
      if (!project || !identityMatches || project.quotaBytes !== signal.projectQuotaBytes || project.inodeQuota !== signal.projectInodeQuota) {
        await markFilesystemEpochManual(tx, epoch.incidentId);
        return;
      }
      const obligation = await captureJuicefsRecoveryResourceObligation(tx, {
        epoch, participant, resourceKind: 'git_project_quota', resourceId: project.id, organizationId: project.orgId,
        canonicalDeclaration: { projectQuotaBytes: project.quotaBytes, projectInodeQuota: project.inodeQuota, namespaceFingerprint: participant.configFingerprint },
        localTuple: { incidentId: signal.incidentId, previousRootGeneration: signal.previousRootGeneration, rootGeneration: signal.rootGeneration, agentGeneration: signal.agentGeneration, projectId: signal.projectId, reportedProjectQuotaBytes: signal.projectQuotaBytes, reportedProjectInodeQuota: signal.projectInodeQuota, namespaceFingerprint: signal.namespaceFingerprint },
      });
      if (obligation === 'conflict') {
        await markFilesystemEpochManual(tx, epoch.incidentId);
        return;
      }
    }
    if (epoch.incidentId !== first.incidentId || epoch.sourceHostId !== hostId || epoch.state === 'manual_required' || !epoch.rootsFencedAt) return;
    // Current host contract emits a project manifest only after it has a
    // durable identity for every known Git mutation. Any missing/invalid
    // manifest forces all-project fallback; a complete list still uses the
    // same routine today because it is safe and avoids a partial-write gap.
    const fingerprint = valid.find((signal) => signal.namespaceFingerprint)?.namespaceFingerprint ?? null;
    if (!manifestComplete || epochResult.created) {
      await fenceAllGitProjectsForFilesystemRecovery(tx, {
        incidentId: epoch.incidentId, sourceHostId: hostId, leaseId: epoch.leaseId, namespaceFingerprint: fingerprint,
        previousRootGeneration: first.previousRootGeneration, rootGeneration: first.rootGeneration, agentGeneration: first.agentGeneration,
      });
      return;
    }
    // A later exact complete heartbeat must not silently omit a project that
    // was already fenced by the first/incomplete heartbeat. Re-run the same
    // idempotent conservative admission; per-project keys prevent duplicates.
    await fenceAllGitProjectsForFilesystemRecovery(tx, {
      incidentId: epoch.incidentId, sourceHostId: hostId, leaseId: epoch.leaseId, namespaceFingerprint: fingerprint,
      previousRootGeneration: first.previousRootGeneration, rootGeneration: first.rootGeneration, agentGeneration: first.agentGeneration,
    });
  });
}

/** Deliver root-recovery acknowledgements to the reporting host even while it
 * advertises JuiceFS v0.  Host command polling remains available; normal
 * scheduler capability is intentionally not a prerequisite for this one
 * recovery control-plane command. */
export async function dispatchPendingJuicefsRootRecoveryAcks(limit = 100): Promise<number> {
  const candidates = await db.select({ id: juicefsVolumeOperations.id, orgId: juicefsVolumeOperations.orgId })
    .from(juicefsVolumeOperations).where(and(
      eq(juicefsVolumeOperations.kind, 'root_recovery_ack'), eq(juicefsVolumeOperations.state, 'pending'),
    )).orderBy(juicefsVolumeOperations.createdAt).limit(Math.min(Math.max(limit, 0), 100));
  let dispatched = 0;
  for (const candidate of candidates) {
    const hostId = await db.transaction(async (tx) => {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      if (!epoch || !epoch.rootsFencedAt || epoch.state === 'manual_required' || epoch.state === 'completed') return null;
      if (!(await juicefsRecoveryRoundAllowsWork(tx, epoch))) return null;
      await lockAllFilesystemRecoveryOrgs(tx);
      // Read immutable identity without locking the operation first.  Public
      // lifecycle admission holds org -> volume -> attachment -> operation;
      // reversing that here would make a root-transport acknowledgement an
      // operation/resource deadlock edge.  We lock and revalidate the row
      // only after the resource rows below.
      const [draft] = await tx.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.id, candidate.id), eq(juicefsVolumeOperations.kind, 'root_recovery_ack'),
      )).limit(1);
      if (!draft || draft.state !== 'pending' || !draft.volumeId || !draft.attachmentId || !draft.hostId) return null;
      const expected = (draft.expected ?? {}) as Record<string, unknown>;
      const oldAttachEpoch = Number(expected.oldAttachEpoch);
      const newAttachEpoch = Number(expected.newAttachEpoch);
      const generation = Number(expected.volumeGeneration);
      const incidentId = typeof expected.incidentId === 'string' ? expected.incidentId : '';
      const previousRootGeneration = typeof expected.previousRootGeneration === 'string' ? expected.previousRootGeneration : '';
      const rootGeneration = typeof expected.rootGeneration === 'string' ? expected.rootGeneration : '';
      const namespaceFingerprint = typeof expected.namespaceFingerprint === 'string' ? expected.namespaceFingerprint : '';
      if (!Number.isSafeInteger(oldAttachEpoch) || oldAttachEpoch <= 0 || !Number.isSafeInteger(newAttachEpoch) || newAttachEpoch <= oldAttachEpoch
        || !Number.isSafeInteger(generation) || generation <= 0 || !ID.test(incidentId) || !GENERATION.test(previousRootGeneration)
        || !GENERATION.test(rootGeneration) || !/^[0-9a-f]{64}$/.test(namespaceFingerprint)) return null;
      if (epoch.incidentId !== incidentId || epoch.sourceHostId !== draft.hostId) return null;
      const [volume] = await tx.select().from(volumes).where(and(
        eq(volumes.id, draft.volumeId), eq(volumes.orgId, draft.orgId), eq(volumes.driver, 'juicefs'),
        eq(volumes.generation, generation), isNull(volumes.deletedAt), eq(volumes.storageConfigFingerprint, namespaceFingerprint),
      )).limit(1).for('update');
      if (!volume) return null;
      const [attachment] = await tx.select().from(volumeAttachments).where(and(
        eq(volumeAttachments.id, draft.attachmentId), eq(volumeAttachments.volumeId, volume.id),
        eq(volumeAttachments.hostId, draft.hostId), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'ro'),
      )).limit(1).for('update');
      if (!attachment || attachment.state !== 'pending' || attachment.operationCommandId || attachment.detachedAt
        || attachment.attachEpoch !== newAttachEpoch) return null;
      const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(
        eq(hosts.id, draft.hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      )).limit(1).for('update');
      if (!host) return null;
      const [operation] = await tx.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.id, draft.id), eq(juicefsVolumeOperations.kind, 'root_recovery_ack'),
      )).limit(1).for('update');
      if (!operation || operation.state !== 'pending' || operation.hostId !== draft.hostId
        || operation.volumeId !== volume.id || operation.attachmentId !== attachment.id
        || JSON.stringify(operation.expected ?? {}) !== JSON.stringify(draft.expected ?? {})) return null;
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_root_recovery_ack', payload: {
        operationId: operation.id, incidentId, attachmentId: attachment.id, volumeId: volume.id,
        organizationId: volume.orgId, volumeGeneration: volume.generation, namespaceFingerprint,
        oldAttachEpoch, newAttachEpoch, previousRootGeneration, rootGeneration,
      } }, tx);
      const claimed = await tx.update(juicefsVolumeOperations).set({
        commandId, state: 'dispatched', attempt: operation.attempt + 1, updatedAt: new Date(),
      }).where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending')))
        .returning({ id: juicefsVolumeOperations.id });
      return claimed.length ? host.id : null;
    });
    if (hostId) { dispatched++; wakeHost(hostId); }
  }
  return dispatched;
}

/** Queue strict bare-repository repair only after the global writer barrier is
 * empty. The exact reporting v0 host owns the root-loss recovery state; no
 * scheduler capability or cross-host retry can substitute for it. */
export async function dispatchPendingJuicefsGitProjectQuotaRecovery(limit = 50): Promise<number> {
  const candidates = await db.select({ id: juicefsGitProjects.id, orgId: juicefsGitProjects.orgId })
    .from(juicefsGitProjects).where(and(eq(juicefsGitProjects.quotaRepairState, 'repairing'), isNull(juicefsGitProjects.deletedAt)))
    .orderBy(juicefsGitProjects.quotaRepairStartedAt).limit(Math.min(Math.max(limit, 0), 100));
  let dispatched = 0;
  for (const candidate of candidates) {
    const hostId = await db.transaction(async (tx) => {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      if (!epoch || !epoch.rootsFencedAt || epoch.state === 'manual_required' || epoch.state === 'completed') return null;
      if (!(await juicefsRecoveryRoundAllowsWork(tx, epoch))) return null;
      await lockAllFilesystemRecoveryOrgs(tx);
      const [project] = await tx.select().from(juicefsGitProjects).where(and(
        eq(juicefsGitProjects.id, candidate.id), eq(juicefsGitProjects.orgId, candidate.orgId),
      )).limit(1).for('update');
      if (!project || project.deletedAt || project.quotaRepairState !== 'repairing' || !project.quotaRepairIncidentId
        || !project.quotaRepairLeaseId || !project.quotaRepairOperationId || !project.quotaRepairHostId) return null;
      if (epoch.incidentId !== project.quotaRepairIncidentId || epoch.sourceHostId !== project.quotaRepairHostId) return null;
      const barrier = await filesystemWriterBarrier(tx, epoch.incidentId);
      if (barrier === 'manual') { await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'uncertain writer operation before Git repair'); return null; }
      if (barrier !== 'clear') return null;
      const [operation] = await tx.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.id, project.quotaRepairOperationId), eq(juicefsVolumeOperations.kind, 'git_project_quota_repair'),
        eq(juicefsVolumeOperations.gitProjectId, project.id),
      )).limit(1).for('update');
      if (!operation || operation.state !== 'pending' || operation.hostId !== project.quotaRepairHostId) return null;
      const expected = (operation.expected ?? {}) as Record<string, unknown>;
      const fingerprint = typeof expected.namespaceFingerprint === 'string' ? expected.namespaceFingerprint : '';
      if (!/^[0-9a-f]{64}$/.test(fingerprint)) { await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'Git project repair lacks namespace identity'); return null; }
      const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(
        eq(hosts.id, project.quotaRepairHostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      )).limit(1).for('update');
      if (!host) return null;
      const initialization = (operation.result ?? {}) as Record<string, unknown>;
      if (expected.conservative === true && initialization.conservativeInit !== true) {
        if (!epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration) {
          await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'conservative Git recovery lacks the exact root incident identity');
          return null;
        }
        const operationId = juicefsHostStageOperationId(operation.id, 'conservative-init');
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_root_recovery_conservative_init', payload: {
          operationId, incidentId: epoch.incidentId,
          previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration, agentGeneration: epoch.agentGeneration,
          organizationId: project.orgId, namespaceFingerprint: fingerprint, quotaRepairLeaseId: epoch.leaseId,
          projectId: project.id, projectQuotaBytes: project.quotaBytes, projectInodeQuota: project.inodeQuota,
        } }, tx);
        const claimed = await tx.update(juicefsVolumeOperations).set({
          commandId, state: 'dispatched', attempt: operation.attempt + 1, updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending')))
          .returning({ id: juicefsVolumeOperations.id });
        return claimed.length ? host.id : null;
      }
      const repairOperationId = juicefsHostStageOperationId(operation.id, 'repair');
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_git_project_quota_repair', payload: {
        operationId: repairOperationId, projectId: project.id, organizationId: project.orgId,
        projectQuotaBytes: project.quotaBytes, projectInodeQuota: project.inodeQuota,
        namespaceFingerprint: fingerprint, quotaRepairIncidentId: epoch.incidentId, quotaRepairLeaseId: epoch.leaseId,
      } }, tx);
      const claimed = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: operation.attempt + 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, operation.id), eq(juicefsVolumeOperations.state, 'pending')))
        .returning({ id: juicefsVolumeOperations.id });
      return claimed.length ? host.id : null;
    });
    if (hostId) { dispatched++; wakeHost(hostId); }
  }
  return dispatched;
}

/** After every volume and project receives an exact ACK, release the desired
 * RW rows together. The global epoch remains active through reattach, so a
 * second unrelated attach/Git mutation still cannot race the recovery. */
export async function advanceJuicefsFilesystemRecoveryReattach(manualResume?: { incidentId: string; sourceHostId: string; leaseId: string }): Promise<number> {
  const resumeManual = manualResume !== undefined;
  const [candidate] = await db.select().from(juicefsFilesystemRecoveryEpochs).where(and(
    eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), inArray(juicefsFilesystemRecoveryEpochs.state,
      resumeManual ? ['quiescing', 'repairing', 'manual_required'] : ['quiescing', 'repairing']),
  )).limit(1);
  if (!candidate) return 0;
  return db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    if (!epoch || !epoch.rootsFencedAt || epoch.state === 'completed'
      || (epoch.state === 'manual_required' && (!resumeManual || epoch.manualResolution !== 'namespace_mutation'))) return 0;
    if (manualResume && (epoch.incidentId !== manualResume.incidentId || epoch.sourceHostId !== manualResume.sourceHostId || epoch.leaseId !== manualResume.leaseId)) return 0;
    if (!(await juicefsRecoveryRoundAllowsWork(tx, epoch))) return 0;
    // Host capability remains v0 until the final incident ACK. The only
    // exports permitted before that acknowledgement are exact
    // root_recovery_attach stages, queued below after every repair/child ACK.
    // Waiting for the ACK here would deadlock because normal attach is v1
    // gated and the host deliberately refuses normal attach while fenced.
    const recoveryVolumeOrgs = await tx.select({ orgId: volumes.orgId }).from(volumes)
      .where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId));
    const recoveryProjectOrgs = await tx.select({ orgId: juicefsGitProjects.orgId }).from(juicefsGitProjects)
      .where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId));
    await lockJuicefsRecoveryOrgs(tx, [...recoveryVolumeOrgs.map((row) => row.orgId), ...recoveryProjectOrgs.map((row) => row.orgId)]);
    const recoveryVolumes = await tx.select().from(volumes).where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId)).orderBy(volumes.orgId, volumes.id).for('update');
    const recoveryProjects = await tx.select().from(juicefsGitProjects).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId)).orderBy(juicefsGitProjects.orgId, juicefsGitProjects.id).for('update');
    for (const volume of recoveryVolumes) {
      await tx.select({ id: volumeAttachments.id }).from(volumeAttachments).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.quotaRepairLeaseId, volume.juicefsQuotaRecoveryLeaseId!),
      )).for('update');
    }
    // Canonical recovery order is epoch -> all sorted org advisories ->
    // volume/attachment/project rows -> operations. Do not let the barrier
    // lock operation rows before resource rows: public retries use the same
    // resource-first order and PostgreSQL would otherwise deadlock.
    const barrier = await filesystemWriterBarrier(tx, epoch.incidentId);
    if (barrier === 'manual') { await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'uncertain writer operation blocks filesystem recovery'); return 0; }
    if (barrier !== 'clear') return 0;
    if (recoveryVolumes.some((volume) => volume.juicefsQuotaRecoveryState === 'manual_required') || recoveryProjects.some((project) => project.quotaRepairState === 'manual_required')) {
      if (!resumeManual) await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'child recovery requires manual resolution');
      return 0;
    }
    if (recoveryVolumes.some((volume) => volume.juicefsQuotaRecoveryState !== 'acknowledged') || recoveryProjects.some((project) => project.quotaRepairState !== 'acknowledged')) return 0;
    // The state projection is not authority for the manual path: bind every
    // local ACK to its immutable parent tuple before reopening desired exports.
    // Git roots retain their own proof protocol; do not infer that proof from
    // their projection while resolving this quota-only manual path.
    if (resumeManual && recoveryProjects.length) return 0;
    if (resumeManual) for (const volume of recoveryVolumes) {
      const [parent] = await tx.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId!), eq(juicefsVolumeOperations.kind, 'quota_repair'),
        eq(juicefsVolumeOperations.orgId, volume.orgId), eq(juicefsVolumeOperations.volumeId, volume.id),
      )).limit(1).for('update');
      const expected = (parent?.expected ?? {}) as Record<string, unknown>;
      const result = (parent?.result ?? {}) as Record<string, unknown>;
      if (!parent || parent.state !== 'pending' || parent.hostId !== epoch.sourceHostId || !volume.writeLocked
        || expected.quotaRepairIncidentId !== epoch.incidentId
        || expected.quotaRepairLeaseId !== epoch.leaseId || expected.sourceHostId !== epoch.sourceHostId
        || String(expected.volumeGeneration) !== String(volume.generation) || expected.organizationId !== volume.orgId
        || expected.volumeId !== volume.id || expected.namespaceFingerprint !== volume.storageConfigFingerprint
        || expected.quotaBytes !== volume.sizeGb * JUICEFS_GIB || expected.inodeQuota !== volume.inodeQuota
        || result.acknowledged !== true || result.volumeId !== volume.id || result.organizationId !== volume.orgId
        || String(result.volumeGeneration) !== String(volume.generation)
        || result.quotaBytes !== volume.sizeGb * JUICEFS_GIB || result.inodeQuota !== volume.inodeQuota
        || result.repaired !== true || result.quotaRepairIncidentId !== epoch.incidentId || result.quotaRepairLeaseId !== epoch.leaseId
        || String(result.agentGeneration) !== String(epoch.agentGeneration)
        || String(result.previousRootGeneration) !== String(epoch.previousRootGeneration)
        || String(result.rootGeneration) !== String(epoch.rootGeneration)) return 0;
    }
    for (const volume of recoveryVolumes) {
      const advanced = await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'reattaching' }).where(and(
        eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryState, 'acknowledged'), eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId),
      )).returning({ id: volumes.id });
      if (advanced.length !== 1) throw new Error('filesystem recovery volume acknowledgement fence changed');
      await releaseQuotaRecoveryAttachmentLeases(tx, { volumeId: volume.id, quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId! });
    }
    const stateFence = resumeManual
      ? and(inArray(juicefsFilesystemRecoveryEpochs.state, ['quiescing', 'repairing', 'manual_required']), eq(juicefsFilesystemRecoveryEpochs.manualResolution, 'namespace_mutation'),
        eq(juicefsFilesystemRecoveryEpochs.incidentId, manualResume!.incidentId), eq(juicefsFilesystemRecoveryEpochs.sourceHostId, manualResume!.sourceHostId), eq(juicefsFilesystemRecoveryEpochs.leaseId, manualResume!.leaseId))
      : inArray(juicefsFilesystemRecoveryEpochs.state, ['quiescing', 'repairing']);
    const advanced = await tx.update(juicefsFilesystemRecoveryEpochs).set({ state: 'reattaching', manualRequiredAt: null, manualResolution: null, updatedAt: new Date() })
      .where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
        stateFence))
      .returning({ namespace: juicefsFilesystemRecoveryEpochs.namespace });
    return advanced.length;
  });
}

/** Clear the global admission fence only after every recovered volume has
 * reattached at its new epoch and every hidden Git project is ACKed. */
export async function finalizeJuicefsFilesystemRecoveryEpoch(): Promise<boolean> {
  let wakeHostId: string | null = null;
  const finalized = await db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(and(
      eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), or(eq(juicefsFilesystemRecoveryEpochs.state, 'reattaching'),
        and(eq(juicefsFilesystemRecoveryEpochs.state, 'manual_required'), eq(juicefsFilesystemRecoveryEpochs.manualResolution, JUICEFS_INCIDENT_ACK_RECEIPT_FENCE))),
    )).limit(1).for('update');
    if (!epoch || !epoch.rootsFencedAt) return false;
    if (!(await juicefsRecoveryRoundAllowsWork(tx, epoch))) return false;
    // A root-client restart tears down RO transports too. Unlike quota roots,
    // CP cannot safely synthesize a host-side transport record for an
    // incomplete inventory: the host's exact old export/epoch proof is what
    // authorizes its v0 acknowledgement. Never treat an empty subset as an
    // exhaustive set and accidentally clear the sole global fence.
    // Live closure heartbeats are pre-ACK evidence only.  After the exact ACK
    // is durable, released agents correctly clear their active witness; release
    // completion is instead checked against the immutable closure journal.
    if (epoch.rootTransportRecoveryManifestComplete !== true && !epoch.incidentAcknowledgedAt && !(await verifiedJuicefsTransportClosure(tx, epoch))) {
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return false;
    }
    const volumeOrgs = await tx.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId));
    const projectOrgs = await tx.select({ orgId: juicefsGitProjects.orgId }).from(juicefsGitProjects).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId));
    await lockJuicefsRecoveryOrgs(tx, [...volumeOrgs.map((row) => row.orgId), ...projectOrgs.map((row) => row.orgId)]);
    const activeVolumes = await tx.select().from(volumes).where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId)).for('update');
    if (await foreignFilesystemRecoveryRoots(tx, epoch.incidentId)) return false;
    const projects = await tx.select().from(juicefsGitProjects).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId)).for('update');
    for (const volume of activeVolumes) {
      await retireDeletedQuotaRecoveryAttachmentIntents(tx, { volumeId: volume.id, quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId! });
      const attachments = await tx.select().from(volumeAttachments).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
        eq(volumeAttachments.quotaRepairLeaseId, volume.juicefsQuotaRecoveryLeaseId!),
      )).for('update');
      if (attachments.some((attachment) => attachment.state === 'failed' || attachment.state === 'detaching' || attachment.state === 'detached')) {
        await fenceManual(tx, volume, volume.juicefsQuotaRecoveryOperationId!, 'filesystem recovery reattach lacks an exact writer proof');
        await markFilesystemEpochManual(tx, epoch.incidentId);
        return false;
      }
      if (attachments.some((attachment) => attachment.state !== 'attached' || attachment.detachedAt)) return false;
    }
    const transportAcks = await tx.select({ attachmentId: juicefsVolumeOperations.attachmentId, expected: juicefsVolumeOperations.expected, state: juicefsVolumeOperations.state })
      .from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.kind, 'root_recovery_ack'),
        sql`${juicefsVolumeOperations.expected}->>'incidentId' = ${epoch.incidentId}`,
      )).for('update');
    if (transportAcks.length !== epoch.rootTransportRecoveryCount
      || new Set(transportAcks.map((ack) => ack.attachmentId).filter((id): id is string => !!id)).size !== epoch.rootTransportRecoveryCount) {
      return false;
    }
    if (transportAcks.some((ack) => ack.state !== 'succeeded' || !ack.attachmentId)) return false;
    for (const ack of transportAcks) {
      const expected = (ack.expected ?? {}) as Record<string, unknown>;
      const [attachment] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, ack.attachmentId!)).limit(1).for('update');
      if (!attachment || attachment.driver !== 'juicefs' || attachment.mode !== 'ro' || attachment.state !== 'attached' || attachment.detachedAt
        || attachment.attachEpoch !== Number(expected.newAttachEpoch)
        || expected.sourceHostId !== epoch.sourceHostId) return false;
    }
    if (projects.some((project) => project.quotaRepairState !== 'acknowledged')) return false;
    // A local repair/attachment ACK is insufficient for a missing manifest:
    // the reporting v0 host keeps the root client fenced until this single
    // CP-issued incident acknowledgement proves the complete global set was
    // durably handled. Its command has a stable host operation identity and is
    // never blindly retried after a lost response.
    if (!epoch.incidentAckCommandId) return false;
    const [ack] = await tx.select()
      .from(hostCommands).where(eq(hostCommands.id, epoch.incidentAckCommandId)).limit(1).for('update');
    if (!ack) { await markFilesystemEpochManual(tx, epoch.incidentId); return false; }
    if (!juicefsFilesystemAckCommandMatches(epoch, ack)) {
      // Changed command ownership or manifest is not mere receipt loss.
      // Never admit this through the bounded ACK-only recovery path.
      if (epoch.state === 'reattaching') await markFilesystemEpochManual(tx, epoch.incidentId);
      return false;
    }
    if (!verifiedJuicefsFilesystemAckResult(epoch, ack)) {
      if (epoch.state === 'reattaching') {
        const status = await queueJuicefsFilesystemAckStatus(tx, epoch, ack);
        if (status === 'queued') wakeHostId = epoch.sourceHostId;
        if (status === 'manual') await tx.update(juicefsFilesystemRecoveryEpochs).set({
          state: 'manual_required', manualRequiredAt: new Date(), manualResolution: JUICEFS_INCIDENT_ACK_RECEIPT_FENCE, updatedAt: new Date(),
        }).where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, epoch.namespace),
          eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId), eq(juicefsFilesystemRecoveryEpochs.state, 'reattaching'),
          eq(juicefsFilesystemRecoveryEpochs.incidentAckCommandId, ack.id)));
      }
      // Explicit manual lookups never restart themselves indefinitely.
      return false;
    }
    // This is the sole global host-unfence point. Every exact v0 recovery
    // attach is already proven above; persist the matching host ACK in the
    // same transaction that releases the CP resource fences. A lost response
    // remains replay/status-verifiable and cannot produce a half-release.
    if (!epoch.incidentAcknowledgedAt) {
      const acknowledged = await tx.update(juicefsFilesystemRecoveryEpochs).set({ incidentAcknowledgedAt: new Date(), updatedAt: new Date() })
        .where(and(
          eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()),
          eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
          eq(juicefsFilesystemRecoveryEpochs.state, epoch.state),
          eq(juicefsFilesystemRecoveryEpochs.incidentAckCommandId, epoch.incidentAckCommandId),
          isNull(juicefsFilesystemRecoveryEpochs.incidentAcknowledgedAt),
        )).returning({ namespace: juicefsFilesystemRecoveryEpochs.namespace });
      if (acknowledged.length !== 1) throw new Error('filesystem recovery global acknowledgement fence changed');
    }
    // Supplementary all-host closure is a two-phase protocol: ACK is durable
    // first, then every fenced host receives and proves its exact release.
    // Keep the CP admission fence until the entire release set is verified.
    if (!(await releaseJuicefsTransportClosure(tx, epoch))) return false;
    const volumesCleared = await tx.update(volumes).set({
      writeLocked: false, juicefsQuotaRecoveryIncidentId: null, juicefsQuotaRecoveryHostId: null,
      juicefsQuotaRecoveryLeaseId: null, juicefsQuotaRecoveryOperationId: null,
      juicefsQuotaRecoveryState: null, juicefsQuotaRecoveryStartedAt: null,
    }).where(and(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId), eq(volumes.juicefsQuotaRecoveryState, 'reattaching'), eq(volumes.writeLocked, true)))
      .returning({ id: volumes.id });
    if (volumesCleared.length !== activeVolumes.length) throw new Error('filesystem recovery volume completion fence changed');
    const attachmentLeasesCleared = await tx.update(volumeAttachments).set({ quotaRepairLeaseId: null, updatedAt: new Date() })
      .where(and(inArray(volumeAttachments.volumeId, activeVolumes.map((volume) => volume.id)), isNull(volumeAttachments.detachedAt)))
      .returning({ id: volumeAttachments.id });
    void attachmentLeasesCleared;
    for (const volume of activeVolumes) {
      const finished = await tx.update(juicefsVolumeOperations).set({ state: 'succeeded', error: null, completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId!), eq(juicefsVolumeOperations.kind, 'quota_repair'), eq(juicefsVolumeOperations.state, 'pending')))
        .returning({ id: juicefsVolumeOperations.id });
      if (finished.length !== 1) throw new Error('filesystem recovery parent completion fence changed');
    }
    const projectsCleared = await tx.update(juicefsGitProjects).set({
      quotaRepairIncidentId: null, quotaRepairHostId: null, quotaRepairLeaseId: null, quotaRepairOperationId: null,
      quotaRepairState: null, quotaRepairStartedAt: null, updatedAt: new Date(),
    }).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId)).returning({ id: juicefsGitProjects.id });
    if (projectsCleared.length !== projects.length) throw new Error('filesystem recovery project acknowledgement fence changed');
    // Clearing a project row alone would leave its durable recovery parent
    // pending forever.  Finish every exact ACKed parent in this same global
    // transaction, after its project fence has been proven and before the
    // epoch can release any writer.
    for (const project of projects) {
      const finished = await tx.update(juicefsVolumeOperations).set({ state: 'succeeded', error: null, completedAt: new Date(), updatedAt: new Date() })
        .where(and(
          eq(juicefsVolumeOperations.id, project.quotaRepairOperationId!),
          eq(juicefsVolumeOperations.kind, 'git_project_quota_repair'),
          eq(juicefsVolumeOperations.state, 'pending'),
          eq(juicefsVolumeOperations.gitProjectId, project.id),
          eq(juicefsVolumeOperations.orgId, project.orgId),
        )).returning({ id: juicefsVolumeOperations.id });
      if (finished.length !== 1) throw new Error('filesystem recovery Git project parent completion fence changed');
    }
    const completed = await tx.update(juicefsFilesystemRecoveryEpochs).set({ state: 'completed', completedAt: new Date(), updatedAt: new Date(), manualRequiredAt: null, manualResolution: null })
      .where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId), eq(juicefsFilesystemRecoveryEpochs.state, epoch.state)))
      .returning({ namespace: juicefsFilesystemRecoveryEpochs.namespace });
    return completed.length === 1;
  });
  if (wakeHostId) wakeHost(wakeHostId);
  return finalized;
}

/** Queue the final source-host acknowledgement only after all volume desired
 * exports reattached at their new epochs. It intentionally bypasses normal
 * JuiceFS capability scheduling because the reporting host must still be v0. */
export async function dispatchPendingJuicefsFilesystemRecoveryIncidentAcks(): Promise<number> {
  const [candidate] = await db.select().from(juicefsFilesystemRecoveryEpochs).where(and(
    eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.state, 'reattaching'),
    isNull(juicefsFilesystemRecoveryEpochs.incidentAckCommandId),
  )).limit(1);
  if (!candidate) return 0;
  const hostId = await db.transaction(async (tx) => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    if (!epoch || !epoch.rootsFencedAt || epoch.state !== 'reattaching' || epoch.incidentAckCommandId || !epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration
      || epoch.attachmentManifestComplete === null || epoch.gitManifestComplete === null
      || epoch.quotaRecoveryCount === null || epoch.rootTransportRecoveryCount === null || epoch.gitQuotaRecoveryCount === null
      || !epoch.quotaRecoveryDigest || !epoch.rootTransportRecoveryDigest || !epoch.gitQuotaRecoveryDigest
      || epoch.quotaRecoveryManifestComplete === null || epoch.rootTransportRecoveryManifestComplete === null
      || epoch.gitQuotaRecoveryManifestComplete === null) return null;
    if (!(await juicefsRecoveryRoundAllowsWork(tx, epoch))) return null;
    if (epoch.rootTransportRecoveryManifestComplete !== true && !(await verifiedJuicefsTransportClosure(tx, epoch))) {
      await markFilesystemEpochManual(tx, epoch.incidentId);
      return null;
    }
    const volumeOrgs = await tx.select({ orgId: volumes.orgId }).from(volumes).where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId));
    const projectOrgs = await tx.select({ orgId: juicefsGitProjects.orgId }).from(juicefsGitProjects).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId));
    await lockJuicefsRecoveryOrgs(tx, [...volumeOrgs.map((row) => row.orgId), ...projectOrgs.map((row) => row.orgId)]);
    const recoveryVolumes = await tx.select().from(volumes).where(eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId)).for('update');
    if (await foreignFilesystemRecoveryRoots(tx, epoch.incidentId)) return null;
    const projects = await tx.select().from(juicefsGitProjects).where(eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId)).for('update');
    if (recoveryVolumes.some((volume) => volume.juicefsQuotaRecoveryState !== 'reattaching')
      || projects.some((project) => project.quotaRepairState !== 'acknowledged')) return null;
    for (const volume of recoveryVolumes) {
      await retireDeletedQuotaRecoveryAttachmentIntents(tx, { volumeId: volume.id, quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId! });
      const attachments = await tx.select().from(volumeAttachments).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
        eq(volumeAttachments.quotaRepairLeaseId, volume.juicefsQuotaRecoveryLeaseId!),
      )).for('update');
      if (attachments.some((attachment) => attachment.state !== 'attached' || attachment.detachedAt)) return null;
    }
    // RO exports torn down with the root client are separately acknowledged
    // before their v0 recovery attach. They must be back at the exact new
    // epoch too; otherwise the global host ACK could clear a live transport
    // fence that CP has not converged.
    const transportAcks = await tx.select({ attachmentId: juicefsVolumeOperations.attachmentId, expected: juicefsVolumeOperations.expected, state: juicefsVolumeOperations.state })
      .from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.kind, 'root_recovery_ack'),
        sql`${juicefsVolumeOperations.expected}->>'incidentId' = ${epoch.incidentId}`,
      )).for('update');
    if (transportAcks.length !== epoch.rootTransportRecoveryCount
      || new Set(transportAcks.map((ack) => ack.attachmentId).filter((id): id is string => !!id)).size !== epoch.rootTransportRecoveryCount) return null;
    if (transportAcks.some((ack) => ack.state !== 'succeeded' || !ack.attachmentId)) return null;
    for (const ack of transportAcks) {
      const expected = (ack.expected ?? {}) as Record<string, unknown>;
      const [attachment] = await tx.select().from(volumeAttachments).where(eq(volumeAttachments.id, ack.attachmentId!)).limit(1).for('update');
      if (!attachment || attachment.driver !== 'juicefs' || attachment.mode !== 'ro' || attachment.state !== 'attached' || attachment.detachedAt
        || attachment.attachEpoch !== Number(expected.newAttachEpoch)
        || expected.sourceHostId !== epoch.sourceHostId) return null;
    }
    const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(
      eq(hosts.id, epoch.sourceHostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
    )).limit(1).for('update');
    if (!host) return null;
    const operationId = `${epoch.leaseId}-incident-ack`;
    const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_root_recovery_incident_ack', payload: {
      operationId, incidentId: epoch.incidentId, previousRootGeneration: epoch.previousRootGeneration,
      rootGeneration: epoch.rootGeneration, agentGeneration: epoch.agentGeneration,
      quotaRecoveryManifestComplete: epoch.quotaRecoveryManifestComplete,
      rootTransportRecoveryManifestComplete: epoch.rootTransportRecoveryManifestComplete,
      gitQuotaRecoveryManifestComplete: epoch.gitQuotaRecoveryManifestComplete,
      quotaRecoveryCount: epoch.quotaRecoveryCount, rootTransportRecoveryCount: epoch.rootTransportRecoveryCount,
      gitQuotaRecoveryCount: epoch.gitQuotaRecoveryCount, quotaRecoveryDigest: epoch.quotaRecoveryDigest,
      rootTransportRecoveryDigest: epoch.rootTransportRecoveryDigest, gitQuotaRecoveryDigest: epoch.gitQuotaRecoveryDigest,
      ...(epoch.transportClosureId && epoch.transportClosureFleetDigest && epoch.transportClosureProofDigest
        ? { closureId: epoch.transportClosureId, fleetDigest: epoch.transportClosureFleetDigest, closureProofDigest: epoch.transportClosureProofDigest } : {}),
    } }, tx);
    const claimed = await tx.update(juicefsFilesystemRecoveryEpochs).set({ incidentAckCommandId: commandId, updatedAt: new Date() })
      .where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, epoch.incidentId),
        eq(juicefsFilesystemRecoveryEpochs.state, 'reattaching'), isNull(juicefsFilesystemRecoveryEpochs.incidentAckCommandId)))
      .returning({ namespace: juicefsFilesystemRecoveryEpochs.namespace });
    return claimed.length ? host.id : null;
  });
  if (!hostId) return 0;
  wakeHost(hostId);
  return 1;
}

async function fenceManual(tx: any, volume: typeof volumes.$inferSelect, operationId: string, error: string): Promise<void> {
  await tx.update(volumes).set({ writeLocked: true, juicefsQuotaRecoveryState: 'manual_required' }).where(and(
    eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryOperationId, operationId),
  ));
  await tx.update(juicefsVolumeOperations).set({
    state: 'uncertain', error, manualRequiredAt: new Date(), manualResolution: 'namespace_mutation', updatedAt: new Date(),
  }).where(and(eq(juicefsVolumeOperations.id, operationId), inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain'])));
}

const ROOT_RECOVERY_WRITER_KINDS = [
  'bootstrap', 'create', 'resize', 'attach', 'checkpoint', 'snapshot_delete', 'restore', 'delete', 'usage',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_delete',
  'git_project_usage',
] as const;

/** No strict repair starts while any pre-incident JuiceFS/Git mutation may
 * still write through the old root client. A `pending`/`dispatched` command is
 * allowed to converge first; an `uncertain` writer is an operator fence. */
export async function filesystemWriterBarrier(tx: any, incidentId: string): Promise<'clear' | 'wait' | 'manual'> {
  // Detached writers alone do not prove that all canonical roots are owned
  // by this repair epoch. A prior lease must finish its durable all-host
  // retirement/handoff before any new filesystem-wide quota mutation starts.
  if (await foreignFilesystemRecoveryRoots(tx, incidentId)) return 'wait';
  const [attachments] = await tx.select({ count: sql<number>`count(*)::int` }).from(volumeAttachments)
    .innerJoin(volumes, eq(volumes.id, volumeAttachments.volumeId)).where(and(
      eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
      sql`(${volumeAttachments.mode} = 'rw' AND (${volumeAttachments.state} IN ('attached', 'detaching') OR (${volumeAttachments.state} = 'pending' AND ${volumeAttachments.operationCommandId} IS NOT NULL)))`,
    ));
  if ((attachments?.count ?? 0) > 0) return 'wait';
  const operations = await tx.select({ state: juicefsVolumeOperations.state }).from(juicefsVolumeOperations).where(and(
    inArray(juicefsVolumeOperations.kind, [...ROOT_RECOVERY_WRITER_KINDS]),
    inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
  )).for('update');
  if (operations.some((operation: { state: string }) => operation.state === 'uncertain')) return 'manual';
  return operations.length ? 'wait' : 'clear';
}

async function foreignFilesystemRecoveryRoots(tx: any, incidentId: string): Promise<boolean> {
  const [foreign] = await tx.select({ id: volumes.id }).from(volumes).where(and(eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
    sql`${volumes.juicefsQuotaRecoveryIncidentId} IS NOT NULL`, sql`(${volumes.juicefsQuotaRecoveryIncidentId} <> ${incidentId}
      OR ${volumes.juicefsQuotaRecoveryLeaseId} IS DISTINCT FROM (SELECT lease_id FROM juicefs_filesystem_recovery_epochs WHERE namespace = ${juicefsNamespace()}))`,
  )).limit(1);
  if (foreign) return true;
  const [project] = await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects).where(and(isNull(juicefsGitProjects.deletedAt),
    sql`${juicefsGitProjects.quotaRepairIncidentId} IS NOT NULL`, sql`(${juicefsGitProjects.quotaRepairIncidentId} <> ${incidentId}
      OR ${juicefsGitProjects.quotaRepairLeaseId} IS DISTINCT FROM (SELECT lease_id FROM juicefs_filesystem_recovery_epochs WHERE namespace = ${juicefsNamespace()}))`,
  )).limit(1);
  return !!project;
}

async function fenceFilesystemRecoveryManual(tx: any, incidentId: string, error: string): Promise<void> {
  await tx.update(juicefsFilesystemRecoveryEpochs).set({
    state: 'manual_required', manualRequiredAt: new Date(), manualResolution: 'namespace_mutation', updatedAt: new Date(),
  }).where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, incidentId), inArray(juicefsFilesystemRecoveryEpochs.state, ['quiescing', 'repairing', 'reattaching'])));
  // Exact per-resource fences stay in place. Only the bounded taxonomy is
  // retained, never the host transport/error string.
  await tx.update(volumes).set({ writeLocked: true, juicefsQuotaRecoveryState: 'manual_required' }).where(and(
    eq(volumes.juicefsQuotaRecoveryIncidentId, incidentId), inArray(volumes.juicefsQuotaRecoveryState, ['quiescing', 'repairing', 'acknowledged', 'reattaching']),
  ));
  await tx.update(juicefsGitProjects).set({ quotaRepairState: 'manual_required', updatedAt: new Date() }).where(and(
    eq(juicefsGitProjects.quotaRepairIncidentId, incidentId), inArray(juicefsGitProjects.quotaRepairState, ['repairing', 'acknowledged', 'reattaching']),
  ));
  void error;
}

/** Queue exactly one recovery child at a time. This function performs only
 * durable queue writes under locks; host I/O happens after commit. */
export async function dispatchPendingJuicefsQuotaRecovery(limit = 20): Promise<number> {
  const candidates = await db.select().from(volumes).where(and(
    eq(volumes.driver, 'juicefs'), inArray(volumes.juicefsQuotaRecoveryState, ['quiescing', 'repairing', 'reattaching']),
    isNull(volumes.deletedAt),
  )).orderBy(volumes.juicefsQuotaRecoveryStartedAt).limit(Math.min(Math.max(limit, 0), 50));
  let dispatched = 0;
  for (const candidate of candidates) {
    const hostId = await db.transaction(async (tx) => {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      if (!epoch || !epoch.rootsFencedAt || epoch.state === 'manual_required' || epoch.state === 'completed') return null;
      if (!(await juicefsRecoveryRoundAllowsWork(tx, epoch))) return null;
      await lockAllFilesystemRecoveryOrgs(tx);
      // Do not keep issuing independent filesystem-wide repairs once a
      // sibling has become uncertain.  The later reattach coordinator would
      // fence every peer, invalidating a receipt that is already in flight.
      // Escalate before choosing another candidate; explicit recovery below
      // remains receipt-derived and one parent at a time.
      const [manualSibling] = await tx.select({ id: volumes.id }).from(volumes).where(and(
        eq(volumes.juicefsQuotaRecoveryIncidentId, epoch.incidentId), eq(volumes.driver, 'juicefs'),
        or(eq(volumes.juicefsQuotaRecoveryState, 'manual_required'), sql`EXISTS (SELECT 1 FROM ${juicefsVolumeOperations} sibling
          WHERE sibling.id = ${volumes.juicefsQuotaRecoveryOperationId} AND sibling.state = 'uncertain')`),
      )).limit(1).for('update');
      if (manualSibling) {
        await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'manual recovery child blocks additional strict quota repairs');
        return null;
      }
      const [manualProjectSibling] = await tx.select({ id: juicefsGitProjects.id }).from(juicefsGitProjects).where(and(
        eq(juicefsGitProjects.quotaRepairIncidentId, epoch.incidentId),
        or(eq(juicefsGitProjects.quotaRepairState, 'manual_required'), sql`EXISTS (SELECT 1 FROM ${juicefsVolumeOperations} sibling
          WHERE sibling.id = ${juicefsGitProjects.quotaRepairOperationId} AND sibling.state = 'uncertain')`),
      )).limit(1).for('update');
      if (manualProjectSibling) {
        await fenceFilesystemRecoveryManual(tx, epoch.incidentId, 'manual Git recovery child blocks additional strict quota repairs');
        return null;
      }
      const [volume] = await tx.select().from(volumes).where(eq(volumes.id, candidate.id)).limit(1).for('update');
      if (!volume || volume.driver !== 'juicefs' || volume.deletedAt || !volume.writeLocked
        || !volume.juicefsQuotaRecoveryIncidentId || !volume.juicefsQuotaRecoveryLeaseId
        || !volume.juicefsQuotaRecoveryOperationId || !volume.juicefsQuotaRecoveryState
        || !volume.inodeQuota) return null;
      const fingerprint = volume.storageConfigFingerprint;
      if (!fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint)) {
        await fenceManual(tx, volume, volume.juicefsQuotaRecoveryOperationId, 'quota recovery volume lacks its immutable namespace fingerprint');
        return null;
      }
      if (epoch.incidentId !== volume.juicefsQuotaRecoveryIncidentId || epoch.sourceHostId !== volume.juicefsQuotaRecoveryHostId
        || epoch.leaseId !== volume.juicefsQuotaRecoveryLeaseId) return null;
      const [parent] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, volume.juicefsQuotaRecoveryOperationId)).limit(1).for('update');
      if (!parent || parent.kind !== 'quota_repair' || parent.orgId !== volume.orgId || parent.volumeId !== volume.id) return null;
      if (volume.juicefsQuotaRecoveryState === 'reattaching') return null; // attachment dispatcher owns the final replay
      if (parent.state === 'uncertain' || volume.juicefsQuotaRecoveryState === 'manual_required') return null;

      const active = await tx.select().from(volumeAttachments).where(and(
        eq(volumeAttachments.volumeId, volume.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
        eq(volumeAttachments.quotaRepairLeaseId, volume.juicefsQuotaRecoveryLeaseId),
      )).orderBy(volumeAttachments.id).for('update');
      const childOps = await tx.select({
        state: juicefsVolumeOperations.state,
        manualRequiredAt: juicefsVolumeOperations.manualRequiredAt,
        attachmentId: juicefsVolumeOperations.attachmentId,
        expected: juicefsVolumeOperations.expected,
      })
        .from(juicefsVolumeOperations).where(and(
          eq(juicefsVolumeOperations.kind, 'quiesce'), eq(juicefsVolumeOperations.volumeId, volume.id),
          sql`${juicefsVolumeOperations.expected}->>'quotaRepairLeaseId' = ${volume.juicefsQuotaRecoveryLeaseId}`,
        )).for('update');
      if (childOps.some((child) => child.state === 'uncertain' || child.manualRequiredAt || child.state === 'failed' || child.state === 'cancelled')) {
        await fenceManual(tx, volume, parent.id, 'quota recovery quiesce lacks a positive detach proof');
        return null;
      }
      const attached = active.find((attachment) => attachment.state === 'attached' && !attachment.detachedAt);
      if (attached) {
        if (!attached.hostId) { await fenceManual(tx, volume, parent.id, 'quota recovery attachment has no source host'); return null; }
        const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(
          eq(hosts.id, attached.hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
        )).limit(1).for('update');
        if (!host) return null;
        const request = {
          attachmentId: attached.id, volumeId: volume.id, sandboxId: attached.sandboxId,
          volumeGeneration: volume.generation, attachEpoch: attached.attachEpoch,
          quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId,
        };
        const child = await getOrCreateJuicefsOperation(tx, {
          orgId: volume.orgId, kind: 'quiesce',
          idempotencyKey: `quota-repair-quiesce:${parent.id}:${attached.id}:${attached.attachEpoch}`,
          request,
          expected: { ...request, mountPath: attached.mountPath, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota, namespaceFingerprint: fingerprint },
          volumeId: volume.id, attachmentId: attached.id, hostId: host.id,
        });
        if (!child.created || child.row.state !== 'pending') return null;
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: attached.sandboxId, op: 'volume.juicefs_quiesce', payload: {
          ...request, organizationId: volume.orgId, mountPath: attached.mountPath,
          quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
          namespaceFingerprint: fingerprint, operationId: child.row.id,
        } }, tx);
        const updated = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
          .where(and(eq(juicefsVolumeOperations.id, child.row.id), eq(juicefsVolumeOperations.state, 'pending'))).returning({ id: juicefsVolumeOperations.id });
        if (!updated.length) return null;
        const claimed = await tx.update(volumeAttachments).set({ state: 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() })
          .where(and(eq(volumeAttachments.id, attached.id), eq(volumeAttachments.state, 'attached'), eq(volumeAttachments.attachEpoch, attached.attachEpoch),
            eq(volumeAttachments.quotaRepairLeaseId, volume.juicefsQuotaRecoveryLeaseId), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!claimed.length) { await fenceManual(tx, volume, parent.id, 'quota recovery quiesce claim lost its attachment fence'); return null; }
        return host.id;
      }
      // Nothing may still be exporting or have an unclassified desired command.
      if (active.some((attachment) => attachment.state === 'detaching' || (attachment.state === 'pending' && attachment.operationCommandId) || attachment.state === 'failed')) return null;
      // A quiesce receipt transitions an attachment to `detached` before the
      // repair parent observes it. That is positive barrier evidence only if
      // the exact lease-bound child succeeded at this attachment epoch; never
      // mistake an arbitrary prior/user detach for recovery quiescence.
      const exactDetached = new Map(childOps
        .filter((child) => child.state === 'succeeded' && child.attachmentId
          && (child.expected as Record<string, unknown> | null)?.quotaRepairLeaseId === volume.juicefsQuotaRecoveryLeaseId)
        .flatMap((child) => {
          const attachEpoch = Number((child.expected as Record<string, unknown> | null)?.attachEpoch);
          return Number.isSafeInteger(attachEpoch) && attachEpoch > 0
            ? [[child.attachmentId!, attachEpoch] as const] : [];
        }));
      for (const attachment of active) {
        if (attachment.state !== 'detached' || !attachment.detachedAt || exactDetached.has(attachment.id)) continue;
        const proof = await inheritedQuotaQuiesceProof(tx, volume, attachment);
        if (proof && proof.commandId === attachment.operationCommandId) exactDetached.set(attachment.id, attachment.attachEpoch);
      }
      const unsafe = active.some((attachment) => attachment.state !== 'pending'
        && !(attachment.state === 'detached' && !!attachment.detachedAt && exactDetached.get(attachment.id) === attachment.attachEpoch));
      if (unsafe) { await fenceManual(tx, volume, parent.id, 'quota recovery has an unclassified RW attachment state'); return null; }
      // `quota check --repair --strict` changes filesystem-wide metadata, not
      // merely this volume's directory. Every conservative recovery parent
      // must wait for the single global writer barrier; otherwise volume A
      // could repair while volume B still flushes quota deltas through the old
      // root client. Git repair and reattach use this same barrier.
      const barrier = await filesystemWriterBarrier(tx, volume.juicefsQuotaRecoveryIncidentId);
      if (barrier === 'manual') {
        await fenceManual(tx, volume, parent.id, 'uncertain filesystem writer blocks strict quota repair');
        await fenceFilesystemRecoveryManual(tx, volume.juicefsQuotaRecoveryIncidentId, 'uncertain writer operation before strict quota repair');
        return null;
      }
      if (barrier !== 'clear') return null;
      if (parent.state !== 'pending') return null;
      const [source] = await tx.select({ id: hosts.id }).from(hosts).where(and(
        eq(hosts.id, volume.juicefsQuotaRecoveryHostId!), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      )).limit(1).for('update');
      if (!source) return null;
      const expected = (parent.expected ?? {}) as Record<string, unknown>;
      const initialization = (parent.result ?? {}) as Record<string, unknown>;
      // An incomplete/capped root-loss inventory does not prove that this
      // canonical quota root has a local recovery record on the v0 source
      // host.  Initialize that durable host state first; strict repair is not
      // even queued until its own exact receipt proves the CP lease/incident.
      // The stage operation id is deterministic, so a post-effect response
      // loss replays/status-queries one host intent rather than creating a
      // second recovery state.
      if (expected.conservative === true && initialization.conservativeInit !== true) {
        if (!epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration) {
          await fenceManual(tx, volume, parent.id, 'conservative quota recovery lacks the exact root incident identity');
          return null;
        }
        const operationId = juicefsHostStageOperationId(parent.id, 'conservative-init');
        const commandId = await enqueueHostCommand({ hostId: source.id, sandboxId: null, op: 'volume.juicefs_root_recovery_conservative_init', payload: {
          operationId, incidentId: volume.juicefsQuotaRecoveryIncidentId,
          previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration, agentGeneration: epoch.agentGeneration,
          organizationId: volume.orgId, namespaceFingerprint: fingerprint, quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId,
          volumeId: volume.id, volumeGeneration: volume.generation, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
        } }, tx);
        const claimed = await tx.update(juicefsVolumeOperations).set({
          hostId: source.id, commandId, state: 'dispatched', attempt: parent.attempt + 1, updatedAt: new Date(),
        }).where(and(eq(juicefsVolumeOperations.id, parent.id), eq(juicefsVolumeOperations.state, 'pending')))
          .returning({ id: juicefsVolumeOperations.id });
        return claimed.length ? source.id : null;
      }
      const repairOperationId = juicefsHostStageOperationId(parent.id, 'repair');
      // 0087 makes expected immutable. Stage IDs are deterministic from the
      // parent, so they are derived here and sent/validated without mutating it.
      const commandId = await enqueueHostCommand({ hostId: source.id, sandboxId: null, op: 'volume.juicefs_quota_repair', payload: {
        operationId: repairOperationId, volumeId: volume.id, organizationId: volume.orgId,
        volumeGeneration: volume.generation, quotaBytes: volume.sizeGb * JUICEFS_GIB, inodeQuota: volume.inodeQuota,
        namespaceFingerprint: fingerprint, quotaRepairLeaseId: volume.juicefsQuotaRecoveryLeaseId,
        quotaRepairIncidentId: volume.juicefsQuotaRecoveryIncidentId,
      } }, tx);
      const updated = await tx.update(juicefsVolumeOperations).set({ hostId: source.id, commandId, state: 'dispatched', attempt: parent.attempt + 1, updatedAt: new Date() })
        .where(and(eq(juicefsVolumeOperations.id, parent.id), eq(juicefsVolumeOperations.state, 'pending'))).returning({ id: juicefsVolumeOperations.id });
      if (!updated.length) return null;
      await tx.update(volumes).set({ juicefsQuotaRecoveryState: 'repairing' }).where(and(
        eq(volumes.id, volume.id), eq(volumes.juicefsQuotaRecoveryOperationId, parent.id), eq(volumes.juicefsQuotaRecoveryState, 'quiescing'),
      ));
      return source.id;
    });
    if (hostId) { dispatched++; wakeHost(hostId); }
  }
  return dispatched;
}

/** Return checkpoint-style detached exports to the desired state only after
 * strict repair + host acknowledgement. The caller has volume then attachment
 * locks; attach epochs prevent a delayed old receipt from regaining RW. */
export async function releaseQuotaRecoveryAttachmentLeases(tx: any, input: { volumeId: string; quotaRepairLeaseId: string }): Promise<void> {
  await retireDeletedQuotaRecoveryAttachmentIntents(tx, input);
  await tx.execute(sql`
    UPDATE ${volumeAttachments}
       SET state = CASE WHEN state = 'detached' AND detached_at IS NOT NULL THEN 'pending' ELSE state END,
           detached_at = CASE WHEN state = 'detached' AND detached_at IS NOT NULL THEN NULL ELSE detached_at END,
           attached_at = CASE WHEN state = 'detached' AND detached_at IS NOT NULL THEN NULL ELSE attached_at END,
           operation_command_id = CASE WHEN state = 'detached' AND detached_at IS NOT NULL THEN NULL ELSE operation_command_id END,
           error = CASE WHEN state = 'detached' AND detached_at IS NOT NULL THEN NULL ELSE error END,
           attach_epoch = CASE WHEN state = 'detached' AND detached_at IS NOT NULL THEN attach_epoch + 1 ELSE attach_epoch END,
           updated_at = NOW()
     WHERE volume_id = ${input.volumeId}
       AND driver = 'juicefs'
       AND quota_repair_lease_id = ${input.quotaRepairLeaseId}
       AND EXISTS (SELECT 1 FROM ${sandboxes} AS recovery_guest
         WHERE recovery_guest.id = ${volumeAttachments.sandboxId} AND recovery_guest.deleted_at IS NULL)
  `);
}

// Recovery-owned attachments are deliberately not released per volume. A
// root-client incident is filesystem-wide: only
// finalizeJuicefsFilesystemRecoveryEpoch may clear its volume fences, and only
// after the one incident acknowledgement and every volume/project child has
// converged. A single-volume reattach would turn a successfully repaired volume
// back into a writable export while a sibling is still behind the global
// barrier. There is deliberately no function for it — an exported no-op would
// let a caller reintroduced by a rebase compile and silently return 0, where
// the missing symbol is a type error.
