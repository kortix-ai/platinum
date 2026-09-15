// POST /v1/admin/juicefs/operations/:id/resolve — the operator escape hatch
// for a JuiceFS lifecycle operation stuck `uncertain` + `manual_required_at`.
//
// Recovery retains its original receipt identity and proves host cleanup.
// CP-only abandonment must never release an unverified attachment lease.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeHost, makeTemplate, makeSandbox } from '../test/factories';
import { clusterRoute } from './cluster';
import type { AuthCtx } from '../auth';
import { reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations } from '../reconciler';
import { resumeJuicefsOperation } from '../juicefsOperationRecovery';

const pg = intPg(2);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const made = { orgs: [] as string[], hosts: [] as string[], tpls: [] as string[], sandboxes: [] as string[] };
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };

beforeAll(async () => {
  if (!DB_READY) return;
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: 'a'.repeat(64) });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${'a'.repeat(64)}, ${'0'.repeat(64)}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
});

async function org(): Promise<string> { const id = await makeOrg(pg); made.orgs.push(id); return id; }
async function host(): Promise<string> {
  const id = await makeHost(pg, { state: 'ready' }); made.hosts.push(id);
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${'0'.repeat(64)}, last_heartbeat = now() WHERE id = ${id}`;
  return id;
}

function call(path: string, opts: { role?: string; body?: unknown } = {}) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: 'org_admin', apiKeyId: null, role: opts.role ?? 'admin' } as AuthCtx);
    await next();
  });
  app.route('/v1/admin', clusterRoute);
  return app.request(`/v1/admin${path}`, {
    method: 'POST',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function juicefsVolume(orgId: string): Promise<string> {
  const volumeId = uniq('vol_resolve');
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, generation, inode_quota, storage_config_fingerprint)
           VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1, 1000, ${'0'.repeat(64)})`;
  return volumeId;
}

async function juicefsAttachment(volumeId: string, sandboxId: string, hostId: string): Promise<string> {
  const attachmentId = uniq('vatt_resolve');
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state, attach_epoch, created_at, attached_at, updated_at)
           VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/resolve', '', 'rw', 'juicefs', 'attached', 1, now(), now(), now())`;
  return attachmentId;
}

async function manualDetachOp(orgId: string, volumeId: string, attachmentId: string, hostId: string, quotaLease?: string): Promise<string> {
  const opId = uniq('jfop_resolve');
  const [attachment] = await pg`SELECT sandbox_id, mount_path, attach_epoch FROM volume_attachments WHERE id = ${attachmentId}`;
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at, expected)
           VALUES (${opId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, ${quotaLease ? 'quiesce' : 'detach'}, ${uniq('idem')}, ${'a'.repeat(64)}, 'uncertain', now(),
             ${pg.json({ attachmentId, sandboxId: attachment.sandbox_id, mountPath: attachment.mount_path, volumeGeneration: 1, attachEpoch: attachment.attach_epoch,
               ...(quotaLease ? { quotaRepairLeaseId: quotaLease } : { reason: 'sandbox_deleted_without_detach' }) })})`;
  return opId;
}

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (DB_READY) {
    await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ANY(${made.orgs})`;
    await pg`DELETE FROM host_commands WHERE host_id = ANY(${made.hosts})`;
    for (const id of made.sandboxes) {
      await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM volumes WHERE org_id = ANY(${made.orgs})`;
    for (const id of made.hosts) await pg`DELETE FROM hosts WHERE id = ${id}`;
    for (const id of made.tpls) await pg`DELETE FROM templates WHERE id = ${id}`;
    for (const id of made.orgs) await cleanupOrg(pg, id);
    await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${'0'.repeat(64)}`;
    await pg.end();
  }
});

