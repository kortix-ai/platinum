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
