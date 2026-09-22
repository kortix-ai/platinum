import { juicefsNamespace, juicefsEnvironmentEnabled } from '../juicefsEnvironment';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { and, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';
import { db } from '../db/client';
import { hostCommands, hosts, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsHostEnrollments, juicefsRecoveryHandoffs, juicefsVolumeOperations, volumes } from '../db/schema';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { canonicalJson, sha256hex } from '../idempotency';
import { JuicefsRecoveryResumeError, juicefsRecoveryRoundAllowsWork, resumeJuicefsFilesystemRecovery } from '../juicefsQuotaRecovery';
import { JuicefsFalseAlarmRetireError, retireJuicefsFalseAlarmIncident } from '../juicefsFalseAlarmRetire';
import { JuicefsFilesystemAckRecoveryError, verifyJuicefsFilesystemRecoveryAck } from '../juicefsFilesystemAckRecovery';
import { JuicefsRecoveryHandoffError, requestJuicefsQuotaRecoveryHandoff } from '../juicefsQuotaRecoveryHandoff';
import { admitJuicefsTransportClosure, JuicefsTransportClosureError, supersedeJuicefsTransportClosure } from '../juicefsTransportClosure';
import { juicefsRuntimeRecoveryAbortHostPayload } from '../juicefsRuntimeRecoveryWire';
import { JuicefsOperationRecoveryError, retryDeletedSandboxCleanup, resumeJuicefsHostJoin } from '../juicefsOperationRecovery';

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const Resume = z.object({ incident_id: identity, source_host_id: identity, lease_id: identity }).strict();
const Handoff = Resume.extend({ previous_operation_id: identity }).strict();
const Probe = Resume.extend({ target_host_id: identity, checkpoint_operation_id: identity,
  // A refresh is an operator-visible new witness generation.  It is not an
  // implicit retry: callers reuse the same opaque refresh id after a lost HTTP
  // response, and mint a new one only when they deliberately need a new probe.
  probe_refresh_id: identity.optional() }).strict();
const Abort = Probe.extend({ probe_operation_id: identity }).strict();
const SandboxCleanup = z.object({ sandbox_id: identity }).strict();
const JoinRecovery = z.object({ operation_id: identity }).strict();
const hash = /^[a-f0-9]{64}$/;
const Retire = z.object({ host_id: identity, expected_root_generation: z.string().regex(/^[1-9][0-9]{0,18}$/) }).strict();

type RecoveryEpoch = typeof juicefsFilesystemRecoveryEpochs.$inferSelect;

// The global source epoch and a target host's local root incident are separate
// authorities.  The source says every CP-side recovery root is fenced; the
// probe says which local, still-required incident owns the target runtime.
function completeSourceEpoch(epoch: RecoveryEpoch | undefined, body: z.infer<typeof Resume>): epoch is RecoveryEpoch {
  return !!epoch
    && epoch.incidentId === body.incident_id && epoch.sourceHostId === body.source_host_id && epoch.leaseId === body.lease_id
    && epoch.state === 'reattaching' && !!epoch.rootsFencedAt
    && epoch.quotaRecoveryManifestComplete === true
    && epoch.rootTransportRecoveryManifestComplete === true
    && epoch.gitQuotaRecoveryManifestComplete === true;
}

function runtimeOperationKey(kind: 'probe' | 'abort', body: Record<string, unknown>): string {
  return `runtime-recovery-${kind}:${sha256hex(canonicalJson(body))}`;
}

export const juicefsRecoveryAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .use('*', async (c, next) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'super-admin only', code: 'forbidden' }, 403);
    if (!juicefsEnvironmentEnabled()) return c.json({ error: 'no such route', code: 'not_found' }, 404);
    await next();
  })
  .get('/', async c => {
    const [epoch] = await db.select().from(juicefsFilesystemRecoveryEpochs)
      .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
    return c.json({ recovery: epoch ?? null });
  })
  .post('/sandboxes/:id/delete-retry', async c => {
    const sandboxId = c.req.param('id');
    if (!identity.safeParse(sandboxId).success) return c.json({ error: 'exact sandbox id is required', code: 'bad_request' }, 400);
    try {
      const result = await retryDeletedSandboxCleanup(sandboxId);
      await audit(c, 'juicefs.sandbox_delete_retry', { resourceType: 'sandbox', resourceId: sandboxId,
        metadata: { command_id: result.commandId, host_id: result.hostId, replayed: result.replayed } });
      return c.json(result, result.replayed ? 200 : 202);
    } catch (error) {
      if (error instanceof JuicefsOperationRecoveryError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .post('/hosts/:id/join-retry', async c => {
    const hostId = c.req.param('id');
    const parsed = JoinRecovery.safeParse(await c.req.json().catch(() => null));
    if (!identity.safeParse(hostId).success || !parsed.success) return c.json({ error: 'exact host and original operation id are required', code: 'bad_request' }, 400);
    try {
      const result = await resumeJuicefsHostJoin(hostId, parsed.data.operation_id);
      await audit(c, 'juicefs.host_join_retry', { resourceType: 'host', resourceId: hostId, metadata: result, sync: true });
      return c.json(result, 202);
    } catch (error) {
      if (error instanceof JuicefsOperationRecoveryError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .get('/volumes/:id/handoff', async c => {
    const handoffs = await db.select().from(juicefsRecoveryHandoffs).where(eq(juicefsRecoveryHandoffs.volumeId, c.req.param('id')));
    return c.json({ handoffs });
  })
  .post('/volumes/:id/handoff', async c => {
    const parsed = Handoff.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !identity.safeParse(c.req.param('id')).success) return c.json({ error: 'exact previous operation and current recovery tuple are required', code: 'bad_request' }, 400);
    try {
      const body = parsed.data;
      const result = await requestJuicefsQuotaRecoveryHandoff({ volumeId: c.req.param('id'), previousOperationId: body.previous_operation_id,
        incidentId: body.incident_id, sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.quota_recovery_handoff', { resourceType: 'volume', resourceId: c.req.param('id'),
        metadata: { handoff_id: result.id, previous_operation_id: body.previous_operation_id, state: result.state } });
      return c.json(result, result.state === 'adopted' ? 200 : 202);
    } catch (error) {
      if (error instanceof JuicefsRecoveryHandoffError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .post('/verify-ack', async c => {
    const parsed = Resume.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact incident_id, source_host_id and lease_id are required', code: 'bad_request' }, 400);
    try {
      const body = parsed.data;
      const result = await verifyJuicefsFilesystemRecoveryAck({ incidentId: body.incident_id, sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.filesystem_recovery_ack_verify', { resourceType: 'juicefs_recovery', resourceId: body.incident_id,
        metadata: { source_host_id: body.source_host_id, queued: result.queued, verified: result.verified } });
      return c.json(result, result.queued ? 202 : 200);
    } catch (error) {
      if (error instanceof JuicefsFilesystemAckRecoveryError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .post('/transport-closure', async c => {
    const parsed = Resume.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact incident_id, source_host_id and lease_id are required', code: 'bad_request' }, 400);
    try {
      const body = parsed.data;
      const closure = await admitJuicefsTransportClosure({ incidentId: body.incident_id, sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.transport_closure_admit', { resourceType: 'juicefs_recovery', resourceId: body.incident_id,
        metadata: { closure_id: closure.id, fleet_digest: closure.fleetDigest, state: closure.state } });
      return c.json({ closure }, 202);
    } catch (error) {
      if (error instanceof JuicefsTransportClosureError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .post('/transport-closure/:closureId/supersede', async c => {
    const parsed = Resume.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !identity.safeParse(c.req.param('closureId')).success) {
      return c.json({ error: 'exact closure_id path and active incident_id, source_host_id and lease_id are required', code: 'bad_request' }, 400);
    }
    try {
      const body = parsed.data;
      const result = await supersedeJuicefsTransportClosure({ closureId: c.req.param('closureId'), incidentId: body.incident_id,
        sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.transport_closure_supersede', { resourceType: 'juicefs_transport_closure', resourceId: result.id,
        metadata: { incident_id: body.incident_id, source_host_id: body.source_host_id, lease_id: body.lease_id,
          closure_proof_digest: result.aggregate, host_count: result.hosts.length, replay: result.replay } });
      return c.json({ closure: result }, 202);
    } catch (error) {
      if (error instanceof JuicefsTransportClosureError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .post('/runtime-abort/prepare', async c => {
    const parsed = Probe.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact source epoch, target host and checkpoint operation are required', code: 'bad_request' }, 400);
    const body = parsed.data;
    try {
    const result = await db.transaction(async tx => {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      const [checkpoint] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, body.checkpoint_operation_id)).limit(1).for('update');
      const [volume] = checkpoint?.volumeId ? await tx.select().from(volumes).where(eq(volumes.id, checkpoint.volumeId)).limit(1).for('update') : [];
      const [bootstrap] = await tx.select().from(juicefsFilesystemBootstraps).where(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace())).limit(1).for('update');
      const expected = checkpoint?.expected as Record<string, unknown> | null;
      const volumeGeneration = expected?.volumeGeneration;
      const namespaceFingerprint = expected?.namespaceFingerprint;
      const [host] = await tx.select().from(hosts).where(and(eq(hosts.id, body.target_host_id), eq(hosts.state, 'ready'),
        sql`${hosts.lastHeartbeat} > now() - interval '60 seconds'`)).limit(1).for('update');
      const [enrollment] = host ? await tx.select({ hostId: juicefsHostEnrollments.hostId }).from(juicefsHostEnrollments).where(and(
        eq(juicefsHostEnrollments.namespace, juicefsNamespace()), eq(juicefsHostEnrollments.hostId, host.id), eq(juicefsHostEnrollments.state, 'succeeded'))).limit(1).for('update') : [];
      const targetRecoveryMember = !!host && !!bootstrap && (
        (host.juicefsVolumeV === 3 && host.juicefsConfigFingerprint === namespaceFingerprint)
        || (host.juicefsBootstrapV === 1 && host.juicefsBootstrapConfigFingerprint === bootstrap.bootstrapConfigFingerprint)
        || !!enrollment
      );
      if (!epoch || !(await juicefsRecoveryRoundAllowsWork(tx, epoch))
        || !completeSourceEpoch(epoch, body) || !checkpoint || checkpoint.kind !== 'checkpoint' || !checkpoint.volumeId
        || checkpoint.createdAt > epoch.startedAt || !volume || volume.driver !== 'juicefs' || volume.deletedAt
        || !Number.isSafeInteger(volumeGeneration) || volumeGeneration !== volume.generation
        || typeof namespaceFingerprint !== 'string' || !hash.test(namespaceFingerprint)
        || volume.storageConfigFingerprint !== namespaceFingerprint || !bootstrap || bootstrap.state !== 'ready'
        || bootstrap.configFingerprint !== namespaceFingerprint || !bootstrap.filesystemUuid || !targetRecoveryMember) {
        throw new JuicefsRecoveryResumeError('juicefs_runtime_abort_not_admitted', 'recovery epoch, checkpoint identity, or target host is not an exact complete fence');
      }
      const source = { incident_id: body.incident_id, source_host_id: body.source_host_id, lease_id: body.lease_id,
        target_host_id: body.target_host_id, checkpoint_operation_id: body.checkpoint_operation_id };
      const requestBase = { source, checkpointOperationId: checkpoint.id, targetHostId: host.id,
        volumeId: volume.id, namespaceFingerprint, filesystemUuid: bootstrap.filesystemUuid, probeRefreshId: body.probe_refresh_id ?? null };
      const idempotencyKey = runtimeOperationKey('probe', requestBase);
      const [prior] = await tx.select().from(juicefsVolumeOperations).where(and(eq(juicefsVolumeOperations.orgId, volume.orgId),
        eq(juicefsVolumeOperations.kind, 'runtime_recovery_probe'), eq(juicefsVolumeOperations.idempotencyKey, idempotencyKey))).limit(1).for('update');
      if (prior) {
        if (prior.requestHash !== sha256hex(canonicalJson({ ...requestBase, volumeGeneration: (prior.expected as Record<string, unknown> | null)?.volumeGeneration, probeGeneration: (prior.expected as Record<string, unknown> | null)?.probeGeneration }))) throw new JuicefsRecoveryResumeError('juicefs_runtime_abort_identity_unavailable', 'runtime recovery probe replay no longer matches its durable request');
        return { id: prior.id, commandId: prior.commandId, hostId: prior.hostId };
      }
      const siblings = await tx.select({ expected: juicefsVolumeOperations.expected }).from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.orgId, volume.orgId), eq(juicefsVolumeOperations.kind, 'runtime_recovery_probe'),
        eq(juicefsVolumeOperations.volumeId, volume.id), eq(juicefsVolumeOperations.hostId, host.id),
        sql`${juicefsVolumeOperations.expected}->'source' = ${JSON.stringify(source)}::jsonb`)).for('update');
      const probeGeneration = siblings.reduce((latest, row) => Math.max(latest, Number((row.expected as Record<string, unknown> | null)?.probeGeneration ?? -1)), -1) + 1;
      const request = { ...requestBase, volumeGeneration, probeGeneration };
      const id = `jfop_${ulid()}`;
      const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_runtime_recover_probe', payload: { operationId: id } }, tx);
      await tx.insert(juicefsVolumeOperations).values({ id, orgId: volume.orgId, volumeId: volume.id, hostId: host.id,
        kind: 'runtime_recovery_probe', idempotencyKey, requestHash: sha256hex(canonicalJson(request)), expected: { operationId: id, ...request }, state: 'dispatched', commandId, attempt: 1 });
      return { id, commandId, hostId: host.id };
    });
    await audit(c, 'juicefs.runtime_recovery_probe', { resourceType: 'juicefs_recovery', resourceId: body.incident_id, metadata: { operation_id: result.id, target_host_id: result.hostId } });
    return c.json(result, 202);
    } catch (error) {
      if (error instanceof JuicefsRecoveryResumeError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  .get('/runtime-abort/:operationId', async c => {
    const [operation] = await db.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, c.req.param('operationId'))).limit(1);
    if (!operation || !['runtime_recovery_probe', 'runtime_recovery_abort'].includes(operation.kind)) return c.json({ error: 'not found', code: 'not_found' }, 404);
    return c.json({ operation });
  })
  .post('/runtime-abort', async c => {
    const parsed = Abort.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact source epoch, checkpoint and completed probe are required', code: 'bad_request' }, 400);
    const body = parsed.data;
    try {
    const result = await db.transaction(async tx => {
      const [epoch] = await tx.select().from(juicefsFilesystemRecoveryEpochs).where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1).for('update');
      const [probe] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, body.probe_operation_id)).limit(1).for('update');
      const [checkpoint] = await tx.select().from(juicefsVolumeOperations).where(eq(juicefsVolumeOperations.id, body.checkpoint_operation_id)).limit(1).for('update');
      const witness = probe?.result as Record<string, unknown> | null;
      const [volume] = checkpoint?.volumeId ? await tx.select().from(volumes).where(eq(volumes.id, checkpoint.volumeId)).limit(1).for('update') : [];
      const [bootstrap] = await tx.select().from(juicefsFilesystemBootstraps).where(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace())).limit(1).for('update');
      const checkpointExpected = checkpoint?.expected as Record<string, unknown> | null;
      const probeExpected = probe?.expected as Record<string, unknown> | null;
      const namespaceFingerprint = checkpointExpected?.namespaceFingerprint;
      const volumeGeneration = checkpointExpected?.volumeGeneration;
      const children = checkpoint ? await tx.select().from(juicefsVolumeOperations).where(and(eq(juicefsVolumeOperations.kind, 'quiesce'),
        eq(juicefsVolumeOperations.hostId, body.target_host_id), eq(juicefsVolumeOperations.state, 'succeeded'),
        sql`${juicefsVolumeOperations.expected}->>'checkpointLeaseId' = ${checkpoint.id}`, sql`${juicefsVolumeOperations.expected}->>'checkpointStage' = 'quiesce'`)).for('update') : [];
      const drains = children.map(child => (child.result as Record<string, unknown> | null)?.checkpointDrain).filter((value): value is Record<string, unknown> => !!value);
      const old = drains[0] as Record<string, unknown> | undefined;
      const expectedProbe = { source: { incident_id: body.incident_id, source_host_id: body.source_host_id, lease_id: body.lease_id, target_host_id: body.target_host_id, checkpoint_operation_id: body.checkpoint_operation_id },
        checkpointOperationId: body.checkpoint_operation_id, targetHostId: body.target_host_id, volumeId: checkpoint?.volumeId, volumeGeneration, namespaceFingerprint, filesystemUuid: bootstrap?.filesystemUuid,
        probeRefreshId: probeExpected?.probeRefreshId ?? null, probeGeneration: probeExpected?.probeGeneration };
      if (!epoch || !(await juicefsRecoveryRoundAllowsWork(tx, epoch))
        || !completeSourceEpoch(epoch, body) || !checkpoint || checkpoint.kind !== 'checkpoint' || checkpoint.createdAt > epoch.startedAt
        || !probe || probe.kind !== 'runtime_recovery_probe' || probe.state !== 'succeeded' || probe.hostId !== body.target_host_id
        || !probe.completedAt || !epoch.rootsFencedAt || probe.createdAt < epoch.rootsFencedAt || probe.completedAt < probe.createdAt
        || canonicalJson(probeExpected) !== canonicalJson({ operationId: probe.id, ...expectedProbe })
        || !volume || volume.driver !== 'juicefs' || volume.deletedAt || !Number.isSafeInteger(volumeGeneration) || volume.generation !== volumeGeneration
        || typeof namespaceFingerprint !== 'string' || !hash.test(namespaceFingerprint) || volume.storageConfigFingerprint !== namespaceFingerprint
        || !bootstrap || bootstrap.state !== 'ready' || bootstrap.configFingerprint !== namespaceFingerprint || bootstrap.filesystemUuid !== expectedProbe.filesystemUuid
        || children.length === 0 || drains.length !== children.length || !old
        || children.some(child => { const e = child.expected as Record<string, unknown> | null; const d = (child.result as Record<string, unknown> | null)?.checkpointDrain as Record<string, unknown> | undefined; return !e || e.checkpointLeaseId !== checkpoint.id || e.volumeId !== volume.id || e.volumeGeneration !== volumeGeneration || e.namespaceFingerprint !== namespaceFingerprint || !d || d.clientGeneration !== old.clientGeneration || d.rootGeneration !== old.rootGeneration || d.checkpointLeaseId !== checkpoint.id; })
        || !witness || witness.operationId !== probe.id || typeof witness.incidentId !== 'string' || typeof witness.previousRootGeneration !== 'string' || typeof witness.rootGeneration !== 'string' || typeof witness.agentGeneration !== 'string'
        || typeof witness.currentRootGeneration !== 'string' || typeof witness.currentClientGeneration !== 'string' || witness.clientGeneration !== witness.currentClientGeneration || witness.runtimeAbi !== 'platinum-juicefs-control-v1' || typeof witness.filesystemUuid !== 'string'
        || witness.filesystemUuid !== bootstrap.filesystemUuid || witness.currentClientGeneration === old.clientGeneration || typeof old.clientGeneration !== 'string' || typeof old.rootGeneration !== 'string') {
        throw new JuicefsRecoveryResumeError('juicefs_runtime_abort_identity_unavailable', 'durable checkpoint child receipts and fresh target witness do not authorize abort');
      }
      const request = { source: body, checkpointOperationId: checkpoint.id, probeOperationId: probe.id };
      const idempotencyKey = runtimeOperationKey('abort', request);
      const candidateId = `jfop_${ulid()}`;
      const payload = juicefsRuntimeRecoveryAbortHostPayload({ operationId: candidateId, volumeId: volume.id, organizationId: volume.orgId,
        namespaceFingerprint, volumeGeneration, checkpointLeaseId: checkpoint.id, previousClientGeneration: old.clientGeneration,
        clientGeneration: witness.currentClientGeneration, filesystemUuid: witness.filesystemUuid, recoveryIncidentId: witness.incidentId,
        recoveryLeaseId: epoch.leaseId, recoveryProofDigest: sha256hex(canonicalJson({ source: body, checkpointOperationId: checkpoint.id, probeOperationId: probe.id, old, witness })) });
      const [prior] = await tx.select().from(juicefsVolumeOperations).where(and(eq(juicefsVolumeOperations.orgId, volume.orgId), eq(juicefsVolumeOperations.kind, 'runtime_recovery_abort'), eq(juicefsVolumeOperations.idempotencyKey, idempotencyKey))).limit(1).for('update');
      if (prior) {
        if (prior.requestHash !== sha256hex(canonicalJson(request))) throw new JuicefsRecoveryResumeError('juicefs_runtime_abort_identity_unavailable', 'runtime recovery abort replay no longer matches its durable request');
        // A definitive failed command has not crossed the private abort call:
        // the host keeps its same-operation intent with Issued=false, so an
        // explicit retry may resend the exact immutable payload.  Ambiguous
        // (retryable/uncertain) operations are deliberately excluded here and
        // recover only through the status command path.
        if (prior.state === 'failed') {
          const priorPayload = prior.expected as Record<string, unknown> | null;
          const retryPayload = { ...payload, operationId: prior.id, recoveryOperationId: prior.id };
          if (!priorPayload || canonicalJson(priorPayload) !== canonicalJson(retryPayload)) {
            throw new JuicefsRecoveryResumeError('juicefs_runtime_abort_identity_unavailable', 'runtime recovery abort retry no longer matches its durable host intent');
          }
          const commandId = await enqueueHostCommand({ hostId: body.target_host_id, sandboxId: null, op: 'volume.juicefs_runtime_recover_abort', payload: priorPayload }, tx);
          const retried = await tx.update(juicefsVolumeOperations).set({ state: 'dispatched', commandId, attempt: prior.attempt + 1,
            error: null, completedAt: null, updatedAt: new Date() }).where(and(eq(juicefsVolumeOperations.id, prior.id),
              eq(juicefsVolumeOperations.state, 'failed'), eq(juicefsVolumeOperations.commandId, prior.commandId!))).returning({ id: juicefsVolumeOperations.id });
          if (retried.length !== 1) throw new JuicefsRecoveryResumeError('juicefs_runtime_abort_identity_unavailable', 'runtime recovery abort retry lost its failed-operation fence');
          return { id: prior.id, commandId };
        }
        return { id: prior.id, commandId: prior.commandId };
      }
      const id = candidateId;
      const commandId = await enqueueHostCommand({ hostId: body.target_host_id, sandboxId: null, op: 'volume.juicefs_runtime_recover_abort', payload }, tx);
      await tx.insert(juicefsVolumeOperations).values({ id, orgId: volume.orgId, volumeId: volume.id, hostId: body.target_host_id,
        kind: 'runtime_recovery_abort', idempotencyKey, requestHash: sha256hex(canonicalJson(request)), expected: payload, state: 'dispatched', commandId, attempt: 1 });
      return { id, commandId };
    });
    await audit(c, 'juicefs.runtime_recovery_abort', { resourceType: 'juicefs_recovery', resourceId: body.incident_id,
      metadata: { operation_id: result.id, command_id: result.commandId, target_host_id: body.target_host_id } });
    return c.json(result, 202);
    } catch (error) {
      if (error instanceof JuicefsRecoveryResumeError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  })
  // Retire one participant incident of the current recovery as a false alarm:
  // its root client never moved. The host re-proves that locally before it
  // acknowledges; the recovery completes once every participant has.
  .post('/incidents/:incidentId/retire', async c => {
    const incidentId = c.req.param('incidentId');
    const parsed = Retire.safeParse(await c.req.json().catch(() => null));
    if (!identity.safeParse(incidentId).success || !parsed.success) {
      return c.json({ error: 'host_id and a positive expected_root_generation are required', code: 'bad_request' }, 400);
    }
    try {
      const result = await retireJuicefsFalseAlarmIncident({ incidentId, hostId: parsed.data.host_id, expectedRootGeneration: parsed.data.expected_root_generation });
      await audit(c, 'juicefs.filesystem_recovery_false_alarm_retire', { resourceType: 'juicefs_recovery', resourceId: incidentId,
        metadata: { host_id: parsed.data.host_id, expected_root_generation: parsed.data.expected_root_generation, recovery_incident_id: result.incident_id,
          lease_id: result.lease_id, state: result.state, command_id: result.command_id,
          participants: result.participants.map(row => ({ host_id: row.host_id, incident_id: row.incident_id, retire: row.retire })) },
        sync: true });
      return c.json(result, result.state === 'completed' ? 200 : 202);
    } catch (error) {
      if (error instanceof JuicefsFalseAlarmRetireError) return c.json({ error: error.message, code: error.code }, error.status);
      throw error;
    }
  })
  .post('/resume', async c => {
    const parsed = Resume.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'exact incident_id, source_host_id and lease_id are required', code: 'bad_request' }, 400);
    try {
      const body = parsed.data;
      const result = await resumeJuicefsFilesystemRecovery({ incidentId: body.incident_id, sourceHostId: body.source_host_id, leaseId: body.lease_id });
      await audit(c, 'juicefs.filesystem_recovery_resume', { resourceType: 'juicefs_recovery', resourceId: body.incident_id,
        metadata: { source_host_id: body.source_host_id, resumed: result.resumed } });
      return c.json(result, result.resumed ? 202 : 200);
    } catch (error) {
      if (error instanceof JuicefsRecoveryResumeError) return c.json({ error: error.message, code: error.code }, 409);
      throw error;
    }
  });