describe('POST /v1/admin/juicefs/operations/:id/resolve', () => {
  dbTest('non-admin is refused', async () => {
    const response = await call('/juicefs/operations/jfop_missing/resolve', { role: 'org', body: {} });
    expect(response.status).toBe(403);
  });

  dbTest('unknown operation id is 404', async () => {
    const response = await call('/juicefs/operations/jfop_does_not_exist/resolve', { body: {} });
    expect(response.status).toBe(404);
  });

  dbTest('an operation that is not uncertain/manual-required is refused', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const opId = uniq('jfop_notmanual');
    await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state)
             VALUES (${opId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${uniq('idem')}, ${'b'.repeat(64)}, 'succeeded')`;
    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: {} });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_operation_not_manual');
  });

  dbTest('an unsupported operation kind is refused', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const opId = uniq('jfop_badkind');
    await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at)
             VALUES (${opId}, ${orgId}, ${volumeId}, ${hostId}, 'attach', ${uniq('idem')}, ${'c'.repeat(64)}, 'uncertain', now())`;
    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: {} });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_operation_kind_unsupported');
    // An 'attach' is a ROOT_RECOVERY_WRITER_KIND, so leaving this fixture
    // uncertain would hold the filesystem-wide writer barrier for every later
    // test in this file. The barrier is global by design (one JuiceFS root per
    // namespace), so a fixture must retire its own in-flight writer.
    await pg`DELETE FROM juicefs_volume_operations WHERE id=${opId}`;
  });

  dbTest('an exact failed conservative init retries its original receipt and only its matching status completion reopens quota recovery', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const parentId = uniq('jfop_conservative');
    const incidentId = uniq('incident');
    const leaseId = uniq('lease');
    const commandId = uniq('cmd_conservative');
    const otherHostId = await host();
    const expected = { conservative: true, organizationId: orgId, volumeId, volumeGeneration: 1,
      quotaBytes: 1024 ** 3, inodeQuota: 1000, namespaceFingerprint: '0'.repeat(64), sourceHostId: hostId,
      quotaRepairIncidentId: incidentId, quotaRepairLeaseId: leaseId, previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3' };
    const stageId = `${parentId}-conservative-init`;
    const originalPayload = { operationId: stageId, organizationId: orgId, volumeId, volumeGeneration: 1,
      quotaBytes: 1024 ** 3, inodeQuota: 1000, namespaceFingerprint: '0'.repeat(64), quotaRepairLeaseId: leaseId,
      incidentId, previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3' };
    await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace = 'development'`;
    await pg`INSERT INTO juicefs_filesystem_recovery_epochs
      (namespace,incident_id,source_host_id,lease_id,state,roots_fenced_at,previous_root_generation,root_generation,agent_generation)
      VALUES ('development',${incidentId},${hostId},${leaseId},'repairing',now(),'1','2','3')`;
    await pg`UPDATE volumes SET write_locked=true, juicefs_quota_recovery_state='manual_required', juicefs_quota_recovery_incident_id=${incidentId},
      juicefs_quota_recovery_host_id=${hostId}, juicefs_quota_recovery_lease_id=${leaseId}, juicefs_quota_recovery_operation_id=${parentId},
      juicefs_quota_recovery_started_at=now()
      WHERE id=${volumeId}`;
    await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,host_id,kind,idempotency_key,request_hash,state,manual_required_at,manual_resolution,command_id,expected)
      VALUES (${parentId},${orgId},${volumeId},${hostId},'quota_repair',${uniq('idem')},${'d'.repeat(64)},'uncertain',now(),'namespace_mutation',${commandId},${pg.json(expected)})`;
    await pg`INSERT INTO host_commands (id,host_id,op,payload,status) VALUES (${commandId},${hostId},'volume.juicefs_root_recovery_conservative_init',${pg.json(originalPayload)},'failed')`;
    try {
      await pg`UPDATE volumes SET generation=2 WHERE id=${volumeId}`;
      await expect(resumeJuicefsOperation(parentId)).rejects.toMatchObject({ code: 'juicefs_operation_fence_changed' });
      await pg`UPDATE volumes SET generation=1 WHERE id=${volumeId}`;
      await pg`UPDATE volumes SET size_gb=2 WHERE id=${volumeId}`;
      await expect(resumeJuicefsOperation(parentId)).rejects.toMatchObject({ code: 'juicefs_operation_fence_changed' });
      await pg`UPDATE volumes SET size_gb=1 WHERE id=${volumeId}`;
      await pg`UPDATE volumes SET juicefs_quota_recovery_host_id=${otherHostId} WHERE id=${volumeId}`;
      await expect(resumeJuicefsOperation(parentId)).rejects.toMatchObject({ code: 'juicefs_operation_fence_changed' });
      await pg`UPDATE volumes SET juicefs_quota_recovery_host_id=${hostId} WHERE id=${volumeId}`;
      const recovered = await resumeJuicefsOperation(parentId);
      expect(recovered.replayed).toBe(false);
      const [retry] = await pg`SELECT id,op,payload,status FROM host_commands WHERE id=${recovered.operation.commandId}`;
      expect(retry).toMatchObject({ op: 'volume.juicefs_status', status: 'pending' });
      expect(retry!.payload).toMatchObject({ operationId: stageId, retryConservativeInit: true, resumeManual: true,
        quotaRepairLeaseId: leaseId, incidentId, volumeId, organizationId: orgId });
      await pg`UPDATE host_commands SET status='failed' WHERE id=${retry!.id}`;
      await pg`UPDATE juicefs_volume_operations SET state='uncertain',manual_required_at=now(),manual_resolution='namespace_mutation' WHERE id=${parentId}`;
      const retried = await resumeJuicefsOperation(parentId);
      expect(retried.operation.commandId).not.toBe(retry!.id);
      const [retryAfterLoss] = await pg`SELECT id,op,payload,status FROM host_commands WHERE id=${retried.operation.commandId}`;
      expect(retryAfterLoss).toMatchObject({ op: 'volume.juicefs_status', status: 'pending', payload: { operationId: stageId, retryConservativeInit: true } });
      const receipt = { operationId: stageId, kind: 'root_recovery_conservative_init', commandOp: 'volume.juicefs_root_recovery_conservative_init',
        state: 'succeeded', organizationId: orgId, volumeId, volumeGeneration: '1', namespaceFingerprint: '0'.repeat(64),
        quotaRepairIncidentId: incidentId, quotaRepairLeaseId: leaseId,
        result: { resourceId: volumeId, incidentId, quotaRepairLeaseId: leaseId, initialized: true } };
      await pg`UPDATE juicefs_filesystem_recovery_epochs SET root_generation='9' WHERE namespace='development' AND incident_id=${incidentId}`;
      await pg`UPDATE host_commands SET status='done',result=${pg.json(receipt)} WHERE id=${retryAfterLoss!.id}`;
      await reconcileJuicefsVolumeOperations();
      const [fencedParent] = await pg`SELECT state,manual_resolution FROM juicefs_volume_operations WHERE id=${parentId}`;
      const [fencedVolume] = await pg`SELECT write_locked,juicefs_quota_recovery_state FROM volumes WHERE id=${volumeId}`;
      expect(fencedParent).toMatchObject({ state: 'uncertain', manual_resolution: 'namespace_mutation' });
      expect(fencedVolume).toMatchObject({ write_locked: true, juicefs_quota_recovery_state: 'manual_required' });
      await pg`UPDATE juicefs_filesystem_recovery_epochs SET root_generation='2' WHERE namespace='development' AND incident_id=${incidentId}`;
      await pg`UPDATE host_commands SET status='failed',result=NULL WHERE id=${retryAfterLoss!.id}`;
      const afterEpochRestore = await resumeJuicefsOperation(parentId);
      await pg`UPDATE host_commands SET status='done',result=${pg.json(receipt)} WHERE id=${afterEpochRestore.operation.commandId}`;
      await reconcileJuicefsVolumeOperations();
      const [parent] = await pg`SELECT state,command_id,result FROM juicefs_volume_operations WHERE id=${parentId}`;
      const [volume] = await pg`SELECT write_locked,juicefs_quota_recovery_state FROM volumes WHERE id=${volumeId}`;
      expect(parent).toMatchObject({ state: 'pending', command_id: null, result: { conservativeInit: true, incidentId, quotaRepairLeaseId: leaseId } });
      expect(volume).toMatchObject({ write_locked: true, juicefs_quota_recovery_state: 'quiescing' });
      // The global fence remains manual while this exact parent is resumed.
      // A second root cannot be admitted through this resolve path: only the
      // sealed parent proof below may re-enter its original repair stage.
      await pg`UPDATE juicefs_filesystem_recovery_epochs SET state='manual_required',manual_required_at=now(),manual_resolution='namespace_mutation' WHERE namespace='development' AND incident_id=${incidentId}`;
      const repair = await resumeJuicefsOperation(parentId);
      const [repairCommand] = await pg`SELECT id,payload,status FROM host_commands WHERE id=${repair.operation.commandId}`;
      expect(repairCommand).toMatchObject({ status: 'pending', payload: { operationId: `${parentId}-repair`, quotaRepairIncidentId: incidentId, quotaRepairLeaseId: leaseId } });
      const repairResult = { volumeId, organizationId:orgId, volumeGeneration:1, quotaBytes:1024 ** 3, inodeQuota:1000,
        logicalBytes:0, logicalInodes:0, repaired:true, quotaRepairLeaseId:leaseId, quotaRepairIncidentId:incidentId,
        agentGeneration:'3', previousRootGeneration:'1', rootGeneration:'2' };
      await pg`UPDATE host_commands SET status='done',result=${pg.json(repairResult)} WHERE id=${repairCommand!.id}`;
      await reconcileJuicefsVolumeOperations();
      const [ack] = await pg`SELECT id,payload FROM host_commands WHERE host_id=${hostId} AND op='volume.juicefs_quota_repair_ack' ORDER BY created_at DESC LIMIT 1`;
      expect(ack).toBeDefined();
      await pg`UPDATE host_commands SET status='done',result=${pg.json({ ...repairResult, acknowledged:true })} WHERE id=${ack!.id}`;
      await reconcileJuicefsVolumeOperations();
      const [afterAck] = await pg`SELECT state,command_id,result FROM juicefs_volume_operations WHERE id=${parentId}`;
      expect(afterAck).toMatchObject({ state:'pending', command_id:null,
        result:{ conservativeInit:true, incidentId, quotaRepairLeaseId:leaseId, acknowledged:true } });

    } finally {
      await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE namespace='development' AND incident_id=${incidentId}`;
    }
  });

  dbTest('abandon refuses a detach whose sandbox is still live', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, { hostId });
    made.tpls.push(tplId);
    const sandboxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
    made.sandboxes.push(sandboxId);
    const volumeId = await juicefsVolume(orgId);
    const attachmentId = await juicefsAttachment(volumeId, sandboxId, hostId);
    const opId = await manualDetachOp(orgId, volumeId, attachmentId, hostId);

    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: { action: 'abandon' } });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_host_cleanup_required');

    const [row] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
    expect(row.state).toBe('attached');
    expect(row.detached_at).toBeNull();
  });

  dbTest('abandon cannot clear host residue merely because the sandbox row is deleted', async () => {
    const orgId = await org();
    const hostId = await host();
    const tplId = await makeTemplate(pg, { hostId });
    made.tpls.push(tplId);
    const sandboxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
    made.sandboxes.push(sandboxId);
    await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${sandboxId}`;
    const volumeId = await juicefsVolume(orgId);
    const attachmentId = await juicefsAttachment(volumeId, sandboxId, hostId);
    const opId = await manualDetachOp(orgId, volumeId, attachmentId, hostId);

    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: { action: 'abandon' } });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_host_cleanup_required');

    const [attachmentRow] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
    expect(attachmentRow.state).toBe('attached');
    expect(attachmentRow.detached_at).toBeNull();

    const [opRow] = await pg`SELECT state, result FROM juicefs_volume_operations WHERE id = ${opId}`;
    expect(opRow.state).toBe('uncertain');
    expect(opRow.result).toBeNull();

    // The volume remains protected by its live attachment dependency.
    const [live] = await pg`SELECT count(*)::int AS n FROM volume_attachments
                              WHERE volume_id = ${volumeId} AND driver = 'juicefs' AND detached_at IS NULL`;
    expect(live.n).toBe(1);
  });

  dbTest('abandon on a delete/snapshot_delete kind is refused', async () => {
    const orgId = await org();
    const hostId = await host();
    const volumeId = await juicefsVolume(orgId);
    const opId = uniq('jfop_deletekind');
    await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at)
             VALUES (${opId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${uniq('idem')}, ${'d'.repeat(64)}, 'uncertain', now())`;
    const response = await call(`/juicefs/operations/${opId}/resolve`, { body: { action: 'abandon' } });
    expect(response.status).toBe(409);
    const json = await response.json() as any;
    expect(json.code).toBe('juicefs_host_cleanup_required');
  });
});

async function detachFixture(quotaLease?: string) {
  const orgId = await org(), hostId = await host();
  const templateId = await makeTemplate(pg, { hostId }); made.tpls.push(templateId);
  const sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }); made.sandboxes.push(sandboxId);
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sandboxId}`;
  const volumeId = await juicefsVolume(orgId), attachmentId = await juicefsAttachment(volumeId, sandboxId, hostId);
  const operationId = await manualDetachOp(orgId, volumeId, attachmentId, hostId, quotaLease);
  return { orgId, hostId, sandboxId, volumeId, attachmentId, operationId };
}

async function retainedFailedStartDetachFixture() {
  const f = await detachFixture();
  const commandId = uniq('cmd_retained_status');
  await pg`UPDATE sandboxes SET state = 'failed-start', deleted_at = NULL WHERE id = ${f.sandboxId}`;
  await pg`UPDATE volume_attachments SET state = 'detached', detached_at = now(), operation_command_id = ${commandId} WHERE id = ${f.attachmentId}`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, finished_at, result) VALUES
    (${commandId}, ${f.hostId}, 'volume.juicefs_status', ${pg.json({ kind: 'detach', operationId: f.operationId })}, 'done', now(),
     ${pg.json({ state: 'manual_required', resolution: 'attachment_transport', kind: 'detach', commandOp: 'volume.juicefs_detach', operationId: f.operationId,
       organizationId: f.orgId, volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: 1, namespaceFingerprint: '0'.repeat(64) })})`;
  await pg`UPDATE juicefs_volume_operations SET state = 'failed', command_id = ${commandId}, manual_required_at = now(), manual_resolution = 'attachment_transport' WHERE id = ${f.operationId}`;
  return { ...f, commandId };
}

async function retainedFailedOriginalDetachFixture() {
  const f = await retainedFailedStartDetachFixture();
  await pg`UPDATE host_commands SET op='volume.juicefs_detach', status='failed', finished_at=now(), result=NULL,
    payload=${pg.json({ operationId:f.operationId, organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId,
      sandboxId:f.sandboxId, mountPath:'/mnt/resolve', volumeGeneration:1, attachEpoch:1, namespaceFingerprint:'0'.repeat(64) })}
    WHERE id=${f.commandId}`;
  return f;
}

async function otherFailedStartSandbox(f: { orgId: string; hostId: string }) {
  const templateId = await makeTemplate(pg, { hostId: f.hostId }); made.tpls.push(templateId);
  const sandboxId = await makeSandbox(pg, { orgId: f.orgId, templateId, hostId: f.hostId }, { state: 'failed-start' });
  made.sandboxes.push(sandboxId);
  return sandboxId;
}

async function corruptAttachmentSandboxForFenceTest(attachmentId: string, sandboxId: string) {
  // The production trigger correctly makes this impossible; bypass it only in
  // the disposable integration DB to prove stale completion/replay fails shut.
  const [database] = await pg`SELECT current_database() AS name`;
  if (!/^platinum_test(?:_|$)/.test(database.name)) {
    throw new Error('immutable-attachment corruption test requires a disposable platinum_test database');
  }
  await pg.begin(async tx => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`UPDATE volume_attachments SET sandbox_id=${sandboxId} WHERE id=${attachmentId}`;
  });
}

dbTest('an orphaned sandbox-delete attachment moves through detaching to verified host absence', async () => {
  const f = await detachFixture();
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(202);
  expect((await response.json() as any).operation.id).toBe(f.operationId);
  const [attachment] = await pg`SELECT state, detached_at, operation_command_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detaching', detached_at: null });
  const [command] = await pg`SELECT op, sandbox_id, payload FROM host_commands WHERE id = ${attachment.operation_command_id}`;
  expect(command).toMatchObject({ op: 'volume.juicefs_detach', sandbox_id: null, payload: { operationId: f.operationId, attachmentId: f.attachmentId, attachEpoch: 1 } });
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true,
  })} WHERE id = ${attachment.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [finished] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(finished.state).toBe('detached');
  expect(finished.detached_at).not.toBeNull();
  const repeated = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(repeated.status).toBe(200);
});

