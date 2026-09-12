// A host-reported sandbox delete must not tombstone a live JuiceFS
// attachment the way it tombstones Local/object-FUSE ones: JuiceFS keeps
// host-side attachment state (the state file, the virtiofsd export, the
// cross-host RW marker) that a sandbox delete never asks the host to clean
// up. Marking the CP row `detached` here would make the CP believe the
// volume is free while the host still holds it live.
//
// This drives the real host completion route (`/commands/complete`) against
// Postgres and asserts:
//   - the JuiceFS attachment row survives the sandbox delete undetached
//     (so DELETE /v1/volumes/:id keeps refusing the volume, not silently
//     permitting a delete whose host residue is still live)
//   - a durable juicefs_volume_operations row is minted for it, already
//     `uncertain` + `manual_required_at` set, so the admin resolve escape
//     hatch has something to act on
//   - a Local attachment on the SAME sandbox is still tombstoned exactly as
//     before (this fix must not touch non-JuiceFS drivers)

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { dispatchDeletedSandboxJuicefsDetaches } from '../juicefsOperationRecovery';
import { reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations } from '../reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let templateId = '';
let hostA = '';
let hostB = '';
let seq = 0;
const sandboxIds: string[] = [];
const volumeIds: string[] = [];
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };

let hostAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
app.route('/', hostsRoute);

const unique = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

async function complete(hostId: string, body: Record<string, unknown>) {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'key_host', role: 'host', hostId, scopes: ['host:*'] };
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function sandbox(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(id);
  return id;
}

async function juicefsAttachment(sandboxId: string, hostId: string, mountPath: string) {
  const volumeId = unique('vol_jfsres');
  const attachmentId = unique('vatt_jfsres');
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, generation, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1, 1000, ${'0'.repeat(64)})`;
  volumeIds.push(volumeId);
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state, attach_epoch,
       created_at, attached_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${mountPath}, '', 'rw', 'juicefs', 'attached', 1,
            now(), now(), now())`;
  return { volumeId, attachmentId };
}

async function localAttachment(sandboxId: string, hostId: string, mountPath: string) {
  const volumeId = unique('vol_jfsres_local');
  const attachmentId = unique('vatt_jfsres_local');
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, size_gb, host_id, backing_path, state, attached_to)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'local', 'local', 1, ${hostId},
            ${`/var/platinum/data/volumes/${volumeId}.ext4`}, 'attached', ${sandboxId})`;
  volumeIds.push(volumeId);
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state,
       created_at, attached_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${mountPath}, '', 'rw', 'local', 'attached',
            now(), now(), now())`;
  return { volumeId, attachmentId };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: 'a'.repeat(64) });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${'a'.repeat(64)}, ${'0'.repeat(64)}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${'0'.repeat(64)}, last_heartbeat = now() WHERE id IN (${hostA}, ${hostB})`;
  templateId = await makeTemplate(pg, { hostId: hostA });
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  for (const sandboxId of sandboxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  }
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  for (const sandboxId of sandboxIds) await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${'0'.repeat(64)}`;
  await pg.end();
});

dbTest('sandbox delete leaves a live JuiceFS attachment undetached and mints a manual-required detach operation, while a Local attachment on the same sandbox still tombstones', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId: jfsVolumeId, attachmentId: jfsAttachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/jfs-residue');
  const { attachmentId: localAttachmentId } = await localAttachment(sandboxId, hostA, '/mnt/local-residue');
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.delete', status: 'in_progress', createdAt: new Date(),
  });

  const response = await complete(hostA, {
    commandId,
    status: 'done',
    result: {},
    sandboxStateUpdate: { sandboxId, state: 'deleted' },
  });
  expect(response.status).toBe(200);

  const [jfsRow] = await pg!`
    SELECT state, detached_at FROM volume_attachments WHERE id = ${jfsAttachmentId}`;
  expect(jfsRow.detached_at).toBeNull();
  expect(jfsRow.state).toBe('attached');

  const [localRow] = await pg!`
    SELECT state, detached_at FROM volume_attachments WHERE id = ${localAttachmentId}`;
  expect(localRow.detached_at).not.toBeNull();
  expect(localRow.state).toBe('detached');

  const [op] = await pg!`
    SELECT kind, state, manual_required_at, attachment_id, volume_id, org_id
      FROM juicefs_volume_operations
     WHERE attachment_id = ${jfsAttachmentId}`;
  expect(op).toBeDefined();
  expect(op.kind).toBe('detach');
  expect(op.state).toBe('uncertain');
  expect(op.manual_required_at).not.toBeNull();
  expect(op.volume_id).toBe(jfsVolumeId);
  expect(op.org_id).toBe(orgId);

  // Idempotent: a duplicate host report for the same delete must not mint a
  // second stranded operation for the same attachment.
  const commandId2 = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.delete', status: 'in_progress', createdAt: new Date(),
  });
  await complete(hostA, { commandId: commandId2, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } });
  const ops = await pg!`SELECT id FROM juicefs_volume_operations WHERE attachment_id = ${jfsAttachmentId}`;
  expect(ops.length).toBe(1);
});

