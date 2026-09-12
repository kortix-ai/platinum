import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { hostsRoute } from './api/hosts';
import { juicefsRecoveryAdminRoute } from './api/juicefsRecoveryAdmin';
import { juicefsCompletionEvidence, reconcileJuicefsVolumeOperations, safeJuicefsCompletionResult } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres>;
let orgId: string, sourceHostId: string, targetHostId: string, templateId: string, sandboxId: string;
const suffix = `${process.pid}_${Date.now().toString(36)}`;
const fingerprint = 'd'.repeat(64);
const bootstrapFingerprint = 'e'.repeat(64);
const storageIdentity = 'f'.repeat(64);
const filesystemUuid = '550e8400-e29b-41d4-a716-446655440000';
const oldClient = '123e4567-e89b-12d3-a456-426614174000';
const newClient = '123e4567-e89b-12d3-a456-426614174001';
const refreshedClient = '123e4567-e89b-12d3-a456-426614174002';
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };
const drain = (lease: string) => ({ protocolVersion: 2, runtimeAbi: 'platinum-juicefs-control-v1', clientGeneration: oldClient,
  rootGeneration: 'a'.repeat(64), checkpointLeaseId: lease, nonce: 'b'.repeat(64), sealed: true, drained: true });

function app() {
  const root = new Hono();
  root.use('*', async (c: any, next) => { c.set('auth', { role: 'admin', orgId, apiKeyId: null }); await next(); });
  root.route('/v1/admin', juicefsRecoveryAdminRoute);
  return root;
}
function hostApp(hostId: string) {
  const root = new Hono();
  root.use('*', async (c: any, next) => { c.set('auth', { role: 'host', hostId, apiKeyId: `host:${hostId}` }); await next(); });
  root.route('/v1/hosts', hostsRoute);
  return root;
}

beforeAll(async () => {
  if (!DB_READY) throw new Error('runtime recovery abort acceptance requires the disposable PostgreSQL database');
  pg = intPg();
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: `runtime-abort-${suffix}`,
    PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapFingerprint });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapFingerprint}, ${fingerprint}, ${storageIdentity}, ${`runtime-abort-${suffix}`}, ${filesystemUuid}, 'ready')`;
  orgId = await makeOrg(pg);
  sourceHostId = await makeHost(pg, { state: 'ready' });
  targetHostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_volume_v=3, juicefs_config_fingerprint=${fingerprint}, last_heartbeat=now()
    WHERE id IN (${sourceHostId}, ${targetHostId})`;
  templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId: targetHostId });
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await pg`DELETE FROM juicefs_filesystem_recovery_resource_obligations WHERE participant_host_id IN (${sourceHostId}, ${targetHostId})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_participants WHERE host_id IN (${sourceHostId}, ${targetHostId})`;
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE source_host_id=${sourceHostId}`;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id=${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id=${sandboxId}`;
  await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${sourceHostId}, ${targetHostId})`;
  await pg`DELETE FROM sandboxes WHERE id=${sandboxId}`;
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id IN (${sourceHostId}, ${targetHostId})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND filesystem_name=${`runtime-abort-${suffix}`}`;
  await pg.end();
});