dbTest('concurrent manual recovery requests preserve one original host receipt identity', async () => {
  const f = await detachFixture(), originalCommandId = uniq('cmd_original');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES
    (${originalCommandId}, ${f.hostId}, 'volume.juicefs_detach', ${pg.json({ operationId: f.operationId })}, 'retryable')`;
  await pg`UPDATE juicefs_volume_operations SET command_id = ${originalCommandId} WHERE id = ${f.operationId}`;
  await pg`UPDATE volume_attachments SET state = 'detaching', operation_command_id = ${originalCommandId} WHERE id = ${f.attachmentId}`;
  const responses = await Promise.all([1, 2].map(() => call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } })));
  expect(responses.map(r => r.status)).toEqual([202, 202]);
  const commands = await pg`SELECT op, payload, host_id FROM host_commands WHERE host_id = ${f.hostId} AND op = 'volume.juicefs_status'`;
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ host_id: f.hostId, payload: { resumeManual: true, operationId: f.operationId, kind: 'detach',
    organizationId: f.orgId, volumeId: f.volumeId, volumeGeneration: 1, namespaceFingerprint: '0'.repeat(64), attachmentId: f.attachmentId, attachEpoch: 1 } });
  const [count] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id = ${f.volumeId}`;
  expect(count.n).toBe(1);
});

dbTest('operator recovery refuses a newer attachment epoch without changing its command fence', async () => {
  const f = await detachFixture();
  await pg`UPDATE volume_attachments SET attach_epoch = 2 WHERE id = ${f.attachmentId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(409);
  expect((await response.json() as any).code).toBe('juicefs_operation_fence_changed');
  const [attachment] = await pg`SELECT state, attach_epoch, operation_command_id, detached_at FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'attached', attach_epoch: 2, operation_command_id: null, detached_at: null });
  const [commands] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${f.hostId}`;
  expect(commands.n).toBe(0);
});

dbTest('legacy sandbox tombstone does not block exact unfinished detach cleanup or revive its attachment', async () => {
  const f = await detachFixture(), commandId = uniq('cmd_tombstoned_detach');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES
    (${commandId}, ${f.hostId}, 'volume.juicefs_detach', ${pg.json({ operationId: f.operationId })}, 'retryable')`;
  await pg`UPDATE juicefs_volume_operations SET command_id = ${commandId} WHERE id = ${f.operationId}`;
  await pg`UPDATE volume_attachments SET state = 'detached', detached_at = now(), operation_command_id = ${commandId} WHERE id = ${f.attachmentId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(202);
  const [a] = await pg`SELECT state, attach_epoch, detached_at, operation_command_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(a.state).toBe('detached'); expect(a.attach_epoch).toBe(1); expect(a.detached_at).not.toBeNull();
  const [command] = await pg`SELECT op, payload FROM host_commands WHERE id = ${a.operation_command_id}`;
  expect(command).toMatchObject({ op: 'volume.juicefs_status', payload: { resumeManual: true, deletedDetachCleanup: true, operationId: f.operationId } });
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    state: 'succeeded', operationId: f.operationId, kind: 'detach', commandOp: 'volume.juicefs_detach',
    organizationId: f.orgId, volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: 1, result: {
      volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true,
    },
  })} WHERE id = ${a.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op.state).toBe('succeeded');
  const [final] = await pg`SELECT state, attach_epoch FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(final).toMatchObject({ state: 'detached', attach_epoch: 1 });
});

dbTest('failed-start retained detach resumes only its authenticated status receipt without reviving the tombstone', async () => {
  const f = await retainedFailedStartDetachFixture();
  const [before] = await pg`SELECT detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(202);
  const [attachment] = await pg`SELECT state, detached_at, attach_epoch, operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detached', attach_epoch: 1 }); expect(attachment.detached_at).not.toBeNull(); expect(attachment.operation_command_id).not.toBe(f.commandId);
  const [status] = await pg`SELECT op, sandbox_id, payload FROM host_commands WHERE id=${attachment.operation_command_id}`;
  expect(status).toMatchObject({ op: 'volume.juicefs_status', sandbox_id: null, payload: { operationId: f.operationId, kind: 'detach', resumeManual: true, retainedDetachCleanup: true } });
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded', operationId:f.operationId, kind:'detach', commandOp:'volume.juicefs_detach', organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, result:{ volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, attachEpoch:1, detached:true } })} WHERE id=${attachment.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  const [final] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  const [sandbox] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id=${f.sandboxId}`;
  expect(op.state).toBe('succeeded'); expect(final.state).toBe('detached'); expect(final.detached_at).toEqual(before.detached_at);
  expect(sandbox).toMatchObject({ state:'failed-start', deleted_at:null });
});

