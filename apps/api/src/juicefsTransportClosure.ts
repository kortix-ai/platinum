import { juicefsNamespace } from './juicefsEnvironment';
// Supplementary closure for a pre-closure all-empty transport report.  It is
// intentionally narrow: it is not a general transport inventory reconciler.
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { hostCommands, hosts, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsHostEnrollments, juicefsTransportClosures, juicefsVolumeOperations, volumes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { canonicalJson } from './idempotency';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,200}$/;
const OP = 'volume.juicefs_transport_closure';
const STATUS = 'volume.juicefs_status';
const object = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const fleetHash = (ids: string[]) => createHash('sha256').update(ids.join('\n')).digest('hex');
const proofHash = (proofs: Record<string, Record<string, unknown>>) => createHash('sha256').update(JSON.stringify(Object.entries(proofs).sort(([a], [b]) => a.localeCompare(b)))).digest('hex');

function exactClosureEpoch(c: typeof juicefsTransportClosures.$inferSelect, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect | undefined): boolean {
  return !!epoch && c.incidentId === epoch.incidentId && c.sourceHostId === epoch.sourceHostId && c.leaseId === epoch.leaseId
    && c.previousRootGeneration === epoch.previousRootGeneration && c.rootGeneration === epoch.rootGeneration
    && c.agentGeneration === epoch.agentGeneration;
}

async function exactClosureBootstrap(tx: any, c: typeof juicefsTransportClosures.$inferSelect): Promise<boolean> {
  const [bootstrap] = await tx.select({ fingerprint: juicefsFilesystemBootstraps.configFingerprint, uuid: juicefsFilesystemBootstraps.filesystemUuid })
    .from(juicefsFilesystemBootstraps).where(and(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()), eq(juicefsFilesystemBootstraps.state, 'ready'))).limit(1).for('update');
  return !!bootstrap && bootstrap.fingerprint === c.namespaceFingerprint && bootstrap.uuid === c.filesystemUuid;
}

export function juicefsTransportClosurePayload(c: typeof juicefsTransportClosures.$inferSelect, hostId: string, action: 'prove' | 'freeze' | 'supersede' | 'release') {
  // A pre-ACK supersede retires the aggregate and begins a wholly new proof
  // attempt.  Host commands are durable/idempotent by operation ID, so reuse
  // here would replay the old witness instead of measuring the new attempt.
  const attempt = c.attemptHistory.length + 1;
  return { operationId: `${c.id}_${attempt}_${hostId}_${action}`, closureId: c.id, fleetDigest: c.fleetDigest, ...(c.closureProofDigest ? { closureProofDigest: c.closureProofDigest } : {}), namespaceFingerprint: c.namespaceFingerprint, filesystemUuid: c.filesystemUuid,
    originalIncidentId: c.incidentId, sourceHostId: c.sourceHostId, recoveryLeaseId: c.leaseId,
    previousRootGeneration: c.previousRootGeneration, rootGeneration: c.rootGeneration, agentGeneration: c.agentGeneration,
    executingHostId: hostId, action };
}

export function validateJuicefsTransportClosureReceipt(c: typeof juicefsTransportClosures.$inferSelect, hostId: string, value: unknown, state: 'proved' | 'released') {
  const r = object(value);
  if (!r || (r.status ?? r.state) !== state || r.closureId !== c.id || r.fleetDigest !== c.fleetDigest || r.executingHostId !== hostId
    || r.namespaceFingerprint !== c.namespaceFingerprint || r.filesystemUuid !== c.filesystemUuid
    || r.originalIncidentId !== c.incidentId || r.sourceHostId !== c.sourceHostId || r.recoveryLeaseId !== c.leaseId
    || r.previousRootGeneration !== c.previousRootGeneration || r.rootGeneration !== c.rootGeneration || r.agentGeneration !== c.agentGeneration) return null;
  if (c.closureProofDigest && r.closureProofDigest !== c.closureProofDigest) return null;
  // A physical empty inventory proof must be tied to this live host execution,
  // never a CP reconstructed attachment list or a cached older result.
  if (typeof r.bootId !== 'string' || !ID.test(r.bootId) || typeof r.agentId !== 'string' || !ID.test(r.agentId)
    || typeof r.currentRootHostId !== 'string' || !ID.test(r.currentRootHostId)
    || typeof r.localMountGeneration !== 'string' || !/^(0|[1-9][0-9]*)$/.test(r.localMountGeneration)
    || typeof r.filesystemUuid !== 'string' || r.filesystemUuid !== c.filesystemUuid
    || typeof r.activeFence !== 'boolean') return null;
  const perHostProofDigest = r.perHostProofDigest ?? r.proofDigest;
  if (typeof perHostProofDigest !== 'string' || !HASH.test(perHostProofDigest)
    || (r.perHostProofDigest !== undefined && r.proofDigest !== undefined && r.perHostProofDigest !== r.proofDigest)) return null;
  if (state === 'proved' && (r.durableGlobalAdmissionFence !== true || r.fullPhysicalEmptyInventory !== true || r.activeFence !== true)) return null;
  if (state === 'released' && (r.durableGlobalAdmissionFence !== false || r.activeFence !== false)) return null;
  return r;
}