dbTest('sandbox-delete residue is automatically dispatched but remains live until a host absence receipt', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/auto-residue');
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  expect((await complete(hostA, { commandId, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } })).status).toBe(200);
  await dispatchDeletedSandboxJuicefsDetaches();
  const [operation] = await pg!`SELECT id, state, command_id FROM juicefs_volume_operations WHERE attachment_id = ${attachmentId}`;
  expect(operation.state).toBe('dispatched');
  const [attachment] = await pg!`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detaching', detached_at: null });
  const [command] = await pg!`SELECT op, sandbox_id FROM host_commands WHERE id = ${operation.command_id}`;
  expect(command).toMatchObject({ op: 'volume.juicefs_detach', sandbox_id: null });
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg!.json({
    volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true,
  })} WHERE id = ${operation.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [done] = await pg!`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
  expect(done.state).toBe('detached');
  expect(done.detached_at).not.toBeNull();
});

dbTest('a migrated sandbox deletion cleans only its historical detached JuiceFS export on the recorded old host', async () => {
  const sandboxId = await sandbox(hostA);
  // The CP projection moved to hostA at epoch 2, while the only succeeded
  // physical attach receipt remains on hostB at epoch 1.
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/historical-residue');
  const attachOperationId = unique('jfop_historical_attach');
  await pg!`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, completed_at)
    VALUES (${attachOperationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostB}, 'attach', ${attachOperationId}, ${'b'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1, attachmentId, sandboxId, mountPath: '/mnt/historical-residue' })}, 'succeeded', now())`;
  await pg!`UPDATE volume_attachments SET state = 'detached', attach_epoch = 2, detached_at = now() - interval '1 minute' WHERE id = ${attachmentId}`;
  const deleteCommand = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId })} WHERE id = ${deleteCommand}`;
  expect((await complete(hostA, { commandId: deleteCommand, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } })).status).toBe(200);
  const [before] = await pg!`SELECT detached_at FROM volume_attachments WHERE id = ${attachmentId}`;

  await dispatchDeletedSandboxJuicefsDetaches();
  const [operation] = await pg!`SELECT id, state, command_id, host_id, expected FROM juicefs_volume_operations
    WHERE attachment_id = ${attachmentId} AND kind = 'detach'`;
  expect(operation).toMatchObject({ state: 'dispatched', host_id: hostB });
  expect(operation.expected).toMatchObject({ reason: 'sandbox_deleted_historical_attachment', attachEpoch: 1, projectionAttachEpoch: 2, cleanupHostId: hostB, projectionHostId: hostA, historicalAttachOperationId: attachOperationId,
    sandboxDeleteCommandId: deleteCommand });
  const [command] = await pg!`SELECT host_id, op, sandbox_id, payload FROM host_commands WHERE id = ${operation.command_id}`;
  expect(command).toMatchObject({ host_id: hostB, op: 'volume.juicefs_detach', sandbox_id: null });
  expect(command.payload).toMatchObject({ operationId: operation.id, operatorRecovery: true, historicalDeletedSandboxCleanup: true,
    organizationId: orgId, volumeId, attachmentId, attachEpoch: 1, projectionAttachEpoch: 2, cleanupHostId: hostB, projectionHostId: hostA, volumeGeneration: 1 });
  const wrongHostCommands = await pg!`SELECT id FROM host_commands WHERE host_id = ${hostA} AND op = 'volume.juicefs_detach' AND payload->>'attachmentId' = ${attachmentId}`;
  expect(wrongHostCommands).toHaveLength(0);

  await pg!`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg!.json({
    volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true,
  })} WHERE id = ${operation.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [after] = await pg!`SELECT state, host_id, detached_at, operation_command_id FROM volume_attachments WHERE id = ${attachmentId}`;
  expect(after).toMatchObject({ state: 'detached', host_id: hostA, detached_at: before.detached_at, operation_command_id: operation.command_id });
  const [finished] = await pg!`SELECT state FROM juicefs_volume_operations WHERE id = ${operation.id}`;
  expect(finished.state).toBe('succeeded');
});