dbTest('admin runtime abort is a durable source-epoch to target-witness recovery transaction', async () => {
  const volumeId = `vol_abort_${suffix}`, checkpointId = `jfop_checkpoint_${suffix}`, attachmentId = `att_abort_${suffix}`;
  const childId = `jfop_quiesce_${suffix}`, incidentId = `source_incident_${suffix}`, leaseId = `source_lease_${suffix}`;
  const checkpointExpected = { volumeId, sourceGeneration: 7, volumeGeneration: 7, namespaceFingerprint: fingerprint, checkpointProtocolVersion: 2 };
  const childExpected = { attachmentId, volumeId, volumeGeneration: 7, namespaceFingerprint: fingerprint, attachEpoch: 1,
    checkpointLeaseId: checkpointId, checkpointProtocolVersion: 2, checkpointStage: 'quiesce' };
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, state, size_gb, generation, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 'available', 1, 7, 1000, ${fingerprint})`;
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch, attached_at, checkpoint_lease_id)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${targetHostId}, '/mnt/runtime-abort', 'rw', 'attached', 'juicefs', 1, now(), ${checkpointId})`;
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, expected, state, created_at)
    VALUES (${checkpointId}, ${orgId}, ${volumeId}, ${targetHostId}, 'checkpoint', ${checkpointId}, ${'1'.repeat(64)}, ${pg.json(checkpointExpected)}, 'uncertain', now() - interval '1 minute')`;
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, result, state)
    VALUES (${childId}, ${orgId}, ${volumeId}, ${attachmentId}, ${targetHostId}, 'quiesce', ${childId}, ${'2'.repeat(64)}, ${pg.json(childExpected)},
      ${pg.json({ attachmentId, volumeId, volumeGeneration: 7, attachEpoch: 1, checkpointLeaseId: checkpointId, quiesced: true, checkpointProtocolVersion: 2, checkpointDrain: drain(checkpointId) })}, 'succeeded')`;
  expect(safeJuicefsCompletionResult({ kind: 'quiesce', volume_id: volumeId, target_volume_id: null, attachment_id: attachmentId, snapshot_id: null,
    expected: childExpected, commandOp: 'volume.juicefs_checkpoint_quiesce', result: { attachmentId, volumeId, volumeGeneration: 7, attachEpoch: 1, checkpointLeaseId: checkpointId, quiesced: true, checkpointProtocolVersion: 2, checkpointDrain: drain(checkpointId) } })?.checkpointDrain).toEqual(drain(checkpointId));
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs
    (namespace, incident_id, source_host_id, lease_id, state, started_at, roots_fenced_at, quota_recovery_manifest_complete, root_transport_recovery_manifest_complete, git_quota_recovery_manifest_complete)
    VALUES ('development', ${incidentId}, ${sourceHostId}, ${leaseId}, 'reattaching', now(), now(), true, true, true)`;

  const body = { incident_id: incidentId, source_host_id: sourceHostId, lease_id: leaseId, target_host_id: targetHostId, checkpoint_operation_id: checkpointId };
  const prepared = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(prepared.status).toBe(202);
  const probe = await prepared.json() as { id: string; commandId: string };
  const preparedReplay = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(await preparedReplay.json()).toMatchObject(probe);
  const [probeCommand] = await pg`SELECT op, payload FROM host_commands WHERE id=${probe.commandId}`;
  expect(probeCommand).toEqual({ op: 'volume.juicefs_runtime_recover_probe', payload: { operationId: probe.id } });

  const targetWitness = { operationId: probe.id, incidentId: `target_incident_${suffix}`, previousRootGeneration: 'target_previous_root',
    rootGeneration: 'target_current_root', agentGeneration: 'target_agent', currentRootGeneration: 'target_live_root',
    currentClientGeneration: newClient, clientGeneration: newClient, filesystemUuid, runtimeAbi: 'platinum-juicefs-control-v1' };
  await pg`UPDATE host_commands SET status='done', result=${pg.json(targetWitness)}, finished_at=now() WHERE id=${probe.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [storedProbe] = await pg`SELECT state, result, expected FROM juicefs_volume_operations WHERE id=${probe.id}`;
  expect(storedProbe.state).toBe('succeeded');
  expect(storedProbe.result).toEqual(targetWitness);
  expect(storedProbe.expected).toMatchObject({ operationId: probe.id, source: body, checkpointOperationId: checkpointId, targetHostId, volumeId, volumeGeneration: 7, namespaceFingerprint: fingerprint, filesystemUuid });
  expect(juicefsCompletionEvidence({ id: probe.id, kind: 'runtime_recovery_probe', org_id: orgId, volume_id: volumeId,
    target_volume_id: null, attachment_id: null, snapshot_id: null, expected: storedProbe.expected, payload: { operationId: probe.id },
    command_op: 'volume.juicefs_status', command_status: 'done', result: targetWitness })).toMatchObject({ done: true, commandOp: 'volume.juicefs_runtime_recover_probe', result: targetWitness });

  // A stale witness is retained for audit/status, but a caller can explicitly
  // mint one immutable next generation and bind abort to that fresh result.
  const refreshed = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, probe_refresh_id: `refresh_${suffix}` }) });
  expect(refreshed.status).toBe(202);
  const freshProbe = await refreshed.json() as { id: string; commandId: string };
  expect(freshProbe.id).not.toBe(probe.id);
  const refreshedWitness = { ...targetWitness, operationId: freshProbe.id, currentClientGeneration: refreshedClient, clientGeneration: refreshedClient };
  await pg`UPDATE host_commands SET status='done', result=${pg.json(refreshedWitness)}, finished_at=now() WHERE id=${freshProbe.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [storedFreshProbe] = await pg`SELECT state, expected FROM juicefs_volume_operations WHERE id=${freshProbe.id}`;
  expect(storedFreshProbe).toMatchObject({ state: 'succeeded', expected: { probeRefreshId: `refresh_${suffix}`, probeGeneration: 1 } });

  const aborted = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, probe_operation_id: freshProbe.id }) });
  expect(aborted.status).toBe(202);
  const abort = await aborted.json() as { id: string; commandId: string };
  const abortedReplay = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, probe_operation_id: freshProbe.id }) });
  expect(await abortedReplay.json()).toMatchObject(abort);
  const [abortCommand] = await pg`SELECT op, payload FROM host_commands WHERE id=${abort.commandId}`;
  expect(abortCommand.op).toBe('volume.juicefs_runtime_recover_abort');
  expect(abortCommand.payload).toMatchObject({ operationId: abort.id, volumeId, organizationId: orgId, namespaceFingerprint: fingerprint,
    volumeGeneration: '7', checkpointLeaseId: checkpointId, previousClientGeneration: oldClient, clientGeneration: refreshedClient,
    filesystemUuid, recoveryOperationId: abort.id, recoveryIncidentId: refreshedWitness.incidentId, recoveryLeaseId: leaseId });

  // A pre-private-call failure can be explicitly retried under the SAME abort
  // operation id and immutable host intent; an issued/unknown receipt is not.
  await pg`UPDATE host_commands SET status='failed', finished_at=now() WHERE id=${abort.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [failedAbort] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${abort.id}`;
  expect(failedAbort.state).toBe('failed');
  const retried = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, probe_operation_id: freshProbe.id }) });
  expect(retried.status).toBe(202);
  const retry = await retried.json() as { id: string; commandId: string };
  expect(retry.id).toBe(abort.id); expect(retry.commandId).not.toBe(abort.commandId);
  const [retryCommand] = await pg`SELECT op, payload FROM host_commands WHERE id=${retry.commandId}`;
  expect(retryCommand).toEqual(abortCommand);
  await pg`UPDATE host_commands SET status='done', result=${pg.json({ ...retryCommand.payload, aborted: true })}, finished_at=now() WHERE id=${retry.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const status = await app().request(`/v1/admin/juicefs/filesystem-recovery/runtime-abort/${abort.id}`);
  expect(status.status).toBe(200);
  const response = await status.json() as { operation: { state: string; result: Record<string, unknown> } };
  expect(response.operation.state).toBe('succeeded');
  expect(response.operation.result).toEqual({ ...abortCommand.payload, aborted: true });
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentId}`;
});

dbTest('a second authenticated fenced-v0 host heartbeat makes the singleton manual and blocks abort admission', async () => {
  const incidentA = `intake_a_${suffix}`, incidentB = `intake_b_${suffix}`;
  const rootIncident = (incidentId: string) => ({ incidentId, previousRootGeneration: '10', rootGeneration: '11', agentGeneration: '12',
    quotaRecoveryManifestComplete: true, rootTransportRecoveryManifestComplete: true, gitQuotaRecoveryManifestComplete: true,
    quotaRecoveryCount: 0, rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
    quotaRecoveryDigest: 'a'.repeat(64), rootTransportRecoveryDigest: 'b'.repeat(64), gitQuotaRecoveryDigest: 'c'.repeat(64) });
  const sourceBeat = await hostApp(sourceHostId).request(`/v1/hosts/${sourceHostId}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ juicefsVolumeV: 0, juicefsBootstrapV: 1, juicefsBootstrapConfigFingerprint: bootstrapFingerprint, juicefsRootRecoveryIncident: rootIncident(incidentA) }) });
  expect(sourceBeat.status).toBe(200);
  const targetBeat = await hostApp(targetHostId).request(`/v1/hosts/${targetHostId}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ juicefsVolumeV: 0, juicefsBootstrapV: 1, juicefsBootstrapConfigFingerprint: bootstrapFingerprint, juicefsRootRecoveryIncident: rootIncident(incidentB) }) });
  expect(targetBeat.status).toBe(200);
  const [epoch] = await pg`SELECT state, manual_resolution FROM juicefs_filesystem_recovery_epochs WHERE namespace='development'`;
  expect(epoch).toEqual({ state: 'manual_required', manual_resolution: 'namespace_mutation' });
  const [target] = await pg`SELECT juicefs_volume_v, juicefs_bootstrap_v, juicefs_bootstrap_config_fingerprint FROM hosts WHERE id=${targetHostId}`;
  expect(target).toEqual({ juicefs_volume_v: 0, juicefs_bootstrap_v: 1, juicefs_bootstrap_config_fingerprint: bootstrapFingerprint });
  const blocked = await app().request('/v1/admin/juicefs/filesystem-recovery/runtime-abort/prepare', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ incident_id: incidentA, source_host_id: sourceHostId, lease_id: 'irrelevant', target_host_id: targetHostId, checkpoint_operation_id: `checkpoint_${suffix}` }) });
  expect(blocked.status).toBe(409);
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id=${incidentA}`;
});