function commandMatches(c: typeof juicefsTransportClosures.$inferSelect, hostId: string, command: typeof hostCommands.$inferSelect, action: 'prove' | 'freeze' | 'supersede' | 'release'): boolean {
  return command.hostId === hostId && command.op === OP && canonicalJson(command.payload ?? {}) === canonicalJson(juicefsTransportClosurePayload(c, hostId, action));
}

export function juicefsTransportClosureStatusPayload(c: typeof juicefsTransportClosures.$inferSelect, hostId: string, action: 'prove' | 'freeze' | 'supersede' | 'release') {
  return { ...juicefsTransportClosurePayload(c, hostId, action), kind: 'juicefs_transport_closure', commandOp: OP, originalOperationId: juicefsTransportClosurePayload(c, hostId, action).operationId };
}

export function validateJuicefsTransportClosureStatusEnvelope(c: typeof juicefsTransportClosures.$inferSelect, hostId: string, value: unknown, action: 'prove' | 'freeze' | 'supersede' | 'release') {
  const receipt = object(value);
  if (!receipt || receipt.kind !== 'juicefs_transport_closure' || receipt.commandOp !== OP || receipt.operationId !== juicefsTransportClosurePayload(c, hostId, action).operationId || receipt.state !== 'succeeded') return null;
  return validateJuicefsTransportClosureReceipt(c, hostId, receipt.result, action === 'release' ? 'released' : 'proved');
}

function statusMatches(c: typeof juicefsTransportClosures.$inferSelect, hostId: string, command: typeof hostCommands.$inferSelect, action: 'prove' | 'freeze' | 'supersede' | 'release') {
  return command.hostId === hostId && command.op === STATUS && canonicalJson(command.payload ?? {}) === canonicalJson(juicefsTransportClosureStatusPayload(c, hostId, action));
}

/** A transport action is never retried.  If delivery/result was lost, only a
 * stable read-only status lookup carrying the original operation ID may supply
 * its receipt. */