for (const state of ['manual_required', 'started'] as const) dbTest(`succeeded null-result retained detach reopens only its authenticated ${state} status`, async () => {
  const f = await retainedFailedStartDetachFixture();
  const receipt = { state, ...(state === 'manual_required' ? { resolution:'attachment_transport' } : {}), kind:'detach', commandOp:'volume.juicefs_detach', operationId:f.operationId,
    organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, namespaceFingerprint:'0'.repeat(64) };
  await pg`UPDATE host_commands SET result=${pg.json(receipt)} WHERE id=${f.commandId}`;
  await pg`UPDATE juicefs_volume_operations SET state='succeeded',result=NULL,manual_required_at=NULL WHERE id=${f.operationId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } });
  expect(response.status).toBe(202);
  const [attachment] = await pg`SELECT state,detached_at,operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  const [command] = await pg`SELECT op,payload FROM host_commands WHERE id=${attachment.operation_command_id}`;
  expect(attachment).toMatchObject({ state:'detached' }); expect(attachment.detached_at).not.toBeNull();
  expect(command).toMatchObject({ op:'volume.juicefs_status',payload:{ operationId:f.operationId,resumeManual:true,retainedDetachCleanup:true } });
  if (state === 'started') {
    await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json(receipt)} WHERE id=${attachment.operation_command_id}`;
    await reconcileJuicefsVolumeOperations();
    const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
    const [after] = await pg`SELECT state,detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
    expect(op.state).toBe('uncertain'); expect(after).toMatchObject({ state:'detached',detached_at:attachment.detached_at });
  }
});

dbTest('failed original retained detach recovers only its original status receipt and repeats after a manual status', async () => {
  const f = await retainedFailedOriginalDetachFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [first] = await pg`SELECT operation_command_id,detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  const [firstCommand] = await pg`SELECT op,payload FROM host_commands WHERE id=${first.operation_command_id}`;
  expect(firstCommand).toMatchObject({ op:'volume.juicefs_status', payload:{ operationId:f.operationId,resumeManual:true,retainedDetachCleanup:true } });
  expect(first.operation_command_id).not.toBe(f.commandId);
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'manual_required',resolution:'attachment_transport',kind:'detach',commandOp:'volume.juicefs_detach',operationId:f.operationId,organizationId:f.orgId,volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,namespaceFingerprint:'0'.repeat(64) })} WHERE id=${first.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [second] = await pg`SELECT operation_command_id,detached_at,state FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(second).toMatchObject({ state:'detached',detached_at:first.detached_at }); expect(second.operation_command_id).not.toBe(first.operation_command_id);
});

dbTest('retained detach permits only its immutable tombstone when the volume is deleted', async () => {
  const f = await retainedFailedStartDetachFixture();
  await pg`UPDATE volumes SET deleted_at=now() WHERE id=${f.volumeId}`;
  const [volumeBefore] = await pg`SELECT deleted_at FROM volumes WHERE id=${f.volumeId}`;
  const [before] = await pg`SELECT detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [attachment] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded',operationId:f.operationId,kind:'detach',commandOp:'volume.juicefs_detach',organizationId:f.orgId,volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,result:{ volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,attachEpoch:1,detached:true } })} WHERE id=${attachment.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  const [volumeAfter] = await pg`SELECT deleted_at FROM volumes WHERE id=${f.volumeId}`;
  const [after] = await pg`SELECT state,detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(op.state).toBe('succeeded'); expect(volumeAfter.deleted_at).toEqual(volumeBefore.deleted_at);
  expect(after).toMatchObject({ state:'detached',detached_at:before.detached_at });
});

dbTest('historical tombstoned delete proves only its original failed command and preserves the tombstone', async () => {
  const orgId = await org(), hostId = await host(), volumeId = await juicefsVolume(orgId), opId = uniq('jfop_historical_delete'), commandId = uniq('cmd_historical_delete');
  await pg`UPDATE volumes SET state='deleted',deleted_at=now(),deletion_started_at=now(),deletion_completed_at=now(),deletion_error='old failure' WHERE id=${volumeId}`;
  const [before] = await pg`SELECT state,deleted_at,deletion_started_at,deletion_completed_at,deletion_error FROM volumes WHERE id=${volumeId}`;
  const payload = { operationId: opId, organizationId: orgId, volumeId, namespaceFingerprint: '0'.repeat(64), volumeGeneration: 1, quotaBytes: 2147483648, inodeQuota: 50000, deleteLeaseId: opId };
  await pg`INSERT INTO host_commands (id,host_id,op,status,payload,error_message) VALUES (${commandId},${hostId},'volume.juicefs_delete','failed',${pg.json(payload)},'lost response')`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,host_id,command_id,kind,idempotency_key,request_hash,state,expected)
           VALUES (${opId},${orgId},${volumeId},${hostId},${commandId},'delete',${uniq('idem')},${'e'.repeat(64)},'failed',${pg.json({ volumeId, priorState:'available', volumeGeneration:1 })})`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [dispatched] = await pg`SELECT command_id,state FROM juicefs_volume_operations WHERE id=${opId}`;
  const [proof] = await pg`SELECT op,payload FROM host_commands WHERE id=${dispatched.command_id}`;
  expect(proof).toMatchObject({ op:'volume.juicefs_status', payload:{ operationId:opId,resumeManual:true,historicalTombstoneProof:true } });
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded',kind:'delete',commandOp:'volume.juicefs_delete',operationId:opId,organizationId:orgId,volumeId,volumeGeneration:1,namespaceFingerprint:'0'.repeat(64),result:{ volumeId,volumeGeneration:1,deleted:true } })} WHERE id=${dispatched.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${opId}`;
  const [after] = await pg`SELECT state,deleted_at,deletion_started_at,deletion_completed_at,deletion_error FROM volumes WHERE id=${volumeId}`;
  expect(operation.state).toBe('succeeded'); expect(after).toEqual(before);
});