dbTest('historical cleanup refuses an attach lineage whose mount tuple changed', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostB, '/mnt/historical-lineage');
  const attachOperationId = unique('jfop_wrong_historical_attach');
  await pg!`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, completed_at)
    VALUES (${attachOperationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostB}, 'attach', ${attachOperationId}, ${'c'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1, attachmentId, sandboxId, mountPath: '/mnt/not-the-recorded-mount' })}, 'succeeded', now())`;
  await pg!`UPDATE volume_attachments SET state = 'detached', attach_epoch = 2, detached_at = now() - interval '1 minute' WHERE id = ${attachmentId}`;
  const deleteCommand = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId })} WHERE id = ${deleteCommand}`;
  expect((await complete(hostA, { commandId: deleteCommand, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } })).status).toBe(200);
  await dispatchDeletedSandboxJuicefsDetaches();
  const operations = await pg!`SELECT id FROM juicefs_volume_operations WHERE attachment_id = ${attachmentId} AND kind = 'detach'`;
  expect(operations).toHaveLength(0);
  const oldHostCommands = await pg!`SELECT id FROM host_commands WHERE host_id = ${hostB} AND op = 'volume.juicefs_detach' AND payload->>'attachmentId' = ${attachmentId}`;
  expect(oldHostCommands).toHaveLength(0);
});

dbTest('historical cross-host cleanup replays a lost detach response as its exact status proof', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/historical-lost-response');
  const attachOperationId = unique('jfop_historical_lost_attach');
  await pg!`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, completed_at)
    VALUES (${attachOperationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostB}, 'attach', ${attachOperationId}, ${'d'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1, attachmentId, sandboxId, mountPath: '/mnt/historical-lost-response' })}, 'succeeded', now())`;
  await pg!`UPDATE volume_attachments SET state = 'detached', attach_epoch = 2, detached_at = now() - interval '1 minute' WHERE id = ${attachmentId}`;
  const deleteCommand = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId })} WHERE id = ${deleteCommand}`;
  await complete(hostA, { commandId: deleteCommand, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } });
  await dispatchDeletedSandboxJuicefsDetaches();
  const [initial] = await pg!`SELECT id, command_id FROM juicefs_volume_operations WHERE attachment_id = ${attachmentId} AND kind = 'detach'`;
  await pg!`UPDATE juicefs_volume_operations SET state = 'uncertain', manual_required_at = NULL, updated_at = now() - interval '20 seconds' WHERE id = ${initial.id}`;
  await replayUncertainJuicefsOperations();
  const [replayed] = await pg!`SELECT command_id, state FROM juicefs_volume_operations WHERE id = ${initial.id}`;
  expect(replayed).toMatchObject({ state: 'dispatched' });
  expect(replayed.command_id).not.toBe(initial.command_id);
  const [status] = await pg!`SELECT op, host_id, payload FROM host_commands WHERE id = ${replayed.command_id}`;
  expect(status).toMatchObject({ op: 'volume.juicefs_status', host_id: hostB });
  expect(status.payload).toMatchObject({ operationId: initial.id, kind: 'detach', resumeManual: true, operatorRecovery: true,
    historicalDeletedSandboxCleanup: true, organizationId: orgId, volumeId, attachmentId, attachEpoch: 1, projectionAttachEpoch: 2, cleanupHostId: hostB, projectionHostId: hostA, volumeGeneration: 1 });
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg!.json({
    state: 'succeeded', operationId: initial.id, kind: 'detach', commandOp: 'volume.juicefs_detach', organizationId: orgId,
    volumeId, attachmentId, volumeGeneration: 1, namespaceFingerprint: '0'.repeat(64),
    result: { volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true },
  })} WHERE id = ${replayed.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [attachment] = await pg!`SELECT state, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detached' });
  expect(attachment.detached_at).not.toBeNull();
  const [finished] = await pg!`SELECT state FROM juicefs_volume_operations WHERE id = ${initial.id}`;
  expect(finished.state).toBe('succeeded');
});

dbTest('historical cleanup refuses a changed CP projection host and epoch while retaining its tombstone', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/historical-changed-projection');
  const operationId = unique('jfop_historical_projection'), commandId = unique('cmd_historical_projection');
  await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sandboxId}`;
  await pg!`UPDATE volume_attachments SET host_id = ${hostB}, state = 'detached', attach_epoch = 3, detached_at = now() - interval '1 minute', operation_command_id = ${commandId} WHERE id = ${attachmentId}`;
  await pg!`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, command_id)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostB}, 'detach', ${operationId}, ${'1'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1, projectionAttachEpoch: 2, attachmentId, sandboxId,
        mountPath: '/mnt/historical-changed-projection', namespaceFingerprint: '0'.repeat(64), reason: 'sandbox_deleted_historical_attachment', cleanupHostId: hostB, projectionHostId: hostA })}, 'dispatched', ${commandId})`;
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, finished_at, result)
    VALUES (${commandId}, ${hostB}, 'volume.juicefs_detach', ${pg!.json({ operationId, operatorRecovery: true, historicalDeletedSandboxCleanup: true,
      organizationId: orgId, volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1, projectionAttachEpoch: 2, cleanupHostId: hostB, projectionHostId: hostA, namespaceFingerprint: '0'.repeat(64) })},
      'done', now(), ${pg!.json({ volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true })})`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg!`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${operationId}`;
  expect(operation.state).toBe('uncertain');
  expect(operation.manual_required_at).not.toBeNull();
  const [attachment] = await pg!`SELECT state, host_id, attach_epoch, detached_at FROM volume_attachments WHERE id = ${attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detached', host_id: hostB, attach_epoch: 3 });
  expect(attachment.detached_at).not.toBeNull();
});