async function closureReceipt(tx: any, c: typeof juicefsTransportClosures.$inferSelect, hostId: string, commandId: string, action: 'prove' | 'freeze' | 'supersede' | 'release'): Promise<Record<string, unknown> | null | 'wait' | 'manual'> {
  const [command] = await tx.select().from(hostCommands).where(eq(hostCommands.id, commandId)).limit(1).for('update');
  if (!command || !commandMatches(c, hostId, command, action)) return 'manual';
  if (command.status === 'done') return validateJuicefsTransportClosureReceipt(c, hostId, command.result, action === 'release' ? 'released' : 'proved') ?? 'manual';
  if (['pending', 'in_progress'].includes(command.status)) return 'wait';
  const key = `${action}:${hostId}`;
  const statusId = c.statusCommands[key];
  if (!statusId) {
    const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(eq(hosts.id, hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`)).limit(1).for('update');
    if (!host) return 'wait';
    const id = await enqueueHostCommand({ hostId, sandboxId: null, op: STATUS, payload: juicefsTransportClosureStatusPayload(c, hostId, action) }, tx);
    await tx.update(juicefsTransportClosures).set({ statusCommands: { ...c.statusCommands, [key]: id }, updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, c.state)));
    wakeHost(hostId);
    return 'wait';
  }
  const [status] = await tx.select().from(hostCommands).where(eq(hostCommands.id, statusId)).limit(1).for('update');
  if (!status || !statusMatches(c, hostId, status, action)) return 'manual';
  if (['pending', 'in_progress'].includes(status.status)) return 'wait';
  if (status.status !== 'done') {
    // A host may have restarted after durably fencing and before returning its
    // pre-aggregate proof, or after durably tombstoning an exact release and
    // before its own admission-owner cleanup finishes. Both status handlers
    // retain the same durable authority and are retried only through this
    // exact status payload; no action command is reissued.
    if (!((action === 'prove' && !c.closureProofDigest) || action === 'release')) return 'manual';
    const commands = { ...c.statusCommands }; delete commands[key];
    await tx.update(juicefsTransportClosures).set({ statusCommands: commands, updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, c.state)));
    return 'wait';
  }
  return validateJuicefsTransportClosureStatusEnvelope(c, hostId, status.result, action) ?? 'manual';
}

async function noUnresolvedTransportWork(tx: any): Promise<boolean> {
  const [row] = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
    inArray(juicefsVolumeOperations.kind, ['attach', 'detach', 'restore', 'create', 'resize', 'checkpoint', 'bootstrap', 'snapshot_delete', 'delete', 'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge']),
    inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
  )).limit(1).for('update');
  const [commands] = await tx.select({ id: hostCommands.id }).from(hostCommands).where(and(
    inArray(hostCommands.op, ['sandbox.start', 'sandbox.resume', 'volume.juicefs_create', 'volume.juicefs_attach', 'volume.juicefs_detach', 'volume.juicefs_restore', 'volume.juicefs_root_recovery_attach', 'volume.juicefs_recovery_attach', 'volume.juicefs_bootstrap', 'volume.juicefs_join']),
    inArray(hostCommands.status, ['pending', 'in_progress']),
  )).limit(1).for('update');
  return !row && !commands;
}

export class JuicefsTransportClosureError extends Error { constructor(readonly code: string, message: string) { super(message); } }

/** Presence of a closure pointer is never authority. Re-read its immutable
 * root tuple, aggregate proof and the current enrolled fleet under the epoch
 * lock before allowing an incomplete historical manifest past any gate. */
export async function verifiedJuicefsTransportClosure(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect): Promise<boolean> {
  if (!epoch.transportClosureId || !epoch.transportClosureFleetDigest || !epoch.transportClosureProofDigest) return false;
  const [c] = await tx.select().from(juicefsTransportClosures).where(eq(juicefsTransportClosures.id, epoch.transportClosureId)).limit(1).for('update');
  if (!c || !['acknowledged', 'releasing', 'released'].includes(c.state) || c.fleetDigest !== epoch.transportClosureFleetDigest || c.closureProofDigest !== epoch.transportClosureProofDigest
    || !exactClosureEpoch(c, epoch) || !(await exactClosureBootstrap(tx, c)) || proofHash(c.proofs) !== c.closureProofDigest) return false;
  const members = await tx.select({ hostId: juicefsHostEnrollments.hostId, state: hosts.state, capability: hosts.juicefsTransportClosureV, heartbeat: hosts.lastHeartbeat,
    bootId: hosts.juicefsTransportClosureBootId, agentId: hosts.juicefsTransportClosureAgentId, rootHostId: hosts.juicefsTransportClosureRootHostId,
    previousRootGeneration: hosts.juicefsTransportClosurePreviousRootGeneration, rootGeneration: hosts.juicefsTransportClosureRootGeneration,
    localMountGeneration: hosts.juicefsTransportClosureLocalMountGeneration, filesystemUuid: hosts.juicefsTransportClosureFilesystemUuid,
    activeFence: hosts.juicefsTransportClosureActiveFence, closureId: hosts.juicefsTransportClosureId,
    fleetDigest: hosts.juicefsTransportClosureFleetDigest, closureState: hosts.juicefsTransportClosureState }).from(juicefsHostEnrollments).innerJoin(hosts, eq(hosts.id, juicefsHostEnrollments.hostId)).where(and(eq(juicefsHostEnrollments.namespace, juicefsNamespace()), eq(juicefsHostEnrollments.state, 'succeeded'))).orderBy(juicefsHostEnrollments.hostId).for('update');
  const ids = members.map((r: { hostId: string }) => r.hostId);
  return ids.length > 0 && JSON.stringify(ids) === JSON.stringify(c.enrolledHostIds) && fleetHash(ids) === c.fleetDigest
    && members.every((host: any) => {
      const proof = c.proofs[host.hostId];
      return host.state === 'ready' && host.capability === 1 && !!host.heartbeat && host.heartbeat > new Date(Date.now() - 60_000)
        && !!proof && proof.bootId === host.bootId && proof.agentId === host.agentId && proof.currentRootHostId === host.rootHostId
        && proof.previousRootGeneration === host.previousRootGeneration && proof.rootGeneration === host.rootGeneration
        && host.previousRootGeneration === c.previousRootGeneration && host.rootGeneration === c.rootGeneration
        && proof.localMountGeneration === host.localMountGeneration && proof.filesystemUuid === host.filesystemUuid
        && host.activeFence === true && host.closureId === c.id && host.fleetDigest === c.fleetDigest && host.closureState === 'proved';
    });
}

/** Operator-only admission; replay returns the same journal, while a changed
 * epoch/fleet refuses. The old false/zero/empty incident remains untouched. */
export async function admitJuicefsTransportClosure(input: { incidentId: string; sourceHostId: string; leaseId: string }) {
  const out = await db.transaction(async tx => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    const fail = (code: string, message: string): never => { throw new JuicefsTransportClosureError(code, message); };
    if (!epoch || epoch.incidentId !== input.incidentId || epoch.sourceHostId !== input.sourceHostId || epoch.leaseId !== input.leaseId) fail('juicefs_transport_closure_identity_changed', 'read and supply the exact active incident tuple');
    if (epoch.rootTransportRecoveryManifestComplete !== false || epoch.rootTransportRecoveryCount !== 0 || epoch.rootTransportRecoveryDigest !== EMPTY_SHA256) fail('juicefs_transport_closure_not_applicable', 'only the original incomplete empty transport manifest can use supplementary closure');
    if (!epoch.previousRootGeneration || !epoch.rootGeneration || !epoch.agentGeneration || epoch.incidentAcknowledgedAt) fail('juicefs_transport_closure_not_applicable', 'the original epoch is no longer closable');
    const [bootstrap] = await tx.select().from(juicefsFilesystemBootstraps).where(and(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace()), eq(juicefsFilesystemBootstraps.state, 'ready'))).limit(1).for('update');
    if (!bootstrap?.configFingerprint || !HASH.test(bootstrap.configFingerprint) || !bootstrap.filesystemUuid) fail('juicefs_transport_closure_bootstrap_missing', 'the Development filesystem identity is unavailable');
    const enrolled = await tx.select({ hostId: juicefsHostEnrollments.hostId, state: hosts.state, capability: hosts.juicefsTransportClosureV, heartbeat: hosts.lastHeartbeat,
      bootId: hosts.juicefsTransportClosureBootId, agentId: hosts.juicefsTransportClosureAgentId, rootHostId: hosts.juicefsTransportClosureRootHostId,
      previousRootGeneration: hosts.juicefsTransportClosurePreviousRootGeneration, rootGeneration: hosts.juicefsTransportClosureRootGeneration,
      localMountGeneration: hosts.juicefsTransportClosureLocalMountGeneration, filesystemUuid: hosts.juicefsTransportClosureFilesystemUuid }).from(juicefsHostEnrollments).innerJoin(hosts, eq(hosts.id, juicefsHostEnrollments.hostId)).where(and(eq(juicefsHostEnrollments.namespace, juicefsNamespace()), eq(juicefsHostEnrollments.state, 'succeeded'))).orderBy(juicefsHostEnrollments.hostId).for('update');
    const ids = enrolled.map(r => r.hostId);
    if (!ids.length || new Set(ids).size !== ids.length || enrolled.some(host => host.state !== 'ready' || host.capability !== 1 || !host.heartbeat || host.heartbeat < new Date(Date.now() - 60_000)
      || !host.bootId || !host.agentId || !host.rootHostId || !host.localMountGeneration
      || host.filesystemUuid !== bootstrap.filesystemUuid) || !(await noUnresolvedTransportWork(tx))) fail('juicefs_transport_closure_fleet_unstable', 'every enrolled Development host must be fresh, fully witnessed, closure-capable, and free of transport work');
    const digest = fleetHash(ids);
    const [existing] = await tx.select().from(juicefsTransportClosures).where(and(eq(juicefsTransportClosures.namespace, juicefsNamespace()), eq(juicefsTransportClosures.incidentId, epoch.incidentId), eq(juicefsTransportClosures.sourceHostId, epoch.sourceHostId), eq(juicefsTransportClosures.leaseId, epoch.leaseId))).limit(1).for('update');
    if (existing) {
      if (existing.fleetDigest !== digest || JSON.stringify(existing.enrolledHostIds) !== JSON.stringify(ids)
        || existing.namespaceFingerprint !== bootstrap.configFingerprint || existing.filesystemUuid !== bootstrap.filesystemUuid
        || existing.previousRootGeneration !== epoch.previousRootGeneration || existing.rootGeneration !== epoch.rootGeneration || existing.agentGeneration !== epoch.agentGeneration) fail('juicefs_transport_closure_fleet_changed', 'epoch, bootstrap identity, or enrolled fleet changed; do not replay an old closure');
      if (existing.state !== 'manual_required') return existing;
      // manual_required is terminal: nothing transitions out of it, admit
      // replayed the dead row, and supersede admits only a pre-ACK `freezing`
      // closure. So one failed attempt blocked every future closure for this
      // incident permanently — and the incident's unique index means a second
      // row cannot be created either.
      //
      // An explicit re-admission is the operator saying the cause is fixed. It
      // has just re-proven the epoch tuple, bootstrap identity and the exact
      // enrolled fleet above, so reopen this closure as a fresh generation
      // with no inherited commands or proofs. The dead attempt is kept in
      // attempt_history rather than erased.
      // How to reopen depends on how far the dead attempt got.
      //
      // Never proved: each host still holds a durable journal in `started`
      // under this attempt's operation id, and that id is derived from
      // attempt_history's length. Bumping it would arrive as an id the host
      // rejects ("journal conflicts with proof"), so keep the attempt number
      // and let the hosts treat the fresh command as the exact retry they
      // already support. attempt_history is deliberately left alone here.
      //
      // Already proved: the hosts hold a frozen aggregate, so the retirement
      // has to go through `superseding`, which is the only path that matches
      // and retires that aggregate.
      const neverProved = !existing.closureProofDigest && Object.keys(existing.proofs ?? {}).length === 0;
      const [reopened] = await tx.update(juicefsTransportClosures).set(neverProved ? {
        state: 'proving', commands: {}, freezeCommands: {}, supersedeCommands: {}, statusCommands: {}, releaseCommands: {},
        updatedAt: new Date(),
      } : {
        state: 'superseding', commands: {}, freezeCommands: {}, supersedeCommands: {}, statusCommands: {}, releaseCommands: {},
        attemptHistory: [...existing.attemptHistory, { action: 'readmit', fromState: 'manual_required',
          commands: existing.commands, proofs: existing.proofs, at: new Date().toISOString() }],
        updatedAt: new Date(),
      }).where(and(eq(juicefsTransportClosures.id, existing.id), eq(juicefsTransportClosures.state, 'manual_required'))).returning();
      if (!reopened) fail('juicefs_transport_closure_fleet_changed', 'closure changed during re-admission');
      return reopened;
    }
    const [created] = await tx.insert(juicefsTransportClosures).values({ id: `jftc_${ulid()}`, namespace: juicefsNamespace(), incidentId: epoch.incidentId, sourceHostId: epoch.sourceHostId, leaseId: epoch.leaseId, previousRootGeneration: epoch.previousRootGeneration, rootGeneration: epoch.rootGeneration, agentGeneration: epoch.agentGeneration, namespaceFingerprint: bootstrap.configFingerprint, filesystemUuid: bootstrap.filesystemUuid, fleetDigest: digest, enrolledHostIds: ids } as any).returning();
    return created!;
  });
  return out;
}

/** Per-host cap on re-issuing a closure step. A host that cannot prove is a
 * real fault; retrying it forever would hide that behind a busy dispatcher. */
const CLOSURE_STEP_MAX_ATTEMPTS = 5;

/** Has this recorded closure command reached a terminal failure?
 *
 * A command id in `commands`/`freezeCommands`/`supersedeCommands` used to mean
 * "this step is in flight for that host", full stop — so a step whose ONLY
 * attempt failed was never re-issued, and the closure sat in `proving` while
 * the reconciler polled a receipt no one would ever write. One transient
 * failure (a host whose runtime client had not been rolled yet, say) stranded
 * the whole closure permanently, and no operator route recovers it: supersede
 * only admits a pre-ACK `freezing` closure.
 *
 * A terminally failed command is a dead end, not work in progress. Re-issue,
 * bounded, and keep the dead attempt in attempt_history so the retry is
 * auditable rather than silent. `done`/`pending`/`in_progress` are untouched:
 * only an explicit failure reopens the step. */
async function closureStepFailed(tx: any, commandId: string): Promise<boolean> {
  const [command] = await tx.select({ status: hostCommands.status }).from(hostCommands)
    .where(eq(hostCommands.id, commandId)).limit(1);
  return command?.status === 'failed';
}

function closureStepAttempts(history: Record<string, unknown>[], hostId: string, action: string): number {
  return history.filter((entry) => entry.hostId === hostId && entry.action === action).length;
}

export async function dispatchJuicefsTransportClosure(): Promise<number> {
  const rows = await db.select().from(juicefsTransportClosures).where(inArray(juicefsTransportClosures.state, ['proving', 'freezing', 'superseding'])).limit(4);
  let count = 0;
  for (const row of rows) for (const hostId of row.enrolledHostIds) {
    const action = row.state === 'superseding' ? 'supersede' as const : row.state === 'freezing' ? 'freeze' as const : 'prove' as const;
    const sent = action === 'supersede' ? row.supersedeCommands : action === 'freeze' ? row.freezeCommands : row.commands;
    if (sent[hostId] && !(await closureStepFailed(db, sent[hostId]))) continue;
    if (sent[hostId] && closureStepAttempts(row.attemptHistory, hostId, action) >= CLOSURE_STEP_MAX_ATTEMPTS) continue;
    const commandId = await db.transaction(async tx => {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      const [c] = await tx.select().from(juicefsTransportClosures).where(eq(juicefsTransportClosures.id, row.id)).limit(1).for('update');
      if (!c || !exactClosureEpoch(c, epoch) || !(await exactClosureBootstrap(tx, c)) || c.state !== row.state) return null;
      // Re-read the recorded attempt under the closure lock: a step is blocked
      // only while its command is still live. A terminal failure reopens it,
      // bounded and recorded, so a concurrent dispatcher cannot double-issue.
      const recorded = action === 'supersede' ? c.supersedeCommands[hostId] : action === 'freeze' ? c.freezeCommands[hostId] : c.commands[hostId];
      if (recorded && !(await closureStepFailed(tx, recorded))) return null;
      if (recorded && closureStepAttempts(c.attemptHistory, hostId, action) >= CLOSURE_STEP_MAX_ATTEMPTS) return null;
      const [host] = await tx.select({ id: hosts.id }).from(hosts).where(and(eq(hosts.id, hostId), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`)).limit(1).for('update');
      if (!host) return null;
      const id = await enqueueHostCommand({ hostId, sandboxId: null, op: OP, payload: juicefsTransportClosurePayload(c, hostId, action) }, tx);
      const attemptHistory = recorded
        ? [...c.attemptHistory, { hostId, action, commandId: recorded, supersededBy: id, at: new Date().toISOString() }]
        : c.attemptHistory;
      await tx.update(juicefsTransportClosures).set(action === 'supersede' ? { supersedeCommands: { ...c.supersedeCommands, [hostId]: id }, attemptHistory, updatedAt: new Date() } : action === 'freeze' ? { freezeCommands: { ...c.freezeCommands, [hostId]: id }, attemptHistory, updatedAt: new Date() } : { commands: { ...c.commands, [hostId]: id }, attemptHistory, updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, row.state)));
      return id;
    });
    if (commandId) { wakeHost(hostId); count++; }
  }
  return count;
}