dbTest('historical tombstoned delete accepts its exact minimal status receipt and can retry a fenced proof', async () => {
  const orgId = await org(), hostId = await host(), volumeId = await juicefsVolume(orgId), opId = uniq('jfop_historical_manual'), commandId = uniq('cmd_historical_manual');
  await pg`UPDATE volumes SET state='deleted',deleted_at=now(),deletion_started_at=now(),deletion_completed_at=now(),deletion_error='old failure' WHERE id=${volumeId}`;
  const receipt = { state:'manual_required', resolution:'namespace_mutation', kind:'delete', commandOp:'volume.juicefs_delete', operationId:opId,
    organizationId:orgId, volumeId, volumeGeneration:1, namespaceFingerprint:'0'.repeat(64) };
  // This older status receipt predates the redundant request tuple. Its
  // authenticated result, command host, and operation owner remain exact.
  await pg`INSERT INTO host_commands (id,host_id,op,status,payload,result) VALUES (${commandId},${hostId},'volume.juicefs_status','done',${pg.json({ kind:'delete', operationId:opId })},${pg.json(receipt)})`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,host_id,command_id,kind,idempotency_key,request_hash,state,expected)
           VALUES (${opId},${orgId},${volumeId},${hostId},${commandId},'delete',${uniq('idem')},${'e'.repeat(64)},'failed',${pg.json({ volumeId, priorState:'available', volumeGeneration:1 })})`;
  await pg`UPDATE host_commands SET payload=${pg.json({ kind:'delete', operationId:opId, organizationId:'org_other' })} WHERE id=${commandId}`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(409);
  await pg`UPDATE host_commands SET payload=${pg.json({ kind:'delete', operationId:opId })} WHERE id=${commandId}`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [first] = await pg`SELECT command_id,state FROM juicefs_volume_operations WHERE id=${opId}`;
  const [firstProof] = await pg`SELECT op,payload FROM host_commands WHERE id=${first.command_id}`;
  expect(first).toMatchObject({ state:'dispatched' });
  expect(firstProof).toMatchObject({ op:'volume.juicefs_status', payload:{ operationId:opId, kind:'delete', resumeManual:true, historicalTombstoneProof:true } });
  // A proof can remain manually fenced while a physical attachment clears.
  // The original host receipt may still be `started`: that is a conservative
  // outcome projection, not a new delete authorization.
  // Re-admission must preserve this proof-only selector rather than minting a
  // delete lease or falling into the normal deleting-volume path.
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ ...receipt, state:'started', resolution:undefined })} WHERE id=${first.command_id}`;
  await pg`UPDATE juicefs_volume_operations SET state='uncertain',manual_required_at=now(),manual_resolution='namespace_mutation' WHERE id=${opId}`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [second] = await pg`SELECT command_id,state FROM juicefs_volume_operations WHERE id=${opId}`;
  const [secondProof] = await pg`SELECT op,payload FROM host_commands WHERE id=${second.command_id}`;
  expect(second).toMatchObject({ state:'dispatched' });
  expect(second.command_id).not.toBe(first.command_id);
  expect(secondProof).toMatchObject({ op:'volume.juicefs_status', payload:{ operationId:opId, kind:'delete', resumeManual:true, historicalTombstoneProof:true } });
});

dbTest('historical tombstoned delete cannot finalize after a newer owner appears', async () => {
  const orgId = await org(), hostId = await host(), volumeId = await juicefsVolume(orgId), opId = uniq('jfop_historical_race'), commandId = uniq('cmd_historical_race');
  await pg`UPDATE volumes SET state='deleted',deleted_at=now() WHERE id=${volumeId}`;
  const [before] = await pg`SELECT state,deleted_at,deletion_started_at,deletion_completed_at,deletion_error FROM volumes WHERE id=${volumeId}`;
  const payload = { operationId: opId, organizationId: orgId, volumeId, namespaceFingerprint: '0'.repeat(64), volumeGeneration: 1, quotaBytes: 2147483648, inodeQuota: 50000, deleteLeaseId: opId };
  await pg`INSERT INTO host_commands (id,host_id,op,status,payload) VALUES (${commandId},${hostId},'volume.juicefs_delete','failed',${pg.json(payload)})`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,host_id,command_id,kind,idempotency_key,request_hash,state,expected) VALUES (${opId},${orgId},${volumeId},${hostId},${commandId},'delete',${uniq('idem')},${'2'.repeat(64)},'failed',${pg.json({ volumeId, priorState:'available', volumeGeneration:1 })})`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [dispatched] = await pg`SELECT command_id FROM juicefs_volume_operations WHERE id=${opId}`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,kind,idempotency_key,request_hash,state) VALUES (${uniq('jfop_new_owner')},${orgId},${volumeId},'delete',${uniq('idem')},${'3'.repeat(64)},'pending')`;
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded',kind:'delete',commandOp:'volume.juicefs_delete',operationId:opId,organizationId:orgId,volumeId,volumeGeneration:1,namespaceFingerprint:'0'.repeat(64),result:{ volumeId,volumeGeneration:1,deleted:true } })} WHERE id=${dispatched.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${opId}`;
  const [after] = await pg`SELECT state,deleted_at,deletion_started_at,deletion_completed_at,deletion_error FROM volumes WHERE id=${volumeId}`;
  expect(operation.state).not.toBe('succeeded'); expect(after).toEqual(before);
});

dbTest('historical tombstoned delete lost response reissues the same proof tuple', async () => {
  const orgId = await org(), hostId = await host(), volumeId = await juicefsVolume(orgId), opId = uniq('jfop_historical_replay'), commandId = uniq('cmd_historical_replay');
  await pg`UPDATE volumes SET state='deleted',deleted_at=now() WHERE id=${volumeId}`;
  const [before] = await pg`SELECT state,deleted_at,deletion_started_at,deletion_completed_at,deletion_error FROM volumes WHERE id=${volumeId}`;
  const payload = { operationId: opId, organizationId: orgId, volumeId, namespaceFingerprint: '0'.repeat(64), volumeGeneration: 1, quotaBytes: 2147483648, inodeQuota: 50000, deleteLeaseId: opId };
  await pg`INSERT INTO host_commands (id,host_id,op,status,payload) VALUES (${commandId},${hostId},'volume.juicefs_delete','failed',${pg.json(payload)})`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,host_id,command_id,kind,idempotency_key,request_hash,state,expected) VALUES (${opId},${orgId},${volumeId},${hostId},${commandId},'delete',${uniq('idem')},${'4'.repeat(64)},'failed',${pg.json({ volumeId, priorState:'available', volumeGeneration:1 })})`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [first] = await pg`SELECT command_id FROM juicefs_volume_operations WHERE id=${opId}`;
  await pg`UPDATE host_commands SET status='timeout' WHERE id=${first.command_id}`;
  await pg`UPDATE juicefs_volume_operations SET state='uncertain',updated_at=now()-interval '20 seconds' WHERE id=${opId}`;
  await replayUncertainJuicefsOperations();
  const [replayed] = await pg`SELECT command_id FROM juicefs_volume_operations WHERE id=${opId}`;
  const [proof] = await pg`SELECT op,payload FROM host_commands WHERE id=${replayed.command_id}`;
  expect(proof).toMatchObject({ op:'volume.juicefs_status', payload:{ operationId:opId,kind:'delete',resumeManual:true,historicalTombstoneProof:true,organizationId:orgId,volumeId,volumeGeneration:1,namespaceFingerprint:'0'.repeat(64) } });
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded',kind:'delete',commandOp:'volume.juicefs_delete',operationId:opId,organizationId:orgId,volumeId,volumeGeneration:1,namespaceFingerprint:'0'.repeat(64),result:{ volumeId,volumeGeneration:1,deleted:true } })} WHERE id=${replayed.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${opId}`;
  const [after] = await pg`SELECT state,deleted_at,deletion_started_at,deletion_completed_at,deletion_error FROM volumes WHERE id=${volumeId}`;
  expect(operation.state).toBe('succeeded'); expect(after).toEqual(before);
});

for (const changed of ['host', 'org', 'namespace', 'owner'] as const) dbTest(`historical tombstoned delete refuses changed ${changed}`, async () => {
  const orgId = await org(), hostId = await host(), volumeId = await juicefsVolume(orgId), opId = uniq('jfop_historical_negative'), commandId = uniq('cmd_historical_negative');
  await pg`UPDATE volumes SET state='deleted',deleted_at=now() WHERE id=${volumeId}`;
  const payload = { operationId: opId, organizationId: orgId, volumeId, namespaceFingerprint: '0'.repeat(64), volumeGeneration: 1, quotaBytes: 2147483648, inodeQuota: 50000, deleteLeaseId: opId };
  await pg`INSERT INTO host_commands (id,host_id,op,status,payload) VALUES (${commandId},${hostId},'volume.juicefs_delete','failed',${pg.json(payload)})`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,host_id,command_id,kind,idempotency_key,request_hash,state,expected) VALUES (${opId},${orgId},${volumeId},${hostId},${commandId},'delete',${uniq('idem')},${'f'.repeat(64)},'failed',${pg.json({ volumeId, priorState:'available', volumeGeneration:1 })})`;
  if (changed === 'host') await pg`UPDATE host_commands SET host_id=${await host()} WHERE id=${commandId}`;
  if (changed === 'org') await pg`UPDATE host_commands SET payload=${pg.json({ ...payload, organizationId:'org_other' })} WHERE id=${commandId}`;
  if (changed === 'namespace') await pg`UPDATE host_commands SET payload=${pg.json({ ...payload, namespaceFingerprint:'f'.repeat(64) })} WHERE id=${commandId}`;
  if (changed === 'owner') await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,kind,idempotency_key,request_hash,state) VALUES (${uniq('jfop_owner')},${orgId},${volumeId},'delete',${uniq('idem')},${'1'.repeat(64)},'pending')`;
  expect((await call(`/juicefs/operations/${opId}/resolve`, { body:{ action:'resume' } })).status).toBe(409);
  const [op] = await pg`SELECT state,command_id FROM juicefs_volume_operations WHERE id=${opId}`;
  expect(op).toMatchObject({ state:'failed',command_id:commandId });
});