dbTest('an older historical attachment with an existing detach does not starve a later eligible cleanup', async () => {
  const staleSandboxId = await sandbox(hostA);
  const stale = await juicefsAttachment(staleSandboxId, hostB, '/mnt/historical-stale');
  await pg!`UPDATE volume_attachments SET state = 'detached', detached_at = now() - interval '2 hours', updated_at = now() - interval '2 hours' WHERE id = ${stale.attachmentId}`;
  await pg!`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, completed_at)
    VALUES (${unique('jfop_existing_detach')}, ${orgId}, ${stale.volumeId}, ${stale.attachmentId}, ${hostB}, 'detach', ${unique('existing_detach')}, ${'e'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1 })}, 'succeeded', now())`;
  const staleDelete = await makeHostCommand(pg!, { hostId: hostA, sandboxId: staleSandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId: staleSandboxId })} WHERE id = ${staleDelete}`;
  await complete(hostA, { commandId: staleDelete, status: 'done', result: {}, sandboxStateUpdate: { sandboxId: staleSandboxId, state: 'deleted' } });

  const sandboxId = await sandbox(hostA);
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostB, '/mnt/historical-eligible');
  const attachOperationId = unique('jfop_historical_eligible_attach');
  await pg!`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, completed_at)
    VALUES (${attachOperationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostB}, 'attach', ${attachOperationId}, ${'f'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1, attachmentId, sandboxId, mountPath: '/mnt/historical-eligible' })}, 'succeeded', now())`;
  await pg!`UPDATE volume_attachments SET state = 'detached', detached_at = now() - interval '1 minute' WHERE id = ${attachmentId}`;
  const deleteCommand = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId })} WHERE id = ${deleteCommand}`;
  await complete(hostA, { commandId: deleteCommand, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } });
  await dispatchDeletedSandboxJuicefsDetaches(1);
  const [eligible] = await pg!`SELECT state, command_id FROM juicefs_volume_operations WHERE attachment_id = ${attachmentId} AND kind = 'detach'`;
  expect(eligible).toMatchObject({ state: 'dispatched' });
  expect(eligible.command_id).not.toBeNull();
});

dbTest('a real detach receipt also retires its exact duplicate sandbox-delete dependency', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId, attachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/concurrent-residue');
  const originalId = unique('jfop_original'), originalCommand = unique('cmd_original');
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
    VALUES (${originalCommand}, ${hostA}, ${sandboxId}, 'volume.juicefs_detach', ${pg!.json({ operationId: originalId })}, 'in_progress')`;
  await pg!`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, expected, state, command_id)
    VALUES (${originalId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostA}, 'detach', ${originalId}, ${'a'.repeat(64)},
      ${pg!.json({ volumeGeneration: 1, attachEpoch: 1 })}, 'dispatched', ${originalCommand})`;
  await pg!`UPDATE volume_attachments SET state = 'detaching', operation_command_id = ${originalCommand} WHERE id = ${attachmentId}`;
  const deleteCommand = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, { op: 'sandbox.delete', status: 'in_progress' });
  await complete(hostA, { commandId: deleteCommand, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } });
  await dispatchDeletedSandboxJuicefsDetaches();
  const [orphan] = await pg!`SELECT id, state, command_id, manual_required_at FROM juicefs_volume_operations
    WHERE attachment_id = ${attachmentId} AND id <> ${originalId}`;
  expect(orphan).toMatchObject({ state: 'uncertain', command_id: null });
  expect(orphan.manual_required_at).not.toBeNull();
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg!.json({
    volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true,
  })} WHERE id = ${originalCommand}`;
  await reconcileJuicefsVolumeOperations();
  const [retired] = await pg!`SELECT state, manual_required_at, result FROM juicefs_volume_operations WHERE id = ${orphan.id}`;
  expect(retired).toMatchObject({ state: 'cancelled', manual_required_at: null, result: { resolvedByOperationId: originalId } });
});