/** Bind every receipt to the captured closure.  Once all prove, bind it to the
 * epoch so the existing final ACK carries closureId/digest. */
export async function reconcileJuicefsTransportClosure(): Promise<number> {
  const rows = await db.select().from(juicefsTransportClosures).where(inArray(juicefsTransportClosures.state, ['proving', 'freezing', 'superseding', 'acknowledged', 'releasing']));
  let changed = 0;
  for (const row of rows) await db.transaction(async tx => {
    // Match admission's epoch -> closure order; never lock a command before
    // the global epoch because dispatch/finalization use that same order.
    const [epochLock] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    const [c] = await tx.select().from(juicefsTransportClosures).where(eq(juicefsTransportClosures.id, row.id)).limit(1).for('update');
    if (!c) return;
    const proofs: Record<string, Record<string, unknown>> = { ...c.proofs };
    if (c.state === 'proving') {
      for (const hostId of c.enrolledHostIds) {
        const id = c.commands[hostId]; if (!id) return;
        const proof = await closureReceipt(tx, c, hostId, id, 'prove');
        if (proof === 'wait') return;
        if (proof === 'manual' || !proof) { await tx.update(juicefsTransportClosures).set({ state: 'manual_required', updatedAt: new Date() }).where(eq(juicefsTransportClosures.id, c.id)); return; }
        proofs[hostId] = proof;
      }
      const epoch = epochLock;
      if (!exactClosureEpoch(c, epoch) || !(await exactClosureBootstrap(tx, c)) || !(await noUnresolvedTransportWork(tx))) return;
      const closureProofDigest = proofHash(proofs);
      await tx.update(juicefsTransportClosures).set({ proofs, closureProofDigest, state: 'freezing', updatedAt: new Date() }).where(eq(juicefsTransportClosures.id, c.id));
      changed++;
    }
    if (c.state === 'freezing') {
      const frozen: Record<string, Record<string, unknown>> = { ...c.frozenProofs };
      for (const hostId of c.enrolledHostIds) {
        const id = c.freezeCommands[hostId]; if (!id) return;
        const proof = await closureReceipt(tx, c, hostId, id, 'freeze');
        if (proof === 'wait') return;
        if (proof === 'manual' || !proof) { await tx.update(juicefsTransportClosures).set({ state: 'manual_required', updatedAt: new Date() }).where(eq(juicefsTransportClosures.id, c.id)); return; }
        frozen[hostId] = proof;
      }
      if (Object.keys(frozen).length !== c.enrolledHostIds.length) return;
      await tx.update(juicefsTransportClosures).set({ frozenProofs: frozen, state: 'acknowledged', updatedAt: new Date() }).where(eq(juicefsTransportClosures.id, c.id));
      await tx.update(juicefsFilesystemRecoveryEpochs).set({ transportClosureId: c.id, transportClosureFleetDigest: c.fleetDigest, transportClosureProofDigest: c.closureProofDigest, updatedAt: new Date() }).where(and(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace()), eq(juicefsFilesystemRecoveryEpochs.incidentId, c.incidentId), isNull(juicefsFilesystemRecoveryEpochs.transportClosureId)));
      changed++;
    }
    if (c.state === 'superseding') {
      for (const hostId of c.enrolledHostIds) {
        const id = c.supersedeCommands[hostId]; if (!id) return;
        const proof = await closureReceipt(tx, c, hostId, id, 'supersede');
        if (proof === 'wait') return;
        if (proof === 'manual' || !proof || proof.activeFence !== true) { await tx.update(juicefsTransportClosures).set({ state: 'manual_required', updatedAt: new Date() }).where(eq(juicefsTransportClosures.id, c.id)); return; }
      }
      // Old status lookups name a retired attempt.  Keeping one under the
      // reused prove:<host> key would let its old receipt satisfy the new
      // attempt, so discard all lookup references with the old command set.
      await tx.update(juicefsTransportClosures).set({ state: 'proving', proofs: {}, frozenProofs: {}, commands: {}, freezeCommands: {}, supersedeCommands: {}, statusCommands: {}, closureProofDigest: null, updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, 'superseding')));
      changed++;
    }
  });
  return changed;
}