dbTest('contradictory retained detach success never terminalizes its tombstone', async () => {
  const f = await retainedFailedStartDetachFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [before] = await pg`SELECT operation_command_id,detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded',operationId:f.operationId,kind:'detach',commandOp:'volume.juicefs_detach',organizationId:f.orgId,volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,result:{ volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,attachEpoch:1,detached:false } })} WHERE id=${before.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  const [after] = await pg`SELECT state,detached_at,operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(op.state).not.toBe('succeeded'); expect(after).toMatchObject({ state:'detached',detached_at:before.detached_at,operation_command_id:before.operation_command_id });
});

for (const changed of ['host', 'epoch', 'mount pointer', 'lease', 'checkpoint lease'] as const) dbTest(`failed-start retained detach refuses changed ${changed}`, async () => {
  const f = await retainedFailedStartDetachFixture();
  if (changed === 'host') await pg`UPDATE volume_attachments SET host_id=${await host()} WHERE id=${f.attachmentId}`;
  if (changed === 'epoch') await pg`UPDATE volume_attachments SET attach_epoch=2 WHERE id=${f.attachmentId}`;
  if (changed === 'mount pointer') await pg`UPDATE volume_attachments SET mount_path='/mnt/other' WHERE id=${f.attachmentId}`;
  if (changed === 'lease') await pg`UPDATE volume_attachments SET quota_repair_lease_id=${uniq('lease')} WHERE id=${f.attachmentId}`;
  if (changed === 'checkpoint lease') await pg`UPDATE volume_attachments SET checkpoint_lease_id=${uniq('checkpoint')} WHERE id=${f.attachmentId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(409);
  const [op] = await pg`SELECT state, command_id FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  const [attachment] = await pg`SELECT state, detached_at, operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(op).toMatchObject({ state: 'failed', command_id: f.commandId }); expect(attachment.state).toBe('detached'); expect(attachment.detached_at).not.toBeNull(); expect(attachment.operation_command_id).toBe(f.commandId);
});

dbTest('authenticated failed legacy receipt cannot reopen a still-attached attachment', async () => {
  const f = await retainedFailedStartDetachFixture();
  await pg`UPDATE volume_attachments SET state='attached',detached_at=NULL WHERE id=${f.attachmentId}`;
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(409);
  const [op] = await pg`SELECT state,command_id FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  expect(op).toMatchObject({ state:'failed',command_id:f.commandId });
});

dbTest('failed-start retained detach refuses wrong authenticated namespace and changed command owner', async () => {
  const f = await retainedFailedStartDetachFixture();
  await pg`UPDATE host_commands SET result=${pg.json({ state:'manual_required', resolution:'attachment_transport', kind:'detach', commandOp:'volume.juicefs_detach', operationId:f.operationId, organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, namespaceFingerprint:'f'.repeat(64) })} WHERE id=${f.commandId}`;
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(409);
  await pg`UPDATE host_commands SET result=${pg.json({ state:'manual_required', resolution:'attachment_transport', kind:'detach', commandOp:'volume.juicefs_detach', operationId:f.operationId, organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, namespaceFingerprint:'0'.repeat(64) })} WHERE id=${f.commandId}`;
  const other = uniq('cmd_other');
  await pg`INSERT INTO host_commands (id,host_id,op,payload,status) VALUES (${other},${f.hostId},'volume.juicefs_status',${pg.json({kind:'detach',operationId:f.operationId})},'retryable')`;
  await pg`UPDATE volume_attachments SET operation_command_id=${other} WHERE id=${f.attachmentId}`;
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(409);
});

dbTest('failed retained-detach status receipt never restores the tombstoned attachment', async () => {
  const f = await retainedFailedStartDetachFixture();
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(202);
  const [attachment] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'failed', operationId:f.operationId, kind:'detach', commandOp:'volume.juicefs_detach', organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, attachEpoch:1, namespaceFingerprint:'0'.repeat(64) })} WHERE id=${attachment.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  const [final] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(op.state).toBe('failed'); expect(final.state).toBe('detached'); expect(final.detached_at).not.toBeNull();
});

dbTest('retained detach carries its exact marker through a second manual resume', async () => {
  const f = await retainedFailedStartDetachFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } })).status).toBe(202);
  const [first] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'manual_required', resolution:'attachment_transport', kind:'detach', commandOp:'volume.juicefs_detach', operationId:f.operationId, organizationId:f.orgId, volumeId:f.volumeId, attachmentId:f.attachmentId, volumeGeneration:1, namespaceFingerprint:'0'.repeat(64) })} WHERE id=${first.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } })).status).toBe(202);
  const [second] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  const [payload] = await pg`SELECT payload FROM host_commands WHERE id=${second.operation_command_id}`;
  expect(second.operation_command_id).not.toBe(first.operation_command_id);
  expect(payload.payload).toMatchObject({ operationId:f.operationId, retainedDetachCleanup:true, resumeManual:true, organizationId:f.orgId, volumeId:f.volumeId, volumeGeneration:1, namespaceFingerprint:'0'.repeat(64), attachmentId:f.attachmentId, attachEpoch:1 });
});

dbTest('automatic lost-response replay retains the failed-start detached marker', async () => {
  const f = await retainedFailedStartDetachFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [first] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  await pg`UPDATE juicefs_volume_operations SET state='uncertain',manual_required_at=NULL,updated_at=now()-interval '1 minute' WHERE id=${f.operationId}`;
  await replayUncertainJuicefsOperations();
  const [attachment] = await pg`SELECT state,detached_at,operation_command_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  const [status] = await pg`SELECT payload FROM host_commands WHERE id=${attachment.operation_command_id}`;
  expect(attachment.state).toBe('detached'); expect(attachment.detached_at).not.toBeNull(); expect(attachment.operation_command_id).not.toBe(first.operation_command_id);
  expect(status.payload).toMatchObject({ operationId:f.operationId, retainedDetachCleanup:true, resumeManual:true, organizationId:f.orgId, volumeId:f.volumeId, volumeGeneration:1, namespaceFingerprint:'0'.repeat(64), attachmentId:f.attachmentId, attachEpoch:1 });
});

dbTest('retained replay refuses a same-org different failed-start sandbox and preserves its old receipt fence', async () => {
  const f = await retainedFailedStartDetachFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [before] = await pg`SELECT operation_command_id,detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  await corruptAttachmentSandboxForFenceTest(f.attachmentId, await otherFailedStartSandbox(f));
  await pg`UPDATE juicefs_volume_operations SET state='uncertain',manual_required_at=NULL,updated_at=now()-interval '1 minute' WHERE id=${f.operationId}`;
  await replayUncertainJuicefsOperations();
  const [after] = await pg`SELECT operation_command_id,detached_at,state FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(after).toMatchObject({ operation_command_id:before.operation_command_id,state:'detached',detached_at:before.detached_at });
});

for (const changed of ['sandbox', 'generation', 'namespace', 'snapshotting'] as const) dbTest(`retained completion refuses changed current ${changed} and preserves tombstone`, async () => {
  const f = await retainedFailedStartDetachFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body:{ action:'resume' } })).status).toBe(202);
  const [before] = await pg`SELECT operation_command_id,detached_at FROM volume_attachments WHERE id=${f.attachmentId}`;
  if (changed === 'sandbox') await corruptAttachmentSandboxForFenceTest(f.attachmentId, await otherFailedStartSandbox(f));
  if (changed === 'generation') await pg`UPDATE volumes SET generation=2 WHERE id=${f.volumeId}`;
  if (changed === 'namespace') await pg`UPDATE volumes SET storage_config_fingerprint=${'f'.repeat(64)} WHERE id=${f.volumeId}`;
  if (changed === 'snapshotting') await pg`UPDATE volumes SET snapshotting_at=now() WHERE id=${f.volumeId}`;
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ state:'succeeded',operationId:f.operationId,kind:'detach',commandOp:'volume.juicefs_detach',organizationId:f.orgId,volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,attachEpoch:1,namespaceFingerprint:'0'.repeat(64),result:{ volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,attachEpoch:1,detached:true } })} WHERE id=${before.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  const [after] = await pg`SELECT operation_command_id,detached_at,state FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(op.state).not.toBe('succeeded'); expect(after).toMatchObject({ operation_command_id:before.operation_command_id,state:'detached',detached_at:before.detached_at });
});