/** Explicit pre-ACK recovery only. The epoch lock is deliberately first so a
 * source ACK cannot be queued between deciding to supersede and journaling it. */
export async function supersedeJuicefsTransportClosure(input: { closureId: string; incidentId: string; sourceHostId: string; leaseId: string }) {
  return db.transaction(async tx => {
    const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
    const [c] = await tx.select().from(juicefsTransportClosures).where(eq(juicefsTransportClosures.id, input.closureId)).limit(1).for('update');
    if (!c || c.incidentId !== input.incidentId || c.sourceHostId !== input.sourceHostId || c.leaseId !== input.leaseId || !exactClosureEpoch(c, epoch)) {
      throw new JuicefsTransportClosureError('juicefs_transport_closure_identity_changed', 'closure no longer matches the exact active epoch tuple');
    }
    // The action is a single durable state transition. A lost HTTP response
    // may replay it, but cannot append a second retired attempt or mint a
    // second host command generation.
    if (c.state === 'superseding') return { id: c.id, aggregate: c.closureProofDigest!, hosts: c.enrolledHostIds, replay: true };
    if (epoch.incidentAckCommandId || epoch.incidentAcknowledgedAt || epoch.transportClosureId || c.state !== 'freezing' || !c.closureProofDigest) throw new JuicefsTransportClosureError('juicefs_transport_closure_supersede_forbidden', 'source ACK may already exist or closure is not pre-ACK freezing');
    if (c.attemptHistory.length >= 8) throw new JuicefsTransportClosureError('juicefs_transport_closure_supersede_exhausted', 'closure supersede history is full');
    // Supersede is only safe after every host has durably frozen the same
    // aggregate.  Preserve those exact receipts in history rather than merely
    // retaining command IDs whose mutable result/status could later change.
    const frozenProofs: Record<string, Record<string, unknown>> = {};
    for (const hostId of c.enrolledHostIds) {
      const commandId = c.freezeCommands[hostId];
      if (!commandId) throw new JuicefsTransportClosureError('juicefs_transport_closure_supersede_not_frozen', 'every host must have a durable pre-ACK freeze receipt');
      const [command] = await tx.select().from(hostCommands).where(eq(hostCommands.id, commandId)).limit(1).for('update');
      const receipt = command && commandMatches(c, hostId, command, 'freeze') && command.status === 'done'
        ? validateJuicefsTransportClosureReceipt(c, hostId, command.result, 'proved') : null;
      if (!receipt) throw new JuicefsTransportClosureError('juicefs_transport_closure_supersede_not_frozen', 'every host must have a durable exact pre-ACK freeze receipt');
      frozenProofs[hostId] = receipt;
    }
    const history = [...c.attemptHistory, { attempt: c.attemptHistory.length + 1, aggregate: c.closureProofDigest, proofs: c.proofs, frozenProofs }];
    await tx.update(juicefsTransportClosures).set({ state: 'superseding', attemptHistory: history, updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, 'freezing')));
    return { id: c.id, aggregate: c.closureProofDigest, hosts: c.enrolledHostIds, replay: false };
  });
}

/** Called under the epoch lock only after its durable incident ACK.  The
 * control-plane fence deliberately stays up while every host is still fenced;
 * there is no timeout escape hatch. */
export async function releaseJuicefsTransportClosure(tx: any, epoch: typeof juicefsFilesystemRecoveryEpochs.$inferSelect): Promise<boolean> {
  if (!epoch.transportClosureId || !epoch.transportClosureFleetDigest || !epoch.transportClosureProofDigest) return true;
  const [c] = await tx.select().from(juicefsTransportClosures).where(eq(juicefsTransportClosures.id, epoch.transportClosureId)).limit(1).for('update');
  if (!c || !exactClosureEpoch(c, epoch) || !(await exactClosureBootstrap(tx, c)) || c.fleetDigest !== epoch.transportClosureFleetDigest || c.closureProofDigest !== epoch.transportClosureProofDigest || c.state === 'manual_required') return false;
  if (c.state === 'released') return true;
  if (c.state === 'acknowledged') {
    const commands = { ...c.releaseCommands };
    // Preflight the complete release set before enqueueing anything.  Otherwise
    // the first successful insert would be durable while a later unavailable
    // host returns false, leaving an unjournaled partial release.
    const available = await tx.select({ id: hosts.id }).from(hosts).where(and(inArray(hosts.id, c.enrolledHostIds), eq(hosts.state, 'ready'), sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`)).for('update');
    if (available.length !== c.enrolledHostIds.length) return false;
    for (const hostId of c.enrolledHostIds) {
      if (commands[hostId]) continue;
      commands[hostId] = await enqueueHostCommand({ hostId, sandboxId: null, op: OP, payload: juicefsTransportClosurePayload(c, hostId, 'release') }, tx);
    }
    await tx.update(juicefsTransportClosures).set({ releaseCommands: commands, state: 'releasing', updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, 'acknowledged')));
    return false;
  }
  if (c.state !== 'releasing') return false;
  for (const hostId of c.enrolledHostIds) {
    const commandId = c.releaseCommands[hostId]; if (!commandId) return false;
    const receipt = await closureReceipt(tx, c, hostId, commandId, 'release');
    if (receipt === 'wait') return false;
    if (receipt === 'manual' || !receipt) {
      await tx.update(juicefsTransportClosures).set({ state: 'manual_required', updatedAt: new Date() }).where(eq(juicefsTransportClosures.id, c.id));
      return false;
    }
  }
  const done = await tx.update(juicefsTransportClosures).set({ state: 'released', completedAt: new Date(), updatedAt: new Date() }).where(and(eq(juicefsTransportClosures.id, c.id), eq(juicefsTransportClosures.state, 'releasing'))).returning({ id: juicefsTransportClosures.id });
  return done.length === 1;
}