dbTest('automatic status replay retains a deleted detach projection instead of silently stranding it', async () => {
  const f = await detachFixture(), commandId = uniq('cmd_tombstoned_auto');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES
    (${commandId}, ${f.hostId}, 'volume.juicefs_status', ${pg.json({ operationId: f.operationId, kind: 'detach' })}, 'done')`;
  await pg`UPDATE juicefs_volume_operations SET command_id = ${commandId}, manual_required_at = NULL, updated_at = now() - interval '1 minute' WHERE id = ${f.operationId}`;
  await pg`UPDATE volume_attachments SET state = 'detached', detached_at = now(), operation_command_id = ${commandId} WHERE id = ${f.attachmentId}`;
  await replayUncertainJuicefsOperations();
  const [a] = await pg`SELECT state, attach_epoch, operation_command_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(a).toMatchObject({ state: 'detached', attach_epoch: 1 }); expect(a.operation_command_id).not.toBe(commandId);
  const [command] = await pg`SELECT op, payload FROM host_commands WHERE id = ${a.operation_command_id}`;
  expect(command).toMatchObject({ op: 'volume.juicefs_status', payload: { operationId: f.operationId, deletedDetachCleanup: true } });
  expect(command.payload.resumeManual).toBeUndefined();
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    state: 'succeeded', operationId: f.operationId, kind: 'detach', commandOp: 'volume.juicefs_detach',
    organizationId: f.orgId, volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: 1,
    result: { volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true },
  })} WHERE id = ${a.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op.state).toBe('succeeded');
});

for (const changed of ['live guest', 'new epoch', 'repair lease', 'missing receipt']) dbTest(`legacy detached cleanup refuses ${changed}`, async () => {
  const f = await detachFixture(), commandId = uniq('cmd_tombstone_refusal');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES
    (${commandId}, ${f.hostId}, 'volume.juicefs_detach', ${pg.json({ operationId: f.operationId })}, 'retryable')`;
  await pg`UPDATE juicefs_volume_operations SET command_id = ${commandId} WHERE id = ${f.operationId}`;
  await pg`UPDATE volume_attachments SET state = 'detached', detached_at = now(), operation_command_id = ${commandId} WHERE id = ${f.attachmentId}`;
  if (changed === 'live guest') await pg`UPDATE sandboxes SET state = 'running', deleted_at = NULL WHERE id = ${f.sandboxId}`;
  if (changed === 'new epoch') await pg`UPDATE volume_attachments SET attach_epoch = 2 WHERE id = ${f.attachmentId}`;
  if (changed === 'repair lease') await pg`UPDATE volume_attachments SET quota_repair_lease_id = 'jfq_other' WHERE id = ${f.attachmentId}`;
  if (changed === 'missing receipt') await pg`UPDATE juicefs_volume_operations SET command_id = NULL WHERE id = ${f.operationId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(409);
  const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${f.hostId} AND op = 'volume.juicefs_status'`;
  expect(count.n).toBe(0);
});

dbTest('operator recovery can reconstruct a legacy expired detach that the old CP marked failed', async () => {
  const f = await detachFixture(), commandId = uniq('cmd_legacy_expired');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, error_message) VALUES
    (${commandId}, ${f.hostId}, 'volume.juicefs_detach', ${pg.json({ operationId: f.operationId })}, 'failed',
      ' [reconcile: in_progress past visibility_timeout, host-agent crash?]')`;
  await pg`UPDATE juicefs_volume_operations SET state = 'failed', command_id = ${commandId}, manual_required_at = NULL WHERE id = ${f.operationId}`;
  await pg`UPDATE volume_attachments SET operation_command_id = ${commandId} WHERE id = ${f.attachmentId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(202);
  const [attachment] = await pg`SELECT state, operation_command_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment.state).toBe('detaching');
  const [command] = await pg`SELECT op, payload FROM host_commands WHERE id = ${attachment.operation_command_id}`;
  expect(command).toMatchObject({ op: 'volume.juicefs_status', payload: { operationId: f.operationId, resumeManual: true } });
});

for (const changed of ['none', 'host failure', 'wrong receipt', 'new lease', 'new epoch']) dbTest(`original quota quiesce recovery checks ${changed}`, async () => {
  const lease = uniq('jfq'), f = await detachFixture(lease), commandId = uniq('cmd_old_quota');
  await pg`UPDATE sandboxes SET state = 'failed-start', deleted_at = NULL WHERE id = ${f.sandboxId}`;
  await pg`UPDATE volumes SET write_locked = true, juicefs_quota_recovery_incident_id = 'prior_incident',
    juicefs_quota_recovery_lease_id = ${lease}, juicefs_quota_recovery_state = 'manual_required',
    juicefs_quota_recovery_host_id = ${f.hostId}, juicefs_quota_recovery_operation_id = ${f.operationId},
    juicefs_quota_recovery_started_at = now() WHERE id = ${f.volumeId}`;
  const receipt = { state: changed === 'host failure' ? 'failed' : 'manual_required', operationId: changed === 'wrong receipt' ? 'jfop_other' : f.operationId,
    organizationId: f.orgId, volumeId: f.volumeId, attachmentId: f.attachmentId, volumeGeneration: '1',
    namespaceFingerprint: '0'.repeat(64), kind: 'quiesce', commandOp: 'volume.juicefs_quiesce' };
  await pg`INSERT INTO host_commands (id,host_id,op,payload,status,result) VALUES
    (${commandId},${f.hostId},'volume.juicefs_status',${pg.json({ operationId: f.operationId })},'done',${pg.json(receipt)})`;
  await pg`UPDATE juicefs_volume_operations SET state='failed',command_id=${commandId},manual_required_at=NULL WHERE id=${f.operationId}`;
  await pg`UPDATE volume_attachments SET quota_repair_lease_id=${changed === 'new lease' ? 'jfq_other' : lease},
    operation_command_id=${commandId},attach_epoch=${changed === 'new epoch' ? 2 : 1} WHERE id=${f.attachmentId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'resume' } });
  expect(response.status).toBe(changed === 'none' ? 202 : 409);
  if (changed !== 'none') return;
  const [a] = await pg`SELECT state,operation_command_id,quota_repair_lease_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(a).toMatchObject({ state: 'detaching', quota_repair_lease_id: lease });
  const [command] = await pg`SELECT payload FROM host_commands WHERE id=${a.operation_command_id}`;
  expect(command.payload).toMatchObject({ operationId: f.operationId,kind:'quiesce',resumeManual:true,quotaRepairLeaseId:lease,attachEpoch:1 });
  const [volume] = await pg`SELECT write_locked,juicefs_quota_recovery_lease_id FROM volumes WHERE id=${f.volumeId}`;
  expect(volume).toMatchObject({ write_locked:true,juicefs_quota_recovery_lease_id:lease });
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ ...receipt, state:'succeeded',
    result:{ volumeId:f.volumeId,attachmentId:f.attachmentId,volumeGeneration:1,attachEpoch:1,detached:true,quiesced:true },
  })} WHERE id=${a.operation_command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [completed] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${f.operationId}`;
  expect(completed.state).toBe('succeeded');
  const [after] = await pg`SELECT state,quota_repair_lease_id FROM volume_attachments WHERE id=${f.attachmentId}`;
  expect(after).toMatchObject({ state:'detached',quota_repair_lease_id:lease });
});

/** A delete held because nobody knows whether it applied, with the host's
 * receipt gone for good: the status probe answers "unavailable" every time. */
async function unresolvableDeleteFixture() {
  const orgId = await org(), hostId = await host();
  const volumeId = await juicefsVolume(orgId);
  await pg`UPDATE volumes SET state = 'deleting', deletion_started_at = now() WHERE id = ${volumeId}`;
  const operationId = uniq('jfop_lost_delete'), commandId = uniq('cmd_lost_status');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, error_message, finished_at)
    VALUES (${commandId}, ${hostId}, 'volume.juicefs_status',
      ${pg.json({ kind: 'delete', operationId })}, 'failed', 'JuiceFS operation status is unavailable', now())`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, command_id, attempt,
     expected, manual_required_at, manual_resolution, error)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${hostId}, 'delete', ${operationId}, ${'d'.repeat(64)},
      'uncertain', ${commandId}, 6, ${pg.json({ volumeGeneration: 1 })}, now(), 'namespace_mutation',
      'JuiceFS operation exhausted its bounded retries and requires manual recovery')`;
  return { orgId, hostId, volumeId, operationId, commandId };
}

// THE DEAD END, AND ITS EXIT.
//
// Holding an unknown delete is right -- releasing the volume would re-advertise
// a namespace that may already be destroyed. But when the host's receipt is gone
// for good, resume can only ever probe for it, the probe is ambiguous every
// time, and `abandon` refuses by design. The volume was blocked with no way out
// at all.
dbTest('a delete whose receipt is gone can be replayed by an operator, and only by one', async () => {
  const f = await unresolvableDeleteFixture();

  // `abandon` refuses this shape by design.
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'abandon' } })).status).toBe(409);

  // And `resume` only ever probes for the receipt -- on its OWN fixture, since a
  // resume leaves the operation dispatched and a second call would be a no-op.
  const dead = await unresolvableDeleteFixture();
  expect((await call(`/juicefs/operations/${dead.operationId}/resolve`, { body: { action: 'resume' } })).status).toBe(202);
  const [probed] = await pg`SELECT c.op FROM host_commands c
    JOIN juicefs_volume_operations o ON o.command_id = c.id WHERE o.id = ${dead.operationId}`;
  expect(probed.op, 'resume found something other than another status probe').toBe('volume.juicefs_status');

  // The exit re-runs the delete itself, which converges either way.
  const replay = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'replay_delete' } });
  expect(replay.status).toBe(202);
  const [replayed] = await pg`SELECT c.op, c.payload FROM host_commands c
    JOIN juicefs_volume_operations o ON o.command_id = c.id WHERE o.id = ${f.operationId}`;
  expect(replayed.op).toBe('volume.juicefs_delete');
  // The SAME operation id stays the delete lease, so the host's own admission
  // still binds this to the transaction that authorised the delete.
  expect((replayed.payload as any).deleteLeaseId).toBe(f.operationId);
  expect((replayed.payload as any).volumeId).toBe(f.volumeId);

  // And the volume is still held meanwhile -- a replay is not a release.
  const [vol] = await pg`SELECT state, deleted_at FROM volumes WHERE id = ${f.volumeId}`;
  expect(vol.state).toBe('deleting');
  expect(vol.deleted_at).toBeNull();
});

dbTest('only an admin may replay a delete', async () => {
  const f = await unresolvableDeleteFixture();
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`,
    { role: 'org', body: { action: 'replay_delete' } });
  expect(response.status).toBeGreaterThanOrEqual(400);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands
    WHERE host_id = ${f.hostId} AND op = 'volume.juicefs_delete'`;
  expect(n).toBe(0);
});

// The exit is for deletes. Replaying any other kind would be replaying a
// mutation whose end state is NOT convergent the way a delete's is.
dbTest('replay is refused for a kind that is not a delete', async () => {
  const f = await detachFixture();
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'replay_delete' } });
  expect(response.status).toBe(409);
  expect((await response.json() as any).code).toBe('juicefs_operation_kind_unsupported');
});

// A volume that has moved on is not this operation's to delete again.
dbTest('replay is refused once the volume is no longer mid-delete', async () => {
  const f = await unresolvableDeleteFixture();
  await pg`UPDATE volumes SET state = 'available', deletion_started_at = NULL WHERE id = ${f.volumeId}`;
  const response = await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'replay_delete' } });
  expect(response.status).toBe(409);
  expect((await response.json() as any).code).toBe('juicefs_operation_fence_changed');
});

// THE REPLAY'S OWN FAILURE MUST NOT RELEASE THE VOLUME.
//
// Ordinarily a host-reported `failed` on a delete means "I did not do it", and
// the completion restores the volume to its prior state. That inference does not
// survive a replay: the outcome being unknown is WHY the replay runs, so an
// earlier attempt may already have removed the quota or part of the tree and
// this one fails on the wreckage. Restoring the row would then advertise a
// half-deleted namespace as usable -- exactly what the hold exists to prevent.
dbTest('a replayed delete that fails leaves the volume held, not available', async () => {
  const f = await unresolvableDeleteFixture();
  expect((await call(`/juicefs/operations/${f.operationId}/resolve`, { body: { action: 'replay_delete' } })).status).toBe(202);

  const [replayCmd] = await pg`SELECT c.id, c.payload FROM host_commands c
    JOIN juicefs_volume_operations o ON o.command_id = c.id WHERE o.id = ${f.operationId}`;
  expect((replayCmd.payload as any).operatorReplay).toBe(true);

  // The host fails it -- the quota was already gone, so it cannot finish.
  await pg`UPDATE host_commands SET status = 'failed', finished_at = now(),
    error_message = 'JuiceFS command failed' WHERE id = ${replayCmd.id}`;
  const { reconcileJuicefsVolumeOperations } = await import('../reconciler');
  await reconcileJuicefsVolumeOperations();

  // The volume is still exactly where it was.
  const [vol] = await pg`SELECT state, deleted_at, deletion_started_at, deletion_error FROM volumes WHERE id = ${f.volumeId}`;
  expect(vol.state, 'a failed replay released a possibly half-deleted volume').toBe('deleting');
  expect(vol.deleted_at).toBeNull();
  expect(vol.deletion_started_at).not.toBeNull();

  // And it is back in front of an operator rather than silently terminal.
  const [op] = await pg`SELECT state, manual_required_at, manual_resolution FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op.state).toBe('uncertain');
  expect(op.manual_required_at).not.toBeNull();
  expect(op.manual_resolution).toBe('namespace_mutation');
});

// A delete that was never replayed keeps the ordinary behaviour: a host-proven
// failure does restore the volume, because there it really is proof.
dbTest('an ordinary delete failure still restores the volume', async () => {
  const f = await unresolvableDeleteFixture();
  const ordinary = uniq('cmd_ordinary_delete');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, error_message, finished_at)
    VALUES (${ordinary}, ${f.hostId}, 'volume.juicefs_delete',
      ${pg.json({ operationId: f.operationId, volumeId: f.volumeId, organizationId: f.orgId,
                  volumeGeneration: 1, deleteLeaseId: f.operationId })},
      'failed', 'JuiceFS command failed', now())`;
  await pg`UPDATE juicefs_volume_operations SET state = 'dispatched', command_id = ${ordinary},
    manual_required_at = NULL, manual_resolution = NULL WHERE id = ${f.operationId}`;

  const { reconcileJuicefsVolumeOperations } = await import('../reconciler');
  await reconcileJuicefsVolumeOperations();

  const [vol] = await pg`SELECT state FROM volumes WHERE id = ${f.volumeId}`;
  expect(vol.state).toBe('available');
});
